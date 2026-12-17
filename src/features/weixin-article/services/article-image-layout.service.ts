import { Media } from "@src/core/ports/content-scraper.ts";
import {
  ArticleImageLayoutService,
  WeixinTemplate,
} from "@src/features/weixin-article/domain/renderable-article.ts";
import {
  ImageGenerator,
  ImageGeneratorType,
} from "@src/core/ports/image-generator.ts";
import { Logger } from "@zilla/logger";
import {
  PromptProfileName,
  resolvePromptProfile,
} from "@src/prompts/prompt-profile.ts";
import { pickImageStyles } from "@src/integrations/image/providers/comfyui/comfyui-image-generator.ts";

const logger = new Logger("weixin-article-image-layout-service");

export interface ArticleImageLayoutOptions {
  paragraphSeparator?: string;
  imageAlt?: string;
}

interface AiImageGeneratorResolver {
  getGenerator(
    type:
      | ImageGeneratorType.ALIYUN_IMAGE
      | ImageGeneratorType.MINIMAX_IMAGE
      | ImageGeneratorType.COMFYUI_IMAGE,
    needRefresh?: boolean,
  ): Promise<ImageGenerator<AiBodyImageRequest, string>>;
}

interface AiBodyImageRequest {
  prompt: string;
  size?: string;
  model?: string;
  /** 图片风格 id，ComfyUI 生成器据此切换风格 LoRA；其他 provider 忽略。 */
  style?: string;
}

interface AiImageLayoutConfig {
  enabled: boolean;
  imageCount: number;
  onlyWhenNoMedia: boolean;
  imageSize: string;
  imageModel?: string;
  imageGeneratorType:
  | ImageGeneratorType.ALIYUN_IMAGE
  | ImageGeneratorType.MINIMAX_IMAGE
  | ImageGeneratorType.COMFYUI_IMAGE;
  promptProfile?: PromptProfileName;
}

// 一篇文章的 AI 配图总预算（2026-12-02 用户要求：每篇 3 张）。
const MAX_GENERATED_IMAGES_PER_ARTICLE = 3;

const DEFAULT_AI_IMAGE_LAYOUT_CONFIG: AiImageLayoutConfig = {
  enabled: false,
  imageCount: 1,
  onlyWhenNoMedia: false,
  imageSize: "1024*1024",
  imageModel: "qwen-image-2.0",
  imageGeneratorType: ImageGeneratorType.ALIYUN_IMAGE,
  promptProfile: "interior",
};

/**
 * Lays out existing article media in the body.
 *
 * This service intentionally only decides image placement. Downloading,
 * compression, Weixin upload, and URL replacement are handled later by the
 * image processor. Future AI-generated image placement can replace this
 * service without changing template rendering.
 */
export class WeixinArticleImageLayoutService
  implements ArticleImageLayoutService {
  private readonly paragraphSeparator: string;
  private readonly imageAlt: string;

  constructor(options: ArticleImageLayoutOptions = {}) {
    this.paragraphSeparator = options.paragraphSeparator ??
      "<next_paragraph />";
    this.imageAlt = options.imageAlt ?? "文章配图";
  }

  async layoutArticles(articles: WeixinTemplate[]): Promise<WeixinTemplate[]> {
    return articles.map((article) => this.layoutExistingMedia(article));
  }

  async layoutArticle(article: WeixinTemplate): Promise<WeixinTemplate> {
    return this.layoutExistingMedia(article);
  }

  layoutExistingMedia(article: WeixinTemplate): WeixinTemplate {
    const mediaUrls = this.getUniqueMediaUrls(article.media);
    if (mediaUrls.length === 0) {
      return article;
    }

    const paragraphs = article.content.split(this.paragraphSeparator);
    let mediaIndex = 0;
    let content = "";

    content += this.buildImageHtml(mediaUrls[mediaIndex++]);
    content += this.paragraphSeparator;

    paragraphs.forEach((paragraph, index) => {
      content += paragraph;

      if (mediaIndex < mediaUrls.length && index < paragraphs.length - 1) {
        content += this.paragraphSeparator;
        content += this.buildImageHtml(mediaUrls[mediaIndex++]);
      }

      if (index < paragraphs.length - 1) {
        content += this.paragraphSeparator;
      }
    });

    // 段落比图片少时，上面的循环放不完所有图片（单段落短文曾只
    // 放出 1 张、其余被丢弃，2026-12-02 manual-bb0dd60e 实证）。
    // 剩余图片统一追加到文末，保证生成的图片都进正文。
    while (mediaIndex < mediaUrls.length) {
      content += this.paragraphSeparator;
      content += this.buildImageHtml(mediaUrls[mediaIndex++]);
    }

    return {
      ...article,
      content,
    };
  }

  private getUniqueMediaUrls(media?: Media[]): string[] {
    if (!media?.length) {
      return [];
    }

    const urls = new Set<string>();
    for (const item of media) {
      if (item.url?.trim()) {
        urls.add(item.url.trim());
      }
    }
    return Array.from(urls);
  }

  private buildImageHtml(url: string): string {
    return `<img src="${escapeHtmlAttribute(url)}" alt="${escapeHtmlAttribute(this.imageAlt)
      }" />`;
  }
}

