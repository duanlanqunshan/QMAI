import type { NovelReviewResult } from "./review-adapter"
import { buildGoldenThreeChapterDirective, type GoldenThreeChapterRequest } from "./golden-three-chapters"
import { buildHumanWritingDirective } from "@/lib/writing/human-writing"

export const DEEP_CHAPTER_TARGET_CHARS = 3000
export const DEEP_CHAPTER_MIN_CHARS = 2700
export const DEEP_CHAPTER_DRAFT_MAX_CHARS = 3750
export const DEEP_CHAPTER_MAX_OUTPUT_TOKENS = 16000

// 字数规格的比例系数（全链路参数化到“单章目标字数”，可任意调大调小）：
const SOFT_MIN_RATIO = 0.9 // 软性最低合格字数 = 目标 90%
const DRAFT_MAX_RATIO = 1.25 // 草稿上限 = 目标 125%（给扩写/润色留足余量，避免推理模型提前收尾）
const TOKENS_PER_CHAR = 4 // 用户要求（2026-11-02）：4000 字档也要给满 16000；4 倍余量覆盖扩写/返修补足
export const MIN_OUTPUT_TOKENS = 10000 // 输出 token 最低预算；上限 16000 是用户指定的下限值。
// 注意：hcnsec 中转对 max_tokens≥16000 的非流式请求实测会挂死（2026-11-02），流式行为
// 待观察；若深度链路再次整体空响应/超时，可回退 8192 或换官方端点后用更大预算。

