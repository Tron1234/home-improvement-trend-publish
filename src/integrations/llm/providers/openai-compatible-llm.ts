import {
  HttpClient,
  HttpError,
  NetworkError,
  TimeoutError,
} from "@src/utils/http/http-client.ts";
import {
  ChatCompletionOptions,
  ChatCompletionResponse,
  ChatMessage,
  LLMProvider,
} from "@src/core/ports/llm.ts";
import { ResolvedTrendPublishConfig } from "@src/utils/config/define-config.ts";
import { normalizeLLMResponse } from "@src/utils/llm-output.ts";
import {
  classifyHttpProviderError,
  ProviderError,
} from "@src/core/errors/provider-error.ts";
import { redactSensitiveText } from "@src/utils/security/redact.ts";

type LLMConfig = ResolvedTrendPublishConfig["providers"]["ai"];

interface OpenAICompatibleHttpClient {
  request<T>(
    url: string,
    options?: RequestInit & {
      timeout?: number;
      retries?: number;
      retryDelay?: number;
    },
  ): Promise<T>;
  requestStream?(
    url: string,
    options?: RequestInit & {
      timeout?: number;
      retries?: number;
      retryDelay?: number;
    },
  ): Promise<Response>;
}

export class OpenAICompatibleLLM implements LLMProvider {
  private baseURL!: string;
  private token!: string;
  private defaultModel!: string;
  private availableModels: string[] = [];
  private timeoutMs = 300000;
  private maxAttempts = 2;

  constructor(
    private llmConfig?: LLMConfig,
    private specifiedModel?: string,
    private readonly httpClient: OpenAICompatibleHttpClient = HttpClient
      .getInstance(),
  ) {
  }

  async initialize(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const config = this.llmConfig;
    if (!config) {
      throw new Error("providers.ai is not configured");
    }
    this.baseURL = config.baseUrl;
    this.token = config.apiKey;
    this.timeoutMs = normalizeTimeoutMs(config.timeoutMs);
    this.maxAttempts = normalizeMaxAttempts(config.maxAttempts);

    // 获取模型配置，支持多模型格式 "model1|model2|model3"
    const modelConfig = config.model || "gpt-3.5-turbo";
    this.availableModels = modelConfig.split("|").map((model) => model.trim());

    // 如果指定了特定模型，使用指定的模型，否则使用第一个可用模型
    this.defaultModel = this.specifiedModel || this.availableModels[0];

    if (!this.baseURL) {
      throw new Error("providers.ai.baseUrl is not set");
    }
    if (!this.token) {
      throw new Error("providers.ai.apiKey is not set");
    }

    // 不在初始化阶段做网络健康检查。部分模型网关不支持 HEAD，
    // Cloudflare Workflow 也不适合在进入业务 step 前等待外部探测。
  }

  /**
   * 设置使用的模型
   * @param model 模型名称
   */
  public setModel(model: string): void {
    if (this.availableModels.includes(model)) {
      this.defaultModel = model;
    } else {
      console.warn(
        `警告: 模型 ${model} 不在可用模型列表中，将使用默认模型 ${this.defaultModel}`,
      );
    }
  }

  /**
   * 获取当前使用的模型
   * @returns 当前模型名称
   */
  public getModel(): string {
    return this.defaultModel;
  }

  /**
   * 获取所有可用的模型
   * @returns 可用模型列表
   */
  public getAvailableModels(): string[] {
    return [...this.availableModels];
  }