export class AiArticleImageLayoutService implements ArticleImageLayoutService {
  private generatedImageEnabled = true;

  constructor(
    private fallbackLayoutService = new WeixinArticleImageLayoutService(),
    private imageGeneratorResolver: AiImageGeneratorResolver,
    private config: AiImageLayoutConfig = DEFAULT_AI_IMAGE_LAYOUT_CONFIG,
  ) { }

  setGeneratedImageEnabled(enabled: boolean): void {
    this.generatedImageEnabled = enabled;
  }

  async layoutArticles(articles: WeixinTemplate[]): Promise<WeixinTemplate[]> {
    if (!await this.isEnabled()) {
      return await this.fallbackLayoutService.layoutArticles(articles);
    }

    // 必须串行、不能 Promise.all 并行：并行会同时向 ComfyUI 提交
    // 多张图，而 ComfyUI 是串行执行的（每张约 170 秒），排在后面
    // 的调用等轮到自己执行完必然超过客户端超时，整篇配图被丢弃
    // （2026-12-02 manual-f73a562f 实证：3 张图服务端全部成功，
    // 客户端却因 300 秒超时全部放弃）。同时按整篇文章设生成预算：
    // 一篇文章共 3 张（2026-12-02 用户要求），不是每个章节 3 张。
    const results: WeixinTemplate[] = [];
    let remainingBudget = MAX_GENERATED_IMAGES_PER_ARTICLE;
    for (const article of articles) {
      const { article: laidOut, generatedCount } =
        await this.layoutArticleWithBudget(article, remainingBudget);
      remainingBudget -= generatedCount;
      results.push(laidOut);
    }
    return results;
  }

  async layoutArticle(article: WeixinTemplate): Promise<WeixinTemplate> {
    const { article: laidOut } = await this.layoutArticleWithBudget(
      article,
      Number.POSITIVE_INFINITY,
    );
    return laidOut;
  }

