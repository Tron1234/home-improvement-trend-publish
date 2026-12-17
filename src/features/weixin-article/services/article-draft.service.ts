import type { LLMProvider } from "@src/core/ports/llm.ts";
import type { ArticlePlan } from "@src/features/weixin-article/domain/article-plan.ts";
import type { WeixinTemplate } from "@src/features/weixin-article/domain/renderable-article.ts";
import type { PromptProfileName } from "@src/prompts/prompt-profile.ts";
import { createStructuredJsonCompletion } from "@src/utils/llm-structured-output.ts";
import { stripThinkTags } from "@src/utils/llm-output.ts";
import { Logger } from "@zilla/logger";
import { ARTICLE_LLM_TIMEOUT_MS } from "@src/features/weixin-article/services/article-llm-budget.ts";

const logger = new Logger("weixin-article-draft-service");

interface RawArticleDraft {
  articles?: unknown;
  notes?: unknown;
}

interface RawDraftArticle {
  id?: unknown;
  title?: unknown;
  content?: unknown;
}

export class WeixinArticleDraftService {
  constructor(
    private readonly llm: LLMProvider,
    private readonly promptProfile?: PromptProfileName,
  ) { }

  async draftTemplateData(
    templateData: WeixinTemplate[],
    articlePlan: ArticlePlan,
  ): Promise<WeixinTemplate[]> {
    if (!shouldDraft(articlePlan) || !templateData.length) return templateData;

    try {
      return await createStructuredJsonCompletion<
        RawArticleDraft,
        WeixinTemplate[]
      >({
        label: "文章正文起草",
        llm: this.llm,
        messages: [
          {
            role: "system",
            content: getDraftSystemPrompt(this.promptProfile),
          },
          {
            role: "user",
            content: getDraftUserPrompt(templateData, articlePlan),
          },
        ],
        chatOptions: {
          temperature: 0.35,
          max_tokens: 5200,
          timeoutMs: ARTICLE_LLM_TIMEOUT_MS.draft,
          maxAttempts: 2,
          response_format: { type: "json_object" },
        },
        maxAttempts: 2,
        normalize: (raw) => normalizeDraft(raw, templateData),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[正文起草] AI 生成失败，使用本地正文兜底: ${message}`);
      // 跨章节去重（2026-12-07 manual-79cd3cdd 实证）：同一源文的
      // 多个章节走兜底时都从同一段摘录开头取材，会拼出逐字相同的
      // 正文，成品里同一段话重复出现多次。整轮共用一个已用句集合，
      // 后面的章节只能取前面没用过的句子；取不到不重复内容的章节
      // 直接丢弃，不让重复正文进成品。
      const usedSentences: string[] = [];
      return templateData
        .map((item) => sanitizeFallbackTemplateItem(item, usedSentences))
        .filter((item) => plainReaderTextLength(item.content) >= 120);
    }
  }
}

export function shouldDraft(articlePlan: ArticlePlan): boolean {
  return articlePlan.sections.length > 0;
}

function normalizeDraft(
  raw: RawArticleDraft,
  fallback: WeixinTemplate[],
): WeixinTemplate[] {
  if (!Array.isArray(raw.articles)) {
    throw new Error("正文起草结果缺少 articles 数组");
  }
  const fallbackById = new Map(fallback.map((item) => [item.id, item]));
  const drafted = raw.articles.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as RawDraftArticle;
    const id = stringValue(record.id);
    if (!id || !fallbackById.has(id)) return [];
    const source = fallbackById.get(id)!;
    // 模型可能把标题回成 "..." 这类占位符（2026-12-07 实证），
    // 纯标点标题直接淘汰、用计划里的章节标题。
    const recordTitle = stringValue(record.title);
    const title = isUsableSectionTitle(recordTitle)
      ? recordTitle!
      : source.title;
    const sourceText = stringValue(source.metadata.sourceExcerptText) ??
      source.content;
    const draftedContent = normalizeContent(record.content, sourceText);
    if (!draftedContent) return [];
    // 正文开头重复的可能是文章标题，也可能是源文标题（摘录以源文
    // 标题开头，而章节条目的 title 是章节标题，两者对不上就漏剥，
    // 2026-12-02 manual-f73a562f 实证），两个都剥。
    const content = stripLeadingTitle(
      stripLeadingTitle(draftedContent, title),
      stringValue(source.metadata.originalTitle) ?? undefined,
    );
    if (!content) return [];
    return [{
      ...source,
      title,
      content,
    }];
  });

  if (raw.articles.length > 0 && drafted.length === 0) {
    // 模型返回了 articles 但全部不可用（占位符/过短/对不上 id）：
    // 抛错让结构化输出重试一次；重试仍失败则由 draftTemplateData
    // 的 catch 走整篇源文兜底，而不是把废稿放行。
    throw new Error("正文起草结果全部不可用（占位符或过短）");
  }

  const draftedById = new Map(drafted.map((item) => [item.id, item]));
  // 跨章节去重（2026-12-07）：按章节顺序组装，维护整篇已用句集合。
  // 模型稿与前面章节大面积重复时改走（已去重的）兜底；兜底也凑不出
  // 不重复内容的章节直接丢弃，避免同一段源文在成品里重复出现。
  const usedSentences: string[] = [];
  const result: WeixinTemplate[] = [];
  for (const item of fallback) {
    const draftedItem = draftedById.get(item.id);
    if (
      draftedItem &&
      !isMostlyDuplicate(draftedItem.content, usedSentences)
    ) {
      usedSentences.push(...sentenceListOf(draftedItem.content));
      result.push(draftedItem);
      continue;
    }
    const fallbackItem = sanitizeFallbackTemplateItem(item, usedSentences);
    if (plainReaderTextLength(fallbackItem.content) >= 120) {
      result.push(fallbackItem);
    }
  }
  // 硬下限（2026-12-02 用户要求）：一篇文章最少 800 字。模型稿加
  // 兜底拼出来的总字数仍不足时，抛错触发结构化重试；重试仍不足
  // 则由 draftTemplateData 的 catch 走加长后的源文兜底。
  const totalChars = result.reduce(
    (sum, item) => sum + plainReaderTextLength(item.content),
    0,
  );
  if (raw.articles.length > 0 && totalChars < MIN_ARTICLE_PLAIN_CHARS) {
    throw new Error(
      `正文总字数 ${totalChars} 不足 ${MIN_ARTICLE_PLAIN_CHARS} 字`,
    );
  }
  return result;
}

const MIN_ARTICLE_PLAIN_CHARS = 800;

function plainReaderTextLength(content: string): number {
  return content.replace(/<[^>]+>/g, "").replace(/\s+/g, "").length;
}

// 标题至少要有 3 个有效字（去掉标点与空白后），"..." 这类
// 纯标点占位不算标题。
function isUsableSectionTitle(title?: string): boolean {
  if (!title) return false;
  return title.replace(/[\s\p{P}\p{S}]/gu, "").length >= 3;
}

// 源文摘录里的署名与引流杂质（2026-12-07 manual-225a19a3 实证：
// 「设计 HANGHAR，摄影 Luis Diaz Diaz」混进正文句中、「可私领取」
// 的 P.S. 也被原样摘入）。署名子句按子句剥离，引流句整句丢弃。
const CREDIT_CLAUSE_PATTERN =
  /(设计|摄影|拍摄|图源|图片来源)[:：]?\s*[A-Za-z][A-Za-z ]*(?=[，,；;。！？\s]|$)/g;
const IMAGE_CREDIT_PATTERN = /图源[:：]?\s*\S{2,12}?(?=\s|[，；。]|$)/g;
// 2026-12-14 manual-1ee03421 实证：知乎源文的栏目招募文案
// （住范儿·真实人家招募、报名链接、zhihu 视频链接、✅ 清单）
// 整段混进兜底正文并发布。引流词扩到招募/报名/客服/链接类，
// URL 与勾选符号在 stripSourceJunk 里直接剥掉。
const PROMO_SENTENCE_PATTERN =
  /可私领取|私信领取|扫码领取|加我微信|关注.{0,4}领取|招募|报名方式|咨询客服|点击下方|点击链接|一键get|加入我们|官方平台|百万曝光|明星设计师|保价护航|脑暴|真实人家|住范儿|综艺栏目|原创.{0,6}栏目/u;

function stripSourceJunk(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/www\.[\w.-]+\.[a-z]{2,}(\/\S*)?/gi, "")
    .replace(/[✅✔️☑️]/gu, "")
    .replace(CREDIT_CLAUSE_PATTERN, "")
    .replace(IMAGE_CREDIT_PATTERN, "")
    .replace(/([。！？；])，+/g, "$1")
    .replace(/，+([。！？；])/g, "$1")
    .replace(/[，,]{2,}/g, "，");
}

// 正文拆成纯文本句子清单，供跨章节去重登记与比对。
function sentenceListOf(content: string): string[] {
  const text = content
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return splitSentences(text);
}

// 一句话是否已被用过。不能只比句首：摘录里标题会并进第一句、
// 标点切分也会让同一句话在不同取材来源里长短不一（2026-12-07
// 实测句首 15 字对不齐），故用双向包含判定：任一已用句包含本句
// 句首 15 字，或本句包含任一已用句的句首 15 字，都算用过。
function isSentenceUsed(sentence: string, usedSentences: string[]): boolean {
  const key = sentence.slice(0, 15);
  return usedSentences.some((used) =>
    used === sentence || used.includes(key) ||
    sentence.includes(used.slice(0, 15))
  );
}

// 内容与已用句大面积重合（≥80% 的句子都出现过）即视为重复稿。
function isMostlyDuplicate(
  content: string,
  usedSentences: string[],
): boolean {
  if (usedSentences.length === 0) return false;
  const sentences = sentenceListOf(content);
  if (sentences.length === 0) return false;
  const hits = sentences.filter((sentence) =>
    isSentenceUsed(sentence, usedSentences)
  ).length;
  return hits / sentences.length >= 0.8;
}

// 源文摘录的第一段常以文章标题开头（摘录原文如此），标题会跟着
// 进正文、和微信在正文上方显示的标题重复（2026-12-02 用户反馈）。
// 这里把正文开头与标题相同的前缀去掉。
function stripLeadingTitle(content: string, title?: string): string {
  const expected = (title ?? "").trim();
  if (!expected) return content;
  const parts = content.split("<next_paragraph />")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return content;
  if (parts[0] === expected) {
    parts.shift();
  } else if (parts[0].startsWith(expected)) {
    const rest = parts[0].slice(expected.length).trim();
    if (rest) parts[0] = rest;
    else parts.shift();
  }
  return parts.join("<next_paragraph />");
}

function normalizeContent(
  value: unknown,
  sourceText: string,
): string | undefined {
  const text = Array.isArray(value)
    ? value.map(stringValue).filter(Boolean).join("<next_paragraph />")
    : stringValue(value);
  if (!text) return undefined;
  const normalized = stripThinkTags(text)
    .replace(/<\/?p[^>]*>/gi, "<next_paragraph />")
    .replace(/\n{2,}/g, "<next_paragraph />")
    .replace(/\s*<next_paragraph\s*\/>\s*/g, "<next_paragraph />")
    .trim();
  const sanitized = stripInternalDraftLabels(normalized) ||
    sourceTextToParagraphs(sourceText);
  const finalContent = trimTruncatedParagraphs(
    dropUnsupportedEntityParagraphs(sanitized, sourceText),
  );
  // 硬校验：模型可能把提示词里的“2-4 段正文”当成答案，返回
  // “段1/段2/段3”这类占位符（2026-11-27 manual-3e6e771c 实证）。
  // 占位符或过短的正文视为起草失败，返回 undefined 让该章节走源文兜底；
  // 若全部章节都不可用，normalizeDraft 会抛错触发结构化重试。
  return isUsableDraftContent(finalContent) ? finalContent : undefined;
}

function isUsableDraftContent(content: string): boolean {
  const paragraphs = content
    .split("<next_paragraph />")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!paragraphs.length) return false;
  // 整段只是编号标签（段1、段落 2、第一段、章节3 等）即占位符，不是正文。
  const placeholderPattern =
    /^(第[一二三四五六七八九十百\d]+[段章]|段落?\s*\d+|章节\s*\d+|paragraph\s*\d+|section\s*\d+)$/iu;
  if (paragraphs.some((part) => placeholderPattern.test(part))) return false;
  // 提示词要求每段不少于 120 字：整章节不足 120 字，连一段合格
  // 正文都凑不出，只可能是废稿；真实但简洁的正文不会被误伤。
  const readerText = paragraphs.join("").replace(/\s+/g, "");
  return readerText.length >= 120;
}

// 内容不允许截断（2026-12-15 用户要求，manual-8b32044c 实证：
// 模型稿段落停在「早晚高峰、来」、兜底摘录以「有明卫...」收尾，
// 半句话直接发布）。段落未以句末标点收尾时，回退到最后一个
// 完整句子；回退后太短则整段丢弃。
function trimTruncatedParagraphs(content: string): string {
  return content
    .split(/<next_paragraph\s*\/>/i)
    .map((paragraph) => trimTruncatedTail(paragraph.trim()))
    .filter(Boolean)
    .join("<next_paragraph />");
}

function trimTruncatedTail(paragraph: string): string {
  const text = paragraph.replace(/(\.\.\.|…)+$/u, "").trim();
  if (!text) return "";
  if (/[。！？…”’）》】]$/u.test(text)) return text;
  const boundary = Math.max(
    text.lastIndexOf("。"),
    text.lastIndexOf("！"),
    text.lastIndexOf("？"),
  );
  if (boundary < 30) return "";
  return text.slice(0, boundary + 1);
}

function sanitizeFallbackTemplateItem(
  item: WeixinTemplate,
  usedSentences?: string[],
): WeixinTemplate {
  if (!containsInternalDraftLabel(item.content)) {
    const trimmed = trimTruncatedParagraphs(item.content);
    if (usedSentences) {
      usedSentences.push(...sentenceListOf(trimmed));
    }
    return { ...item, content: trimmed };
  }
  const rebuilt = stringValue(item.metadata.sourceExcerptText)
    ? buildFallbackContent(item, usedSentences)
    : stripInternalDraftLabels(item.content);
  const content = stripLeadingTitle(
    stripLeadingTitle(rebuilt, item.title),
    stringValue(item.metadata.originalTitle) ?? undefined,
  );
  if (usedSentences && content) {
    usedSentences.push(...sentenceListOf(content));
  }
  return {
    ...item,
    content: trimTruncatedParagraphs(content) ||
      "来源信息不足，建议查阅原文后再做判断。",
  };
}

// 兜底正文的取材（模型起草彻底失败时才走）：起草摘录被「编辑摘要」
// 截断后，正文部分常只有七百字上下（2026-12-02 实证 682 字），原文
// 摘录又是同一段开头的 HTML 版本，都不够 800 字下限。真正覆盖全文
// 的是处理后正文（即「编辑摘要」部分，它是流水线对原文的整理稿、
// 起草模型本来就以它为据），所以把它作为第二取材来源。取材按句
// 累积、按句首去重，总量达到 800 字即停，上限约 1400 字。
function buildFallbackContent(
  item: WeixinTemplate,
  usedSentences?: string[],
): string {
  const excerptText = stringValue(item.metadata.sourceExcerptText) ?? "";
  const [excerptMain, excerptSummary] = excerptText.split(/\n{2,}编辑摘要/);
  const summaryBody = (excerptSummary ?? "")
    .replace(/^（[^）]*）：?\s*/, "")
    .split("\n")
    .slice(1)
    .join(" ");
  const candidates = [
    excerptMain ?? "",
    summaryBody,
    stringValue(item.metadata.originalContentExcerpt) ?? "",
  ];
  // 源文标题本身不进正文：标题常以独立句形式出现在摘录开头，
  // stripLeadingTitle 只按整段前缀匹配，标题残句（与首句合并的那
  // 句被跨章节去重跳过后剩下的部分）会漏过去，这里按前缀片段
  // 在取材时直接跳过标题句。
  const titleHeads = [item.title, stringValue(item.metadata.originalTitle)]
    .map((t) => (t ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const sentences: string[] = [];
  let total = 0;
  for (const raw of candidates) {
    if (total >= MIN_ARTICLE_PLAIN_CHARS) break;
    const text = stripSourceJunk(raw)
      .replace(/<[^>]*$/, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    for (const sentence of splitSentences(text)) {
      if (total >= MIN_ARTICLE_PLAIN_CHARS) break;
      // 引流句（P.S. 可私领取之类）整句不进正文。
      if (PROMO_SENTENCE_PATTERN.test(sentence)) continue;
      const sentenceHead = sentence.replace(/\s+/g, " ").trim().slice(0, 20);
      if (
        titleHeads.some((t) =>
          t.startsWith(sentenceHead) || sentenceHead.startsWith(t.slice(0, 20))
        )
      ) continue;
      const key = sentence.slice(0, 15);
      // 其他章节已经用过的句子跳过，接着往后取（跨章节去重）。
      if (usedSentences && isSentenceUsed(sentence, usedSentences)) continue;
      if (sentences.some((picked) => picked.includes(key))) continue;
      sentences.push(sentence);
      total += sentence.replace(/\s+/g, "").length;
    }
  }
  const paragraphs: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    current += sentence;
    if (current.replace(/\s+/g, "").length >= 280) {
      paragraphs.push(current);
      current = "";
    }
  }
  if (current) paragraphs.push(current);
  return paragraphs.join("<next_paragraph />");
}

function splitSentences(text: string): string[] {
  const matched = text.match(/[^。！？；]+[。！？；]+/g) ?? [];
  const rest = text.slice(matched.join("").length).trim();
  return [...matched.map((part) => part.trim()), ...(rest ? [rest] : [])]
    .filter(Boolean);
}

function containsInternalDraftLabel(content: string): boolean {
  return /章节目标|写作角度|待核对编辑要点|可引用来源要点|仅作编辑目标|必须由来源支持/u
    .test(content);
}

function sourceTextToParagraphs(sourceText: string): string {
  // 「编辑摘要」是给模型的内部辅助材料，不进读者正文，只取原文部分。
  const mainText = stripSourceJunk(
    sourceText.split(/\n{2,}编辑摘要/)[0] ?? sourceText,
  );
  const paragraphs = mainText
    .split(/\n{2,}|<next_paragraph\s*\/>/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .filter((part) => !PROMO_SENTENCE_PATTERN.test(part));
  // 旧版只取前 3 段、每段截 400 字，兜底正文常常只有三四百字，
  // 达不到用户要求的每篇最少 800 字（2026-12-02 manual-bb0dd60e
  // 实证只有 346 字）。改为逐段累积到约 1000 字（上限约 1150），
  // 最后一段在句界截断。
  const picked: string[] = [];
  let total = 0;
  for (const part of paragraphs) {
    if (total >= 1000) break;
    const piece = truncateAtSentenceBoundary(part, 1150 - total);
    if (!piece) continue;
    picked.push(piece);
    total += piece.replace(/\s+/g, "").length;
  }
  return picked.join("<next_paragraph />");
}

function truncateAtSentenceBoundary(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength);
  const boundary = Math.max(
    sliced.lastIndexOf("。"),
    sliced.lastIndexOf("！"),
    sliced.lastIndexOf("？"),
    sliced.lastIndexOf("；"),
  );
  return boundary > maxLength * 0.5 ? sliced.slice(0, boundary + 1) : sliced;
}

function stripInternalDraftLabels(content: string): string {
  return content
    .split(/<next_paragraph\s*\/>|\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      if (
        /章节目标|写作角度|待核对编辑要点|仅作编辑目标|必须由来源支持/u
          .test(part)
      ) {
        return [];
      }
      return [part.replace(/^可引用来源要点[:：]\s*/u, "").trim()];
    })
    .filter(Boolean)
    .join("<next_paragraph />");
}

function getDraftSystemPrompt(promptProfile?: PromptProfileName): string {
  return [
    "你是微信公众号资深编辑，负责把文章计划改写成读者可直接阅读的正文。",
    "输出必须是 JSON，不要 Markdown，不要解释。",
    "只允许使用输入中的事实、来源摘要和章节要点。不能新增事实，不能把未披露的信息写成确定事实。",
    "章节标题、章节目标、写作角度、待核对编辑要点都只是编辑计划，不是事实证据。事实只能来自“可引用来源要点”和 sourceUrls 指向的材料。",
    "商业状态、定价、付费/免费、API 是否开放、deprecated/legacy、替代关系、发布时间、参数规格，只有来源明确写出时才能确定表述。",
    "如果编辑计划里的措辞与来源要点冲突，必须以来源为准，并主动把章节标题和正文改成更保守的表述。",
    "如果某个信息没有来源支持，要写成“官方暂未披露”“还需要看后续文档确认”，不要编造 API、价格、参数、发布日期。",
    "每个章节输出 2-4 段自然中文正文，段落之间用 <next_paragraph /> 分隔。",
    "每段标出 1-3 个关键短语，用 **短语** 包裹（每个短语 4-15 字，选尺寸、材料、价格、结论这类读者最该记住的词），排版时会渲染成主题下划线；不要整句标，不要每段都标满。",
    "全文总字数不少于 800 字（中文按字符计）；每个章节 2-4 段，每段不少于 120 字；内容不足时从来源要点中展开适用场景、尺寸、材料、工序和注意事项，不要编造事实，也不要用空话凑字数。",
    "不要输出编辑意图句，比如“本段要说明”“需要回答”。",
    "正文是一篇独立完整的文章：不得出现「本期」「本期文章」「来源简报」「本期看点」等期刊或简报式表述，也不要自我说明文章的来源形态，直接对读者讲内容。",
    "不要输出清单式占位符；如果需要清单，每一点都要有判断或解释。",
    "必须写出完整真实的正文，严禁用「段1」「段2」「段落1」这类编号占位符代替正文内容。",
    "正文里不要出现源文章的发布日期、时间，也不要写「某年某月某日发布」这类表述，直接讲内容本身。",,
    promptProfile ? `当前提示词风格：${promptProfile}` : "",
  ].filter(Boolean).join("\n");
}

function getDraftUserPrompt(
  templateData: WeixinTemplate[],
  articlePlan: ArticlePlan,
): string {
  return JSON.stringify({
    outputContract: {
      articles: [{
        id: "必须等于输入 section id",
        title: "可优化，但必须贴合章节",
        content: "2-4 段读者可读正文，用 <next_paragraph /> 分隔，全文不少于 800 字",
      }],
    },
    articlePlan: {
      format: articlePlan.format,
      thesis: articlePlan.thesis,
      targetReader: articlePlan.targetReader,
      summary: articlePlan.summary,
      riskNotes: articlePlan.riskNotes,
      sections: articlePlan.sections,
    },
    sectionInputs: templateData.map((item) => ({
      id: item.id,
      title: item.title,
      draftHintsAndSourceExcerpts: item.content,
      sourceUrls: item.metadata.sourceUrls ?? [item.url].filter(Boolean),
      sourceArticleIds: item.metadata.sourceArticleIds,
    })),
  });
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function dropUnsupportedEntityParagraphs(
  content: string,
  sourceText: string,
): string {
  const normalizedSource = sourceText.toLowerCase();
  const kept = content.split("<next_paragraph />").map((part) => part.trim())
    .filter(Boolean)
    .map((paragraph) =>
      removeUnsupportedEntitySentences(paragraph, normalizedSource)
    )
    .filter(Boolean);
  return kept.length ? kept.join("<next_paragraph />") : content;
}

function removeUnsupportedEntitySentences(
  paragraph: string,
  normalizedSource: string,
): string {
  const sentences = paragraph.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [
    paragraph,
  ];
  return sentences
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .filter((sentence) =>
      !containsUnsupportedEntity(sentence, normalizedSource)
    )
    .join("")
    .trim();
}

function containsUnsupportedEntity(
  paragraph: string,
  normalizedSource: string,
): boolean {
  const normalizedParagraph = paragraph.toLowerCase();
  return entityGroundingRules.some((rule) =>
    rule.pattern.test(normalizedParagraph) &&
    !rule.pattern.test(normalizedSource)
  );
}

const entityGroundingRules: Array<{ label: string; pattern: RegExp }> = [
  { label: "欧派", pattern: /欧派/ },
  { label: "索菲亚", pattern: /索菲亚/ },
  { label: "尚品宅配", pattern: /尚品宅配/ },
  { label: "圣象", pattern: /圣象/ },
  { label: "马可波罗", pattern: /马可波罗/ },
  { label: "东鹏", pattern: /东鹏/ },
  { label: "诺贝尔瓷砖", pattern: /诺贝尔/ },
  { label: "九牧", pattern: /九牧/ },
  { label: "箭牌", pattern: /箭牌/ },
  { label: "科勒", pattern: /科勒/ },
  { label: "TOTO", pattern: /\btoto\b/i },
  { label: "方太", pattern: /方太/ },
  { label: "老板电器", pattern: /老板电器/ },
  { label: "立邦", pattern: /立邦/ },
  { label: "多乐士", pattern: /多乐士/ },
  { label: "三棵树", pattern: /三棵树/ },
  { label: "ENF 级", pattern: /\benf\b/i },
  { label: "E0 级", pattern: /\be0\b/i },
  { label: "闭水试验", pattern: /闭水试验/ },
  { label: "轻钢龙骨", pattern: /轻钢龙骨/ },
  { label: "沉箱", pattern: /沉箱/ },
  { label: "美缝", pattern: /美缝/ },
];
