import { ContentPublisher } from "@src/core/ports/content-publisher.ts";
import {
  ImageGenerator,
  ImageGeneratorType,
} from "@src/core/ports/image-generator.ts";
import { Logger } from "@zilla/logger";
import { getCoverTitle } from "./article-title.service.ts";
import {
  PromptProfileName,
  resolvePromptProfile,
} from "@src/prompts/prompt-profile.ts";
import { redactError } from "@src/utils/security/redact.ts";
import type { JsonObject } from "@src/core/ports/runtime-config-store.ts";
import { formatAccountBrandGuide } from "@src/prompts/account-brand.ts";
import { detectThemedStyle } from "@src/integrations/image/providers/comfyui/comfyui-image-generator.ts";

const logger = new Logger("weixin-article-cover-service");
// Flux 出图约 197 秒，150 秒会在第一次出图时就超时失败。
const DEFAULT_COVER_GENERATION_TIMEOUT_MS = 300_000;
const DEFAULT_COVER_UPLOAD_TIMEOUT_MS = 45_000;
// 不再内置默认封面 media_id：微信临时素材 3 天即过期，写死在代码里必然失效。
// 确需兜底时，由调用方显式传入一个永久素材的 media_id（defaultCoverMediaId）。

export interface ArticleCoverImageGeneratorResolver {
  getGenerator(
    type:
      | ImageGeneratorType.ALIYUN_POSTER
      | ImageGeneratorType.MINIMAX_IMAGE
      | ImageGeneratorType.COMFYUI_IMAGE,
  ): Promise<ImageGenerator<ArticleCoverImageRequest, string>>;
}

interface ArticleCoverImageRequest {
  model?: string;
  title: string;
  sub_title?: string;
  prompt_text_zh?: string;
  generate_mode: "generate";
  generate_num: 1;
  /** 图片风格 id，ComfyUI 生成器据此切换风格 LoRA；其他 provider 忽略。 */
  style?: string;
}

export interface CoverGenerationResult {
  mediaId: string;
  generated: boolean;
  fallback: boolean;
  generatorType: string;
  model?: string;
  imageUrl?: string;
  error?: string;
}

export interface ArticleCoverTimeoutOptions {
  generationMs?: number;
  uploadMs?: number;
}

export class WeixinArticleCoverService {
  private readonly timeouts: Required<ArticleCoverTimeoutOptions>;

  constructor(
    private publisher: Pick<ContentPublisher, "uploadImage">,
    private imageGeneratorResolver: ArticleCoverImageGeneratorResolver,
    private readonly promptProfile?: PromptProfileName,
    private readonly imageModel?: string,
    private readonly imageGeneratorType:
      | ImageGeneratorType.ALIYUN_POSTER
      | ImageGeneratorType.MINIMAX_IMAGE
      | ImageGeneratorType.COMFYUI_IMAGE = ImageGeneratorType.ALIYUN_POSTER,
    private readonly accountBrand?: JsonObject,
    timeoutOptions: ArticleCoverTimeoutOptions = {},
    private readonly defaultCoverMediaId = "",
  ) {
    this.timeouts = {
      generationMs: normalizeTimeoutMs(
        timeoutOptions.generationMs,
        DEFAULT_COVER_GENERATION_TIMEOUT_MS,
      ),
      uploadMs: normalizeTimeoutMs(
        timeoutOptions.uploadMs,
        DEFAULT_COVER_UPLOAD_TIMEOUT_MS,
      ),
    };
  }

  public async generateCoverMediaId(title: string): Promise<string> {
    return (await this.generateCover(title)).mediaId;
  }

  public async generateCover(title: string): Promise<CoverGenerationResult> {
    try {
      return await this.generateAndUploadCover(title);
    } catch (error) {
      const redacted = redactError(error);
      if (!this.defaultCoverMediaId) {
        logger.warn(
          `[封面生成] 动态封面生成失败，且未配置可用的默认封面素材，中止本次发布: ${redacted.message}`,
        );
        throw new Error(`封面生成失败: ${redacted.message}`);
      }
      logger.warn(
        `[封面生成] 动态封面生成失败，使用默认封面继续发布: ${redacted.message}`,
      );
      return {
        mediaId: this.defaultCoverMediaId,
        generated: false,
        fallback: true,
        generatorType: this.imageGeneratorType,
        model: this.imageModel,
        error: redacted.message,
      };
    }
  }

  private async generateAndUploadCover(
    title: string,
  ): Promise<CoverGenerationResult> {
    const coverTitle = getCoverTitle(title);
    const profile = resolvePromptProfile(this.promptProfile);
    const brandGuide = formatAccountBrandGuide(this.accountBrand)
      .replace(/\n+/g, " ")
      .trim();
    const imageUrl = await withTimeout(
      async () => {
        const imageGenerator = await this.imageGeneratorResolver
          .getGenerator(this.imageGeneratorType);
        return await imageGenerator.generate({
          model: this.imageModel,
          title: coverTitle,
          sub_title: `${new Date().toLocaleDateString()} ${profile.label}`,
          prompt_text_zh: [
            "中文公众号封面图",
            `主题：${profile.coverGuidance}`,
            `标题语义：${coverTitle}`,
            `目标读者：${profile.audience}`,
            `视觉风格：${profile.editorialTone}`,
            `画面元素：${profile.imageGuidance}`,
            brandGuide ? `账号约束：${brandGuide}` : "",
            "限制：不要出现二维码、水印、品牌 Logo、可识别人脸；不要生成除标题外的多余小字",
          ].filter(Boolean).join(" | "),
          generate_mode: "generate",
          generate_num: 1,
          // 封面跟随文章风格主题；非风格文不传，生成器默认古典奶油
          // 做账号识别（2026-12-11 用户定多风格规则）。
          style: detectThemedStyle(coverTitle) ?? undefined,
        });
      },
      this.timeouts.generationMs,
      "封面图片生成超时",
    );

    return {
      mediaId: await withTimeout(
        () => this.publisher.uploadImage(imageUrl),
        this.timeouts.uploadMs,
        "封面图片上传微信超时",
      ),
      generated: true,
      fallback: false,
      generatorType: this.imageGeneratorType,
      model: this.imageModel,
      imageUrl,
    };
  }
}

function normalizeTimeoutMs(
  value: number | undefined,
  fallback: number,
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value as number));
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
