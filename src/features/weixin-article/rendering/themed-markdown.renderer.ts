import { Logger } from "@zilla/logger";
import type { WeixinTemplate } from "@src/features/weixin-article/domain/renderable-article.ts";
import type { WeixinArticleRenderContext } from "@src/features/weixin-article/services/article-render.service.ts";

/**
 * 主题排版渲染（2026-12-14 用户选定陶然主题）。
 *
 * 把起草好的章节组装成 Markdown，子进程调用 wechat-skill 的
 * render_article.py（AGPL，独立克隆在项目同级目录，不抄进本仓库）
 * 渲染成公众号合规的内联 HTML。图片先用占位 URL 进 Markdown，
 * 渲染后再换回真实图片地址（data URI 或外链），后续仍走原有的
 * processRenderedImages 上传微信。渲染失败由调用方回退 minimal。
 */
export interface ThemedRenderOptions {
  /** 主题标识，默认 peach-soft（陶然）。 */
  theme?: string;
  /** render_article.py 路径，相对项目根目录或绝对路径。 */
  scriptPath?: string;
  /** Python 解释器，默认 python3。 */
  pythonPath?: string;
}

const logger = new Logger("themed-markdown-renderer");
const IMAGE_PLACEHOLDER_PREFIX = "https://trendpublish.invalid/themed-image-";
const MAX_BODY_IMAGES = 6;
const RENDER_TIMEOUT_MS = 60_000;

export async function renderThemedArticle(
  articles: WeixinTemplate[],
  context: WeixinArticleRenderContext | undefined,
  options: ThemedRenderOptions = {},
): Promise<string> {
  const theme = options.theme ?? "peach-soft";
  const scriptPath = options.scriptPath ??
    "../wechat-skill/render_article.py";
  const pythonPath = options.pythonPath ?? "python3";
  const { markdown, imageUrls } = buildArticleMarkdown(articles, context);

  const tmpDir = await Deno.makeTempDir({ prefix: "trendpublish-themed-" });
  try {
    const markdownPath = `${tmpDir}/article.md`;
    const htmlPath = `${tmpDir}/article.html`;
    await Deno.writeTextFile(markdownPath, markdown);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RENDER_TIMEOUT_MS);
    let output: Deno.CommandOutput;
    try {
      output = await new Deno.Command(pythonPath, {
        args: [
          scriptPath,
          "--article",
          markdownPath,
          "--theme",
          theme,
          "--output",
          htmlPath,
        ],
        stdout: "piped",
        stderr: "piped",
        signal: controller.signal,
      }).output();
    } finally {
      clearTimeout(timer);
    }
    if (output.code !== 0) {
      const stderr = new TextDecoder().decode(output.stderr).trim();
      throw new Error(
        `主题渲染器退出码 ${output.code}${stderr ? `: ${stderr}` : ""}`,
      );
    }

    let html = await Deno.readTextFile(htmlPath);
    imageUrls.forEach((url, index) => {
      html = html.split(`${IMAGE_PLACEHOLDER_PREFIX}${index + 1}.png`)
        .join(url);
    });
    if (!html.trim()) {
      throw new Error("主题渲染器输出为空");
    }
    logger.info(
      `主题排版完成: theme=${theme}, 图片 ${imageUrls.length} 张, HTML ${html.length} 字符`,
    );
    return html;
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

interface MarkdownSection {
  title: string;
  paragraphs: string[];
}

export function buildArticleMarkdown(
  articles: WeixinTemplate[],
  context?: WeixinArticleRenderContext,
): { markdown: string; imageUrls: string[] } {
  const title = cleanInlineText(context?.title ?? "") ||
    cleanInlineText(articles[0]?.title ?? "") ||
    "筑家录";
  const thesis = cleanInlineText(context?.articlePlan?.thesis ?? "");

  const imageUrls: string[] = [];
  const sections: MarkdownSection[] = [];
  for (const article of articles) {
    for (const url of extractImageUrls(article.content)) {
      if (!imageUrls.includes(url) && imageUrls.length < MAX_BODY_IMAGES) {
        imageUrls.push(url);
      }
    }
    const sectionTitle = cleanInlineText(article.title ?? "");
    const paragraphs = splitParagraphs(article.content).filter(
      (paragraph) =>
        paragraph.length >= 2 && paragraph !== sectionTitle &&
        paragraph !== title,
    );
    if (paragraphs.length > 0) {
      sections.push({
        title: isUsableHeading(sectionTitle, title) ? sectionTitle : "",
        paragraphs,
      });
    }
  }
  if (sections.length === 0) {
    throw new Error("主题排版没有可渲染的正文段落");
  }

  const imageLine = (index: number) =>
    `![](${IMAGE_PLACEHOLDER_PREFIX}${index + 1}.png)`;
  const lines: string[] = [`# ${title}`, ""];
  if (thesis) {
    // 渲染器会把全文第一段当 hero 引言并从正文消费掉。导语用
    // thesis 完整句充当引言，第一章正文才不会被吃掉只剩图片
    // （2026-12-15 manual-8b32044c 实证 01 章节只剩配图）。
    lines.push(thesis, "");
  }

  if (sections.length === 1) {
    // 单章节时图片按段落均匀插入，避免全堆在开头。
    const paragraphs = sections[0].paragraphs;
    if (sections[0].title) lines.push(`## ${sections[0].title}`, "");
    let imageIndex = 0;
    paragraphs.forEach((paragraph, index) => {
      lines.push(paragraph, "");
      const due = Math.floor(
        ((index + 1) / paragraphs.length) * imageUrls.length,
      );
      while (imageIndex < due && imageIndex < imageUrls.length) {
        lines.push(imageLine(imageIndex++), "");
      }
    });
    while (imageIndex < imageUrls.length) {
      lines.push(imageLine(imageIndex++), "");
    }
  } else {
    // 多章节时图片落在章节间隙：gap 0 在第一章前，其余在章节之间。
    const gaps = imageUrls.map((_, index) =>
      Math.round((index * sections.length) / imageUrls.length)
    );
    let imageIndex = 0;
    const flushGap = (gap: number) => {
      while (imageIndex < imageUrls.length && gaps[imageIndex] === gap) {
        lines.push(imageLine(imageIndex++), "");
      }
    };
    sections.forEach((section, index) => {
      flushGap(index);
      if (section.title) lines.push(`## ${section.title}`, "");
      for (const paragraph of section.paragraphs) {
        lines.push(paragraph, "");
      }
    });
    flushGap(sections.length);
    while (imageIndex < imageUrls.length) {
      lines.push(imageLine(imageIndex++), "");
    }
  }

  return { markdown: lines.join("\n"), imageUrls };
}

function extractImageUrls(content: string): string[] {
  const urls: string[] = [];
  const pattern = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const url = match[1].trim();
    if (url) urls.push(url);
  }
  return urls;
}

function splitParagraphs(content: string): string[] {
  return content
    .split(/<next_paragraph\s*\/>/i)
    .flatMap((chunk) => chunk.split(/\n{2,}/))
    .map((chunk) => cleanParagraph(chunk))
    .filter(Boolean);
}

function cleanParagraph(chunk: string): string {
  return decodeEntities(
    chunk
      .replace(/<img\b[^>]*>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function cleanInlineText(text: string): string {
  return decodeEntities(text.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function isUsableHeading(sectionTitle: string, articleTitle: string): boolean {
  if (!sectionTitle || sectionTitle === articleTitle) return false;
  const meaningful = sectionTitle.replace(/[^\p{L}\p{N}]/gu, "");
  return meaningful.length >= 3;
}
