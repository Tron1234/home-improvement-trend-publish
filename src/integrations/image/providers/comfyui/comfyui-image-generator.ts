import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { BaseImageGenerator } from "@src/integrations/image/providers/base-image-generator.ts";

export interface ComfyUIImageOptions {
  prompt?: string;
  negative_prompt?: string;
  size?: string;
  seed?: number;
  /** 其他 provider 会用的模型 ID，ComfyUI 由工作流决定，此处仅保持入参兼容。 */
  model?: string;
  title?: string;
  sub_title?: string;
  prompt_text_zh?: string;
  prompt_text_en?: string;
}

export interface ComfyUIImageGeneratorConfig {
  baseUrl: string;
  workflowPath: string;
  promptNode: string;
  promptInput: string;
  negativeNode?: string;
  negativeInput?: string;
  sizeNode?: string;
  widthInput?: string;
  heightInput?: string;
  seedNode?: string;
  seedInput?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  headers?: Record<string, string>;
}

type ComfyWorkflow = Record<
  string,
  { class_type?: string; inputs?: Record<string, unknown> }
>;

interface ComfyPromptResponse {
  prompt_id?: string;
  error?: unknown;
  node_errors?: Record<string, unknown>;
}

interface ComfyHistoryEntry {
  status?: { status_str?: string; completed?: boolean; messages?: unknown[] };
  outputs?: Record<string, { images?: ComfyOutputImage[] }>;
}

interface ComfyOutputImage {
  filename?: string;
  subfolder?: string;
  type?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

/**
 * ComfyUI 图片生成器。
 *
 * 与云端 provider 不同，ComfyUI 需要的是整张节点图：本类读取一份「API 格式」
 * 工作流模板，按配置的节点 id 把提示词、尺寸、种子注入，再提交到 /prompt 轮询结果。
 *
 * 出图后不返回 http 链接，而是返回内联的 data URI：ComfyUI 通常跑在本机或内网，
 * 下游上传微信时会经过 SafeImageDownloader，它拒绝本机地址。
 */
export class ComfyUIImageGenerator
  extends BaseImageGenerator<ComfyUIImageOptions, string> {
  private workflow: ComfyWorkflow | null = null;
  private baseUrl = "";
  private timeoutMs = DEFAULT_TIMEOUT_MS;
  private pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;

  constructor(private readonly config: ComfyUIImageGeneratorConfig) {
    super();
  }

  async refresh(): Promise<void> {
    const baseUrl = this.config.baseUrl?.trim().replace(/\/+$/, "");
    if (!baseUrl) {
      throw new Error("providers.image.comfyui.baseUrl is not set");
    }
    if (!this.config.workflowPath?.trim()) {
      throw new Error("providers.image.comfyui.workflowPath is not set");
    }
    if (!this.config.promptNode?.trim()) {
      throw new Error("providers.image.comfyui.promptNode is not set");
    }

    this.baseUrl = baseUrl;
    this.timeoutMs = normalizePositiveMs(
      this.config.timeoutMs,
      DEFAULT_TIMEOUT_MS,
    );
    this.pollIntervalMs = normalizePositiveMs(
      this.config.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
    );
    this.workflow = await loadWorkflow(this.config.workflowPath);
  }

  async generate(options: ComfyUIImageOptions): Promise<string> {
    const workflow = this.cloneWorkflow();
    const prompt = buildPrompt(options);
    if (!prompt) {
      throw new Error("ComfyUI 图片生成需要 prompt 或标题提示词");
    }

    this.injectPrompt(workflow, this.config.promptNode, this.config.promptInput, prompt);

    const negative = options.negative_prompt?.trim();
    if (negative && this.config.negativeNode) {
      this.injectPrompt(
        workflow,
        this.config.negativeNode,
        this.config.negativeInput ?? "text",
        negative,
      );
    }

    const size = parseSize(options.size);
    if (size && this.config.sizeNode) {
      this.injectValue(
        workflow,
        this.config.sizeNode,
        this.config.widthInput ?? "width",
        size.width,
      );
      this.injectValue(
        workflow,
        this.config.sizeNode,
        this.config.heightInput ?? "height",
        size.height,
      );
    }

    if (this.config.seedNode) {
      this.injectValue(
        workflow,
        this.config.seedNode,
        this.config.seedInput ?? "seed",
        resolveSeed(options.seed),
      );
    }

    const promptId = await this.submit(workflow);
    const image = await this.waitForImage(promptId);
    return await this.toDataUri(image);
  }

  private cloneWorkflow(): ComfyWorkflow {
    if (!this.workflow) {
      throw new Error("ComfyUI 工作流尚未加载，请先调用 initialize()");
    }
    // 每次生成都要重新注入参数，深拷贝避免污染模板。
    return JSON.parse(JSON.stringify(this.workflow)) as ComfyWorkflow;
  }

  private injectPrompt(
    workflow: ComfyWorkflow,
    nodeId: string,
    inputName: string,
    value: string,
  ): void {
    this.injectValue(workflow, nodeId, inputName, value);
  }

  private injectValue(
    workflow: ComfyWorkflow,
    nodeId: string,
    inputName: string,
    value: unknown,
  ): void {
    const node = workflow[nodeId];
    if (!node) {
      throw new Error(
        `ComfyUI 工作流中找不到节点 ${nodeId}，请检查 providers.image.comfyui 的节点配置`,
      );
    }
    node.inputs = { ...(node.inputs ?? {}), [inputName]: value };
  }

  private async submit(workflow: ComfyWorkflow): Promise<string> {
    const response = await this.request<ComfyPromptResponse>(
      "/prompt",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: workflow,
          client_id: crypto.randomUUID(),
        }),
      },
    );

    if (response.node_errors && Object.keys(response.node_errors).length > 0) {
      throw new Error(
        `ComfyUI 工作流校验失败: ${JSON.stringify(response.node_errors).slice(0, 500)}`,
      );
    }
    if (response.error) {
      throw new Error(
        `ComfyUI 提交任务失败: ${JSON.stringify(response.error).slice(0, 500)}`,
      );
    }
    if (!response.prompt_id) {
      throw new Error("ComfyUI 提交任务成功但未返回 prompt_id");
    }
    return response.prompt_id;
  }

  private async waitForImage(promptId: string): Promise<ComfyOutputImage> {
    const deadline = Date.now() + this.timeoutMs;
    let lastStatus = "unknown";

    while (Date.now() < deadline) {
      const history = await this.request<
        Record<string, ComfyHistoryEntry | undefined>
      >(`/history/${promptId}`, { method: "GET" });

      const entry = history[promptId];
      if (entry) {
        lastStatus = entry.status?.status_str ?? lastStatus;
        if (lastStatus === "error") {
          throw new Error(
            `ComfyUI 工作流执行失败: ${
              JSON.stringify(entry.status?.messages ?? []).slice(0, 500)
            }`,
          );
        }
        const image = firstImage(entry);
        if (image) return image;
      }

      await sleep(this.pollIntervalMs);
    }

    throw new Error(
      `ComfyUI 出图超时（${this.timeoutMs}ms，最后状态 ${lastStatus}）`,
    );
  }

  private async toDataUri(image: ComfyOutputImage): Promise<string> {
    const query = new URLSearchParams({
      filename: image.filename ?? "",
      subfolder: image.subfolder ?? "",
      type: image.type ?? "output",
    });
    const response = await fetch(`${this.baseUrl}/view?${query.toString()}`, {
      method: "GET",
      headers: this.config.headers,
    });
    if (!response.ok) {
      throw new Error(`ComfyUI 取图失败: HTTP ${response.status}`);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new Error("ComfyUI 返回了空图片");
    }
    const contentType = detectContentType(bytes, response.headers.get("content-type"));
    return `data:${contentType};base64,${Buffer.from(bytes).toString("base64")}`;
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.config.headers, ...(init.headers as Record<string, string>) },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `ComfyUI 请求失败: ${path} HTTP ${response.status} ${body.slice(0, 300)}`,
      );
    }
    return await response.json() as T;
  }
}