/** 章节生成字数规格：由设置中的“单章目标字数”推算（issue #8）。 */
export interface ChapterLengthSpec {
  targetChars: number
  /** 软性最低合格字数：低于此值视为正文初稿未完成，触发扩写/审稿返修。 */
  minChars: number
  /** 草稿允许的上限字数（仅作提示，不强制截断）。 */
  draftMaxChars: number
  /** 输出 token 预算，已含思考模型 CoT 余量。 */
  maxOutputTokens: number
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function deriveLengthSpec(target: number): ChapterLengthSpec {
  return {
    targetChars: target,
    // 软性下限 = 目标 90%，但至少 300、且给目标留 ≥100 字弹性区间
    minChars: clampInt(target * SOFT_MIN_RATIO, 300, target - 100),
    draftMaxChars: clampInt(target * DRAFT_MAX_RATIO, target + 100, target * 2),
    maxOutputTokens: clampInt(Math.round(target * TOKENS_PER_CHAR), MIN_OUTPUT_TOKENS, DEEP_CHAPTER_MAX_OUTPUT_TOKENS),
  }
}

export const DEFAULT_CHAPTER_LENGTH_SPEC: ChapterLengthSpec = deriveLengthSpec(DEEP_CHAPTER_TARGET_CHARS)

export function resolveChapterLengthSpec(targetChars?: number): ChapterLengthSpec {
  const target = Number.isFinite(targetChars) && (targetChars as number) > 0
    ? Math.max(500, Math.min(20000, Math.round(targetChars as number)))
    : DEEP_CHAPTER_TARGET_CHARS
  return deriveLengthSpec(target)
}

function chapterLengthBoundary(lengthSpec: ChapterLengthSpec): string {
  return `目标约 ${lengthSpec.targetChars} 字；低于 ${lengthSpec.minChars} 字视为正文初稿未完成。`
}

function chapterTitleDirective(chapterNumber?: number): string[] {
  const chapterLabel = chapterNumber ? `第${chapterNumber}章` : "第N章"
  return [
    "章节标题要求：优先沿用章纲中已有的章节名称；如果章纲没有章节名称，请根据本章核心冲突自动拟定一个简洁章节名称。",
    `正文必须以 Markdown 标题开头，格式严格为 \`# ${chapterLabel} 章节名称\`。`,
    "必须保留并输出章节标题；如果已有正文标题，须修正为上述格式，且标题只能出现一次。",
  ]
}

export function buildDeepChapterBriefPrompt(
  contextPrompt: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  lengthSpec: ChapterLengthSpec = DEFAULT_CHAPTER_LENGTH_SPEC,
): string {
  return [
    "你是小说写作任务规划助手。",
    "请基于上下文输出一份写作任务书，供后续创作使用。",
    "",
    "硬性要求：",
    "1. 只输出任务书，不要写故事片段。",
    "2. 必须列出本章必须完成、禁止违背、角色状态、人物弧线推进、伏笔推进与结尾钩子。",
    "2a. 必须单独列出本章章节名称：优先使用章纲已有名称；章纲没有名称时，根据本章核心冲突自动拟定名称。格式：章节名称：名称。",
    "3. 如果上下文不足，写明缺失项，并给出最小补全方向。",
    "3a. 对每位本章重点角色，区分【当前状态/本章触发/选择或行动/代价与后果/相对既有弧线的变化】；无真实变化时明确写‘本章不推进弧线’，不得为制造成长而强行反转性格。",
    "3b. 对每条本章相关伏笔，列出【当前生命周期状态/本章是否触及/变化证据/后续仍待回答的问题】；只按上下文标记埋设、推进或回收，不能仅因再次提及就改状态。",
    `4. 后续正文必须按完整章节规划，${chapterLengthBoundary(lengthSpec)}`,
    "5. 任务书必须规划足够的场景推进、冲突升级、人物互动、细节描写和结尾钩子，避免只写一个短场景。",
    ...chapterTitleDirective(chapterNumber),
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

export function buildDeepChapterDraftPrompt(
  contextPrompt: string,
  taskBrief: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  lengthSpec: ChapterLengthSpec = DEFAULT_CHAPTER_LENGTH_SPEC,
): string {
  return [
    "你是专业小说正文写作助手。",
    buildHumanWritingDirective(),
    "请严格根据上下文和写作任务书起草章节正文。",
    "",
    "输出要求：",
    "1. 只输出可直接保存到章节库的小说正文。",
    "2. 不要输出分析、任务书、审稿说明、引用来源或后续建议。",
    "3. 严格承接上一章结尾，遵守大纲、记忆、人设、伏笔和时间线；角色变化必须由可见的事件、选择及代价支撑，不能跳过过程直接改变立场。",
    "4. 结尾必须留下适合下一章继续推进的钩子。",
    `5. 字数必须接近完整章节长度：${chapterLengthBoundary(lengthSpec)}阶段3正文草稿控制在 ${lengthSpec.targetChars} 字左右即可，写到完整结尾后立即停止；不能提前收尾，也不能为了补细节新增额外场景。`,
    "6. 必须写成完整章节，不要只写一个片段；需要包含场景铺陈、行动推进、对话交锋、情绪变化、冲突升级和结尾钩子。",
    "7. 禁止复读、循环输出、重复同一段落或用相同句式堆字数；写到完整结尾后立即停止。",
    ...chapterTitleDirective(chapterNumber),
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

export function buildDeepChapterRevisionPrompt(
  contextPrompt: string,
  taskBrief: string,
  draftContent: string,
  reviewResults: NovelReviewResult[],
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
): string {
  return [
    "你是小说正文返修助手。",
    buildHumanWritingDirective(),
    "请根据审稿问题返修章节正文。",
    "",
    "硬性要求：",
    "1. 只输出返修后的小说正文。",
    "2. 不要输出解释、审稿说明、修改清单或后续建议。",
    "3. 优先修复审稿指出的问题，不要无关改写；保留已建立的人物弧线因果与伏笔生命周期，不把‘推进’擅自改成‘回收’。",
    "4. 必须继续遵守写作任务书和上下文。",
    "5. 不再强制调整到固定字数区间；只修复审稿指出的阻断问题，并保留当前章节的有效剧情容量。",
    "6. 禁止复读、循环输出、重复同一段落或用相同句式堆字数；写到完整结尾后立即停止。",
    ...chapterTitleDirective(chapterNumber),
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "审稿问题：",
    formatReviewIssues(reviewResults),
    "",
    "原始初稿：",
    draftContent,
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

export function buildDeepChapterExpansionPrompt(
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  lengthSpec: ChapterLengthSpec = DEFAULT_CHAPTER_LENGTH_SPEC,
): string {
  return [
    "你是小说正文扩写补足助手。",
    buildHumanWritingDirective(),
    "当前章节正文明显过短，请在不推翻已有内容的前提下扩写补足为完整章节。",
    "",
    "硬性要求：",
    "1. 只输出扩写补足后的完整小说正文。",
    "2. 必须保留并自然融合原有正文的有效内容，不要输出解释、分析或修改说明。",
    `3. ${chapterLengthBoundary(lengthSpec)}`,
    "4. 扩写时补足场景铺陈、动作细节、对话交锋、心理变化、冲突升级和结尾钩子。",
    "5. 必须严格遵守写作任务书、上下文、人物状态、伏笔和时间线，不要新增会推翻设定的剧情。",
    "6. 禁止复读、循环输出、重复同一段落或用相同句式堆字数；写到完整结尾后立即停止。",
    ...chapterTitleDirective(chapterNumber),
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "当前过短正文：",
    currentContent,
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

export function buildDeepChapterFinalPolishPrompt(
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  customDeAiSkill?: string,
): string {
  const deAiRules = buildHumanWritingDirective(customDeAiSkill)
  return [
    "你是小说正文最终质检与去AI味助手。",
    "请对二次审查/返修后的章节做最后一遍简单审查，并进行去AI味处理。",
    "",
    "处理目标：",
    "1. 检查是否存在明显复读、循环段落、前后矛盾、突兀跳转、解释腔和机械套话。",
    "2. 去掉 AI 味：减少总结腔、模板句、过度解释、相同句式堆叠和空泛形容。",
    "3. 保留原有剧情事实、人物关系、人物弧线因果、时间线、伏笔生命周期和章节结尾钩子，不要另起新剧情；如有改动，确保由正文已有证据支撑。",
    "4. 只做必要的自然化、顺滑化和轻量修补，不要大幅重写。",
    "5. 不再强制压缩到固定字数区间；只做必要的自然化、顺滑化和轻量修补，禁止为了凑字数复读。",
    "6. 只输出最终可保存的小说正文，不要输出审查报告、解释或修改说明；必须保留并输出章节标题。",
    ...chapterTitleDirective(chapterNumber),
    "",
    deAiRules,
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "待最终简单审查与去AI味正文：",
    currentContent,
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

export function buildDeepChapterLengthRewritePrompt(
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
): string {
  return [
    "你是小说正文轻量整理助手。",
    buildHumanWritingDirective(),
    "请基于阶段3正文草稿做必要整理，在不影响剧情主线、人物行动、关键冲突和结尾钩子的前提下，酌情删减明显重复、循环输出和无效解释。",
    "",
    "硬性要求：",
    "1. 只输出优化后的完整小说正文，不要输出解释、分析或修改说明；必须保留并输出章节标题。",
    ...chapterTitleDirective(chapterNumber),
    "2. 不强制压缩到固定字数区间；保留当前章节的有效剧情容量。",
    "3. 如果当前正文明显重复或循环，优先删掉重复内容，不得继续扩写。",
    "4. 不得改变剧情因果、人物目标、已完成事件、关键对话含义和下一章钩子。",
    "5. 可以优化环境、氛围、心理和过渡，但每一段都必须推动剧情、冲突、人物关系或期待。",
    "6. 写到完整结尾后立即停止。",
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "当前过长正文：",
    currentContent,
    "",
    "上下文：",
    contextPrompt,
  ].join("\n")
}

function goldenThreeChapterSection(goldenThreeChapter?: GoldenThreeChapterRequest): string {
  return buildGoldenThreeChapterDirective(goldenThreeChapter)
}

function formatReviewIssues(reviewResults: NovelReviewResult[]): string {
  if (reviewResults.length === 0) return "未发现问题。"
  return reviewResults
    .map((item, index) => [
      `${index + 1}. [${item.severity}] ${item.message}`,
      item.evidence ? `证据：${item.evidence}` : "",
      item.relatedMemory ? `相关记忆：${item.relatedMemory}` : "",
      item.suggestion ? `建议：${item.suggestion}` : "",
    ].filter(Boolean).join("\n"))
    .join("\n\n")
}