  private async layoutArticleWithBudget(
    article: WeixinTemplate,
    imageBudget: number,
  ): Promise<{ article: WeixinTemplate; generatedCount: number }> {
    if (!await this.isEnabled()) {
      return {
        article: await this.fallbackLayoutService.layoutArticle(article),
        generatedCount: 0,
      };
    }

    try {
      const { article: articleWithGeneratedImages, generatedCount } =
        await this.generateArticleImages(article, imageBudget);
      return {
        article: await this.fallbackLayoutService.layoutArticle(
          articleWithGeneratedImages,
        ),
        generatedCount,
      };
    } catch (error) {
      logger.warn(
        `[AI正文配图] 生成失败，回退已有图片布局: ${error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        article: await this.fallbackLayoutService.layoutArticle(article),
        generatedCount: 0,
      };
    }
  }

  private async generateArticleImages(
    article: WeixinTemplate,
    imageBudget: number,
  ): Promise<{ article: WeixinTemplate; generatedCount: number }> {
    const onlyWhenNoMedia = await this.getOnlyWhenNoMedia();
    if (onlyWhenNoMedia && article.media?.length) {
      return { article, generatedCount: 0 };
    }

    const imageCount = Math.min(await this.getImageCount(), imageBudget);
    if (imageCount <= 0) {
      return { article, generatedCount: 0 };
    }

    const generator = await this.imageGeneratorResolver.getGenerator(
      this.config.imageGeneratorType,
    );
    const generatedMedia: Media[] = [];
    // 风格分配（2026-12-11 用户定）：文章是某风格主题时 3 图全该
    // 风格；与风格无关时随机抽 3 种不同风格，防视觉疲劳。
    const styles = pickImageStyles(
      `${article.title}\n${stripHtml(article.content)}`,
      imageCount,
    );

    for (let index = 0; index < imageCount; index++) {
      const url = await generator.generate({
        prompt: this.buildImagePrompt(article, index),
        size: await this.getImageSize(),
        model: await this.getImageModel(),
        style: styles[index],
      });
      if (typeof url !== "string") {
        throw new Error("正文配图生成结果不是图片 URL");
      }
      generatedMedia.push({
        url,
        type: "image",
        size: this.parseImageSize(await this.getImageSize()),
      });
    }

    return {
      article: {
        ...article,
        media: [...generatedMedia, ...(article.media ?? [])],
      },
      generatedCount: generatedMedia.length,
    };
  }

  private async isEnabled(): Promise<boolean> {
    return this.generatedImageEnabled && this.config.enabled;
  }

  private async getImageCount(): Promise<number> {
    const value = this.config.imageCount;
    const count = Number(value);
    if (!Number.isFinite(count)) {
      return 3;
    }
    // 2026-12-02 用户要求：每篇文章至少内置 3 张正文图。
    // 本服务上限也是 3 张，所以有效张数下限、上限都收在 3。
    return Math.max(3, Math.min(Math.floor(count), 3));
  }

  private async getOnlyWhenNoMedia(): Promise<boolean> {
    return this.config.onlyWhenNoMedia;
  }

  private async getImageSize(): Promise<string> {
    return this.config.imageSize;
  }

  private async getImageModel(): Promise<string | undefined> {
    return this.config.imageModel;
  }

  private buildImagePrompt(article: WeixinTemplate, index: number): string {
    const profile = resolvePromptProfile(this.config.promptProfile);
    const plain = stripHtml(article.content)
      .replace(/<next_paragraph \/>/g, " ");
    // 2026-12-16：图片只有整个房间、文章重点（墙/定制柜）缺失。
    // 起草时标的 **关键短语** 就是本章重点，抽出来作画面主体置前，
    // 摘录缩短避免主题信号被稀释。
    const marked = [...plain.matchAll(/\*\*([^*]{2,20})\*\*/g)]
      .map((match) => match[1].trim())
      .filter(Boolean);
    // 模型不一定每篇都标 **，再按家具/空间名词词频补主体词，
    // 标题里出现的权重更高。
    const subjectNouns = [
      "定制柜", "成品柜", "整墙柜", "电视墙", "背景墙", "承重墙", "隔断",
      "沙发", "茶几", "餐桌", "岛台", "橱柜", "衣柜", "书柜", "鞋柜",
      "阳台", "玄关", "厨房", "卫生间", "淋浴间", "洗手池", "马桶",
      "卧室", "客厅", "餐厅", "书房", "窗帘", "地板", "瓷砖", "吊顶",
      "灯具", "墙面",
    ];
    const haystack = `${article.title} ${article.title} ${article.title} ${plain}`;
    const frequent = subjectNouns
      .map((noun) => ({
        noun,
        count: haystack.split(noun).length - 1,
      }))
      .filter((entry) => entry.count > 0)
      .sort((a, b) => b.count - a.count)
      .map((entry) => entry.noun);
    const keyPhrases = [...new Set([...marked, ...frequent])].slice(0, 4);
    const content = plain.replace(/\*\*/g, "").slice(0, 150);
    void index;
    return [
      keyPhrases.length
        ? `画面主体：${article.title}，重点突出${keyPhrases.join("、")}`
        : article.title,
      content,
      profile.imageGuidance,
      "photorealistic, no text, no watermark",
    ].filter(Boolean).join("\n");
  }

  private parseImageSize(size: string): { width: number; height: number } {
    const match = size.match(/^(\d+)\*(\d+)$/);
    if (!match) {
      return { width: 1024, height: 1024 };
    }
    return {
      width: Number(match[1]),
      height: Number(match[2]),
    };
  }
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function stripHtml(value: string): string {
  return value
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}