async function loadWorkflow(workflowPath: string): Promise<ComfyWorkflow> {
  const absolute = workflowPath.startsWith("/")
    ? workflowPath
    : `${Deno.cwd()}/${workflowPath}`;

  let text: string;
  try {
    text = await readFile(absolute, "utf8");
  } catch (error) {
    throw new Error(
      `读取 ComfyUI 工作流失败: ${absolute} (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `ComfyUI 工作流不是合法 JSON: ${absolute} (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `ComfyUI 工作流格式不对: ${absolute}。请导出「API 格式」而不是界面格式`,
    );
  }

  const workflow = parsed as ComfyWorkflow;
  const keys = Object.keys(workflow);
  if (keys.length === 0) {
    throw new Error(`ComfyUI 工作流没有任何节点: ${absolute}`);
  }
  const hasInputs = keys.some((key) => workflow[key]?.inputs);
  if (!hasInputs) {
    throw new Error(
      `ComfyUI 工作流缺少节点 inputs，可能是界面格式: ${absolute}。请在 ComfyUI 里用「另存为 API 格式」重新导出`,
    );
  }

  return workflow;
}

function firstImage(entry: ComfyHistoryEntry): ComfyOutputImage | null {
  for (const output of Object.values(entry.outputs ?? {})) {
    const image = output?.images?.find((item) => item.filename);
    if (image) return image;
  }
  return null;
}

function buildPrompt(options: ComfyUIImageOptions): string {
  if (options.prompt?.trim()) return options.prompt.trim();
  return [
    options.title ? `标题：${options.title}` : "",
    options.sub_title ? `副标题：${options.sub_title}` : "",
    options.prompt_text_zh ? `画面要求：${options.prompt_text_zh}` : "",
    options.prompt_text_en ? `English guidance: ${options.prompt_text_en}` : "",
  ].filter(Boolean).join("\n");
}

function parseSize(
  size?: string,
): { width: number; height: number } | null {
  if (!size) return null;
  const match = /^(\d{2,5})\s*\*\s*(\d{2,5})$/.exec(size.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!isValidDimension(width) || !isValidDimension(height)) return null;
  return { width, height };
}

function isValidDimension(value: number): boolean {
  return Number.isInteger(value) && value >= 64 && value <= 8192 &&
    value % 8 === 0;
}

function resolveSeed(seed?: number): number {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return Math.trunc(Math.abs(seed));
  }
  return Math.floor(Math.random() * 2 ** 32);
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value as number));
}

function detectContentType(
  bytes: Uint8Array,
  headerValue: string | null,
): string {
  const fromHeader = headerValue?.split(";")[0].trim().toLowerCase();
  if (fromHeader?.startsWith("image/")) return fromHeader;

  // PNG: 89 50 4E 47
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WEBP: RIFF....WEBP
  if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42) {
    return "image/webp";
  }
  return "image/png";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