  async createChatCompletion(
    messages: ChatMessage[],
    options: ChatCompletionOptions = {},
  ): Promise<ChatCompletionResponse> {
    try {
      const timeoutMs = resolveRequestTimeoutMs(
        options.timeoutMs,
        this.timeoutMs,
      );
      const maxAttempts = resolveRequestMaxAttempts(
        options.maxAttempts,
        this.maxAttempts,
      );
      const payload = {
        model: options.model || this.defaultModel,
        messages,
        temperature: options.temperature ?? 0.7,
        top_p: options.top_p ?? 1,
        max_tokens: options.max_tokens ?? 2000,
        response_format: options.response_format,
      };
      // 2026-11-25 默认走流式（见 createChatCompletionStreaming 的说明）：
      // 本地模型经 Cloudflare 隧道时，非流式长生成会被隧道超时掐断
      // （HTTP 524）。注入的 httpClient 不支持流式时（单元测试替身等）
      // 回退到原来的整包请求路径。
      if (this.httpClient.requestStream) {
        const streamed = await this.createChatCompletionStreaming(
          payload,
          timeoutMs,
          maxAttempts,
        );
        return normalizeLLMResponse(streamed);
      }
      // 使用HttpClient进行请求，自动处理重试和超时
      const response = await this.httpClient.request<ChatCompletionResponse>(
        `${this.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            ...payload,
            stream: options.stream ?? false,
          }),
          timeout: timeoutMs,
          retries: maxAttempts,
          retryDelay: 1000, // 重试间隔1秒
        },
      );
      return normalizeLLMResponse(response);
    } catch (error) {
      throw toOpenAICompatibleProviderError(error);
    }
  }

  /**
   * 流式生成并在本地拼成完整的 ChatCompletionResponse。
   *
   * 2026-11-25 本地 llama-server 经 Cloudflare 隧道访问时，非流式请求要等
   * 全文生成完才有响应，长生成（起草/计划等几千 token、约 9 tok/s）必然
   * 超过隧道的无响应超时被掐断（HTTP 524）。流式下数据持续流动，不受
   * 该限制；总时长仍受 timeoutMs 约束（本地截止时间，覆盖正文读取阶段）。
   */
  private async createChatCompletionStreaming(
    payload: Record<string, unknown>,
    timeoutMs: number,
    maxAttempts: number,
  ): Promise<ChatCompletionResponse> {
    const url = `${this.baseURL}/chat/completions`;
    const response = await this.httpClient.requestStream!(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${this.token}`,
      },
      body: JSON.stringify({ ...payload, stream: true }),
      timeout: timeoutMs,
      retries: maxAttempts,
      retryDelay: 1000,
    });
    if (!response.body) {
      throw new NetworkError(url, new Error("流式响应缺少 body"));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + timeoutMs;
    let buffer = "";
    let content = "";
    let reasoning = "";
    let finishReason: string | null = null;
    let model = typeof payload.model === "string" ? payload.model : undefined;
    let usage: ChatCompletionResponse["usage"];

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let chunk: {
        model?: string;
        choices?: Array<{
          delta?: { content?: unknown; reasoning_content?: unknown };
          finish_reason?: string | null;
        }>;
        usage?: ChatCompletionResponse["usage"];
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        return; // 忽略无法解析的心跳/注释行
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (typeof choice.delta?.content === "string") {
        content += choice.delta.content;
      }
      if (typeof choice.delta?.reasoning_content === "string") {
        reasoning += choice.delta.reasoning_content;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    try {
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new TimeoutError(url, timeoutMs);
        }
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new TimeoutError(url, timeoutMs)),
              remaining,
            )
          ),
        ]);
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          consumeLine(buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) consumeLine(buffer);
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // 取消失败不掩盖原始错误
      }
      if (error instanceof HttpError) throw error;
      throw new NetworkError(url, error as Error);
    }

    return {
      model,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          // content 为空时用 reasoning 兜底：个别本地模型的思考与正文
          // 都走 reasoning_content，返回空 content 会让上层误判调用失败。
          content: content || reasoning,
        },
        finish_reason: finishReason,
      }],
      usage,
    };
  }
}

function toOpenAICompatibleProviderError(error: unknown): ProviderError {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = `创建聊天完成失败: ${redactSensitiveText(rawMessage)}`;

  if (error instanceof TimeoutError) {
    return new ProviderError({
      provider: "openai-compatible",
      kind: "timeout",
      message,
      cause: error,
    });
  }

  if (error instanceof NetworkError) {
    return new ProviderError({
      provider: "openai-compatible",
      kind: "network",
      message,
      cause: error,
    });
  }

  if (error instanceof HttpError && error.statusCode !== undefined) {
    return classifyHttpProviderError(
      "openai-compatible",
      error.statusCode,
      message,
    );
  }

  return new ProviderError({
    provider: "openai-compatible",
    kind: "invalid_response",
    message,
    cause: error,
  });
}

function normalizeTimeoutMs(value?: number): number {
  const timeout = Number(value);
  if (!Number.isFinite(timeout)) {
    return 300000;
  }
  return Math.max(30000, Math.min(Math.floor(timeout), 1800000));
}

function normalizeMaxAttempts(value?: number): number {
  const attempts = Number(value);
  if (!Number.isFinite(attempts)) {
    return 2;
  }
  return Math.max(1, Math.min(Math.floor(attempts), 5));
}

function resolveRequestTimeoutMs(
  optionTimeoutMs: number | undefined,
  providerTimeoutMs: number,
): number {
  if (optionTimeoutMs === undefined) return providerTimeoutMs;
  return Math.min(normalizeTimeoutMs(optionTimeoutMs), providerTimeoutMs);
}

function resolveRequestMaxAttempts(
  optionMaxAttempts: number | undefined,
  providerMaxAttempts: number,
): number {
  if (optionMaxAttempts === undefined) return providerMaxAttempts;
  return Math.min(normalizeMaxAttempts(optionMaxAttempts), providerMaxAttempts);
}
