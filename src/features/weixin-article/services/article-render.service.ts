import { ScrapedContent } from "@src/core/ports/content-scraper.ts";
import type { ArticlePlan } from "@src/features/weixin-article/domain/article-plan.ts";
import { WeixinTemplate } from "@src/features/weixin-article/domain/renderable-article.ts";

export interface WeixinArticleRenderContext {
  articlePlan?: ArticlePlan;
  /** 文章标题，主题排版的标题引言卡使用。 */
  title?: string;
}

export interface WeixinArticleRenderer {
  setUploadContentImages(enabled: boolean): void;
  setGenerateContentImages?(enabled: boolean): void;
  render(
    templateData: WeixinTemplate[],
    context?: WeixinArticleRenderContext,
  ): Promise<string>;
}

export class WeixinArticleRenderService {
  constructor(private renderer: WeixinArticleRenderer) {}

  public setUploadContentImages(enabled: boolean): void {
    this.renderer.setUploadContentImages(enabled);
  }

  public setGenerateContentImages(enabled: boolean): void {
    this.renderer.setGenerateContentImages?.(enabled);
  }

  public toTemplateData(
    contents: ScrapedContent[],
    articlePlan?: ArticlePlan,
  ): WeixinTemplate[] {
    if (articlePlan && shouldRenderPlanSections(articlePlan)) {
      return this.planSectionsToTemplateData(contents, articlePlan);
    }

    return this.orderByArticlePlan(contents, articlePlan).map((content) => ({
      id: content.id,
      title: content.title,
      content: content.content,
      url: content.url,
      publishDate: content.publishDate,
      metadata: content.metadata,
      keywords: Array.isArray(content.metadata.keywords)
        ? content.metadata.keywords
        : [],
      media: content.media,
    }));
  }

  private planSectionsToTemplateData(
    contents: ScrapedContent[],
    articlePlan: ArticlePlan,
  ): WeixinTemplate[] {
    const byId = new Map(contents.map((content) => [content.id, content]));
    return articlePlan.sections.map((section, index) => {
      const relatedContents = section.articleIds
        .map((id) => byId.get(id))
        .filter((content): content is ScrapedContent => Boolean(content));
      const primary = relatedContents[0] ?? contents[index] ?? contents[0];
      const content = [
        `章节目标（仅作编辑目标，不是事实来源）：${section.intent}`,
        `写作角度（仅作编辑目标，不是事实来源）：${section.angle}`,
        ...section.keyPoints.map((point) =>
          `待核对编辑要点（必须由来源支持后才能写入正文）：${point}`
        ),
        ...relatedContents.slice(0, 2).map((item) =>
          `可引用来源要点：${item.title} - ${truncateText(item.content, 520)}`
        ),
      ].filter(Boolean).join("<next_paragraph />");
      return {
        id: section.id,
        title: section.title,
        content,
        url: primary?.url ?? "",
        publishDate: primary?.publishDate ?? articlePlan.generatedAt,
        metadata: {
          ...(primary?.metadata ?? {}),
          articlePlanFormat: articlePlan.format,
          articlePlanSectionId: section.id,
          sourceArticleIds: section.articleIds,
          sourceUrls: relatedContents.map((item) => item.url),
          sourceExcerptText: relatedContents.map((item) =>
            sourceExcerptForGrounding(item)
          ).join("\n\n"),
          score: primary?.metadata?.score,
        },
        keywords: collectKeywords(relatedContents),
        media: relatedContents.flatMap((item) => item.media ?? []),
      };
    });
  }

  private orderByArticlePlan(
    contents: ScrapedContent[],
    articlePlan?: ArticlePlan,
  ): ScrapedContent[] {
    const plannedIds = articlePlan?.sections
      .flatMap((section) => section.articleIds)
      .filter((id, index, ids) => id && ids.indexOf(id) === index) ?? [];
    if (!plannedIds.length) return contents;

    const byId = new Map(contents.map((content) => [content.id, content]));
    const plannedContents = plannedIds
      .map((id) => byId.get(id))
      .filter((content): content is ScrapedContent => Boolean(content));

    return plannedContents.length ? plannedContents : contents;
  }

  public render(
    templateData: WeixinTemplate[],
    context?: WeixinArticleRenderContext,
  ): Promise<string> {
    return this.renderer.render(templateData, context);
  }
}

function shouldRenderPlanSections(articlePlan: ArticlePlan): boolean {
  return articlePlan.sections.length > 0;
}

function collectKeywords(contents: ScrapedContent[]): string[] {
  return [
    ...new Set(
      contents.flatMap((content) =>
        Array.isArray(content.metadata.keywords)
          ? content.metadata.keywords
          : []
      ),
    ),
  ];
}

function truncateText(text: string, maxLength: number): string {
  // 先剥成纯文本再按句界截断，避免把 HTML 标签、图片链接从中间切断。
  const normalized = text
    .replace(/<next_paragraph \/>/g, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (normalized.length <= maxLength) return normalized;
  const sliced = normalized.slice(0, maxLength);
  const boundary = Math.max(
    sliced.lastIndexOf("。"),
    sliced.lastIndexOf("！"),
    sliced.lastIndexOf("？"),
    sliced.lastIndexOf("\n"),
  );
  return boundary > maxLength * 0.6
    ? sliced.slice(0, boundary + 1)
    : `${sliced}...`;
}

function sourceExcerptForGrounding(content: ScrapedContent): string {
  const originalTitle = typeof content.metadata.originalTitle === "string"
    ? content.metadata.originalTitle
    : content.title;
  const originalContent = typeof content.metadata.originalContentExcerpt ===
      "string"
    ? content.metadata.originalContentExcerpt
    : content.content;
  // 2026-12-02：摘录是起草模型和正文兜底的唯一取材，原预算（处理后
  // 800 / 原文 1200）去重后常不足 800 字，达不到每篇最少 800 字的
  // 要求（manual-bb0dd60e 实证唯一可读文本只有约 757 字），放宽到 1600。
  const processedBody = truncateText(content.content, 1600);
  const originalBody = truncateText(originalContent, 1600);
  const processed = `${content.title}\n${processedBody}`;
  const original = `${originalTitle}\n${originalBody}`;
  if (original === processed) return original;
  // 处理后正文与原文摘录是同一段文本时（只是截断长度不同），再拼一次
  // 「编辑摘要」会让同一段在正文里出现两遍；内容重合时只保留原文。
  const compact = (value: string) => value.replace(/\s+/g, "");
  if (
    compact(originalBody).includes(compact(processedBody)) ||
    compact(processedBody).includes(compact(originalBody))
  ) {
    return original;
  }
  return `${original}\n\n编辑摘要（仅作辅助，不作为额外事实）：\n${processed}`;
}
