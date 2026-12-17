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
  /** 图片风格 id（见 IMAGE_STYLES），不传或未知时用默认古典奶油。 */
  style?: string;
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
  /** 风格 LoRA 写入的节点 id，留空用工作流模板的 "3"。 */
  loraNode?: string;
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
    const style = resolveImageStyle(options.style);
    try {
      return await this.generateWithStyle(options, style);
    } catch (error) {
      // 风格 LoRA 文件不在 ComfyUI 上时（本子下载步骤还没更新），
      // 提交校验会失败；回退默认奶油风再试一次，保证文章不断图。
      if (
        style.id === DEFAULT_IMAGE_STYLE.id ||
        !isWorkflowValidationError(error)
      ) {
        throw error;
      }
      return await this.generateWithStyle(options, DEFAULT_IMAGE_STYLE);
    }
  }

  private async generateWithStyle(
    options: ComfyUIImageOptions,
    style: ImageStyle,
  ): Promise<string> {
    const workflow = this.cloneWorkflow();
    const prompt = buildPrompt(options, style);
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

    this.injectStyleLora(workflow, style);

    const promptId = await this.submit(workflow);
    const image = await this.waitForImage(promptId);
    return await this.toDataUri(image);
  }

  private injectStyleLora(workflow: ComfyWorkflow, style: ImageStyle): void {
    const nodeId = this.config.loraNode?.trim() || DEFAULT_LORA_NODE;
    // 工作流里没有风格 LoRA 节点时不硬失败，只靠提示词锚点表达风格。
    if (!workflow[nodeId]) return;
    this.injectValue(workflow, nodeId, "lora_name", style.loraFile);
    this.injectValue(workflow, nodeId, "strength_model", style.strength);
    this.injectValue(workflow, nodeId, "strength_clip", style.strength);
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

/**
 * 组装最终提示词：英文风格锚点（含 LoRA 触发词与风格色彩）在前，
 * 调用方给出的主题内容在后。2026-11-25 改：此前注入的中文说明会整段
 * 覆盖工作流模板自带的英文场景词，LoRA 触发词丢失、「标题：/画面要求：」
 * 这类指令标签对 Flux 只是噪声，画面与文章主题对不上。
 *
 * 2026-12-11 多风格（用户定）：只留有真 LoRA 的 4 种家装风格。
 * 文章是某风格主题时整篇配图统一该风格；与风格无关时随机抽不同
 * 风格，防古典奶油看多了视觉疲劳。风格切换靠改工作流节点 3 的
 * lora_name/strength，节点 4 的 Arch Realism 写实 LoRA 恒定保留。
 * 新 LoRA 文件由 Kaggle 本子下载步骤放到 ComfyUI/models/loras，
 * 文件名与此处 loraFile 必须一致。
 */
export interface ImageStyle {
  id: string;
  label: string;
  /** 文章主题命中这些词时，整篇配图统一用该风格。 */
  keywords: RegExp;
  /** 英文风格锚点：LoRA 触发词 + ARCHVIZ + 色彩材质描述。 */
  anchor: string;
  /** ComfyUI models/loras 下的风格 LoRA 文件名。 */
  loraFile: string;
  strength: number;
}

// 顺序即主题判定优先级：奶油先于古典，防「古典奶油」误判成法式古典。
export const IMAGE_STYLES: ImageStyle[] = [
  {
    id: "cream",
    label: "古典奶油",
    keywords: /奶油/u,
    anchor:
      "Living Room, ARCHVIZ, photorealistic interior photography, warm cream and light oak wood palette, soft uneven natural daylight, real lived-in home, 35mm",
    loraFile: "JJsLivingRoom_Flux.safetensors",
    strength: 0.8,
  },
  {
    id: "french-classic",
    label: "法式古典",
    keywords: /法式|欧式|古典/u,
    anchor:
      "jclassint, classic interior, ARCHVIZ, photorealistic interior photography, French classical style home, ornate wall moldings, herringbone parquet floor, elegant curved furniture, soft uneven natural daylight, real lived-in home, 35mm",
    loraFile: "french-classic.safetensors",
    strength: 0.85,
  },
  {
    id: "neo-chinese",
    label: "新中式",
    // 日式/侘寂/原木没有专用 LoRA，归到最接近的新中式（木作+格栅）。
    keywords: /新中式|中式|禅意|日式|侘寂|原木/u,
    anchor:
      "NeoChineseModernismGarden, ARCHVIZ, photorealistic interior photography, modern Chinese style home, walnut wood furniture, lattice screen divider, ink-wash accents, warm neutral palette, soft uneven natural daylight, real lived-in home, 35mm",
    loraFile: "neo-chinese.safetensors",
    strength: 0.8,
  },
  {
    id: "minimalist",
    label: "现代极简",
    // 北欧没有专用 LoRA，归到最接近的现代极简。
    keywords: /极简|简约|北欧/u,
    anchor:
      "Minimalist interior, ARCHVIZ, photorealistic interior photography, modern minimalist home, clean lines, white and warm gray palette, matte finishes, uncluttered surfaces, soft uneven natural daylight, real lived-in home, 35mm",
    loraFile: "minimalist-interior.safetensors",
    strength: 0.8,
  },
];

export const DEFAULT_IMAGE_STYLE = IMAGE_STYLES[0];
const DEFAULT_LORA_NODE = "3";

export function resolveImageStyle(styleId?: string): ImageStyle {
  return IMAGE_STYLES.find((style) => style.id === styleId) ??
    DEFAULT_IMAGE_STYLE;
}

/** 文章是某风格主题时返回该风格 id，否则返回 null。 */
export function detectThemedStyle(text: string): string | null {
  const themed = IMAGE_STYLES.find((style) => style.keywords.test(text));
  return themed?.id ?? null;
}

/**
 * 给一篇文章的配图分配风格：风格主题文整篇同风格；与风格无关的
 * 文章随机抽不同风格。随机按文章文本哈希洗牌，同一篇重跑结果一致，
 * 不同文章抽到的组合不同。
 */
export function pickImageStyles(text: string, count: number): string[] {
  const themed = detectThemedStyle(text);
  if (themed) return Array.from({ length: count }, () => themed);
  const shuffled = shuffleBySeed(IMAGE_STYLES, hashText(text));
  return Array.from(
    { length: count },
    (_, index) => shuffled[index % shuffled.length].id,
  );
}

function hashText(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function shuffleBySeed<T>(items: T[], seed: number): T[] {
  const result = [...items];
  let state = seed || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function isWorkflowValidationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /node_errors|工作流校验失败/u.test(message);
}

// 场景判定（2026-12-07 用户反馈）：此前锚点写死 Living Room，文章
// 讲餐桌/厨房也生成客厅，图文不匹配；且全文没有任何家具数量约束，
// 客厅里会生成多个茶几。按主题文本的空间关键词选场景句，每个场景
// 都写明主要家具只有一套；顺序在前者优先（岛台先于餐厅判定）。
const SCENE_RULES: Array<{ pattern: RegExp; scene: string }> = [
  {
    pattern: /岛台/u,
    scene:
      "a kitchen island in a real Chinese apartment kitchen, exactly one island counter with two stools, cabinets along one wall, no extra tables",
  },
  {
    pattern: /餐桌|餐厅|餐椅|圆桌|长桌|餐边柜|dining/iu,
    scene:
      "a dining area in a real Chinese apartment, exactly one dining table as the single focal point with a few chairs around it, no extra tables, no coffee table",
  },
  {
    pattern: /厨房|橱柜|灶台|油烟机|水槽|kitchen/iu,
    scene:
      "a home kitchen in a real Chinese apartment, one row of cabinets with a countertop, one stove and one sink, no dining table",
  },
  {
    pattern: /卧室|床头|衣柜|主卧|次卧|bedroom/iu,
    scene:
      "a bedroom in a real Chinese apartment, exactly one bed, one bedside table and one wardrobe, no extra beds",
  },
  {
    pattern: /卫生间|浴室|浴缸|淋浴|马桶|bathroom/iu,
    scene:
      "a bathroom in a real Chinese apartment, one vanity with one mirror, one shower area, one toilet",
  },
  {
    pattern: /玄关|入户|鞋柜|entryway/iu,
    scene:
      "an entryway in a real Chinese apartment, one shoe cabinet and one small bench",
  },
  {
    pattern: /阳台|balcony/iu,
    scene:
      "a balcony in a real Chinese apartment, a couple of potted plants and one small chair, one laundry cabinet",
  },
  {
    pattern: /书房|书桌|书架|办公|study/iu,
    scene:
      "a small home study in a real Chinese apartment, exactly one desk, one chair and one bookshelf",
  },
];
const LIVING_ROOM_SCENE =
  "a living room in a real Chinese apartment, exactly one three-seat sofa, exactly one coffee table in front of the sofa, one low TV console and one rug";
const NO_DUPLICATE_FURNITURE =
  "simple realistic layout, a single set of furniture, no duplicated or repeated furniture, uncluttered lived-in space";
// 2026-12-16：场景句会把画面拉成整个房间的广角，文章主体（墙面、
// 柜体等）被稀释。加主体构图句，让重点占画面中心、看得清细节。
const FOCAL_SUBJECT =
  "the main subject described below fills the center of the frame and is clearly visible in detail, closer framing on the subject wall and furniture, not a wide empty room shot";

function detectScene(text: string): string {
  for (const rule of SCENE_RULES) {
    if (rule.pattern.test(text)) return rule.scene;
  }
  return LIVING_ROOM_SCENE;
}

function buildPrompt(
  options: ComfyUIImageOptions,
  style: ImageStyle,
): string {
  const subject = options.prompt?.trim()
    ? options.prompt.trim()
    : [
      options.title?.trim() ?? "",
      options.prompt_text_zh?.trim() ?? "",
      options.prompt_text_en?.trim() ?? "",
    ].filter(Boolean).join("\n");
  const scene = detectScene(`${options.title ?? ""}\n${subject}`);
  return [style.anchor, scene, FOCAL_SUBJECT, NO_DUPLICATE_FURNITURE, subject]
    .filter(Boolean)
    .join("\n");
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
