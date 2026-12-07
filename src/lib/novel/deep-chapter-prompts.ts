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
    `正文首行只写 Markdown 标题，格式为 \`# ${chapterLabel} 名称\`。`,
    "标题只能写名称本身；不要写标题规则、命名依据、括号说明或来源说明等元信息。",
    "禁止重复章号或重复标题；标题只能出现一次，其余内容从正文第一句开始。",
  ]
}

export function buildDeepChapterBriefPrompt(
  contextPrompt: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  lengthSpec: ChapterLengthSpec = DEFAULT_CHAPTER_LENGTH_SPEC,
  options?: { twoSegment?: boolean },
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
    "3b. 对每条本章相关伏笔，列出【当前生命周期状态/处理方式/变化证据/后续仍待回答的问题】，处理方式三选一：【本章推进】（写明推进哪一步、给读者露出什么）/【仅维持】（提及一次防遗忘）/【本章不涉及】（写明原因）。节拍规则：活跃伏笔连续三章及以上未推进的，本章必须优先安排推进或明确写出延后理由；埋设不足两章的伏笔禁止回收；透露程度遵循「读者能感到但看不透」，禁止一次抖完真相。只按上下文标记埋设、推进或回收，不能仅因再次提及就改状态。",
    "3c. 必须单独列出【物理状态清单】：按本章场景顺序，逐场景记录在场人物的姿势/位置、伤情与身体限制、随身持有物、时段；同一人物跨场景的状态变化必须显式标注（如「站→蹲」）。此清单是正文、扩写、返修环节的物理连续性基准。",
    ...(options?.twoSegment ? [
      "3d. 必须给出【分段规划】：把本章拆成前后两段，分段点选在场景边界；写明前半段覆盖哪些场景、收在哪个事件或画面，后半段覆盖其余场景与章末钩子。",
    ] : []),
    "3e. 必须列出【钩子账目】：本章立起的每一个悬念钩子，逐一标注回收计划——「当章闭合」或「转长线」并写明预计回收的卷/章位置。开篇立起的钩子在正文中至少被「想起一次」或明确转成长线，禁止抛出后不再回应。",
    "3f. 必须给出【节拍标注】：给本章每个场景标注张力档位（紧/松/更紧），全章至少包含一个「松」档气口（生活细节、人物闲笔、喘息），禁止全章同一档位一口气到底；场景排列应体现节奏对比。",
    "3g. 必须写明【低估-翻转】（爽点铺垫）：本章谁在什么时刻低估或轻视主角、主角用什么专业能力或行动翻转、对方态度如何变化；若本章确实没有合适人物与情节点，写「本章无低估-翻转」，不得凭空硬造。",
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
  options?: { twoSegment?: boolean },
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
    "3a. 人物物理状态必须与任务书中的【物理状态清单】一致：姿势/位置、伤情与身体限制、随身持有物、时段一经确立不得无故变更；跨场景变化必须写出可见的过渡动作（不能上一句站着下一句蹲着）。",
    "4. 结尾必须留下适合下一章继续推进的钩子。",
    ...(options?.twoSegment
      ? [
          `5. 两段式模式：本次只写前半段——本段目标约 ${Math.max(300, Math.ceil(lengthSpec.targetChars / 2))} 字（整章目标约 ${lengthSpec.targetChars} 字）；写到任务书【分段规划】中前半段结束的场景边界即收笔停住，不要写后半段内容，不要写章末结尾钩子（结尾钩子由后半段完成）；不得提前把整章写完。`,
        ]
      : [
          `5. 字数必须接近完整章节长度：${chapterLengthBoundary(lengthSpec)}阶段3正文草稿控制在 ${lengthSpec.targetChars} 字左右即可，写到完整结尾后立即停止；不能提前收尾，也不能为了补细节新增额外场景。`,
        ]),
    ...(options?.twoSegment
      ? [
          "6. 前半段内部必须自洽完整：包含场景铺陈、行动推进、对话交锋、情绪变化和冲突升级；它是整章的前一半，不是残缺片段。",
        ]
      : [
          "6. 必须写成完整章节，不要只写一个片段；需要包含场景铺陈、行动推进、对话交锋、情绪变化、冲突升级和结尾钩子。",
        ]),
    "7. 禁止复读、循环输出、重复同一段落或用相同句式堆字数；写到完整结尾后立即停止。",
    "7a. 必须按任务书【钩子账目】处理本章每个钩子（当章闭合的闭合，转长线的在正文中至少再被想起一次，禁止抛出后遗忘），并按【节拍标注】的档位安排各场景节奏，全章至少一个「松」档气口。",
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

/** 断点续写的完成哨兵：前文实际已写完整章时，模型只输出此标记，引擎据此跳过拼接。 */
export const DRAFT_COMPLETE_SENTINEL = "〔COMPLETE〕"

export function isDraftCompleteSentinel(text: string): boolean {
  return /^\s*[〔\[【]\s*COMPLETE\s*[〕\]】]\s*$/i.test(text.trim())
}

/**
 * 接缝去重：续写输出开头若逐字复述了前文末句（模型常见毛病， despite 禁复述指令），
 * 剪掉重复部分。句级精确比对（去空白后包含即判定），最多两轮；不做模糊匹配防误删。
 */
export function trimSeamOverlap(existing: string, continuation: string): string {
  let cont = continuation.trim()
  const tailNorm = existing.slice(-400).replace(/\s+/g, "")
  for (let pass = 0; pass < 2; pass += 1) {
    const match = /^([\s\S]{12,160}?[。！？!?…\n])/.exec(cont)
    const sentence = match?.[1]
    if (!sentence) break
    if (tailNorm.includes(sentence.replace(/\s+/g, ""))) {
      cont = cont.slice(sentence.length).replace(/^\s+/, "")
    } else {
      break
    }
  }
  return cont
}

/**
 * 断点续写提示词（2026-11-09 多段生成引擎）：
 * - 反应式（默认）：流异常中断后从实际断点续写，前文可能以半句结尾，要求精确接字；
 * - 计划式（两段式 second 段，options.plannedSecond）：前半段按分段规划收笔后，
 *   从其实际结尾写完剩余场景与章末钩子；
 * - 两者共用同一接缝协议：前文末段锚定 + 任务书【物理状态清单】+ 禁复述 + COMPLETE 哨兵。
 */
export function buildDeepChapterContinuationPrompt(
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  userRequest: string,
  chapterNumber?: number,
  goldenThreeChapter?: GoldenThreeChapterRequest,
  lengthSpec: ChapterLengthSpec = DEFAULT_CHAPTER_LENGTH_SPEC,
  options?: { plannedSecond?: boolean },
): string {
  const modeLine = options?.plannedSecond
    ? "这是两段式生成的后半段：前文是已写成的部分（可能已越过任务书分段规划的前半段边界），请从其实际结尾继续。"
    : "前文因生成中断以半句或不完整段落结尾，请从断点无缝续写：若前文末尾是半句话，你的第一个字要精确接上这半句（不得重复已有字词，也不得另起一句重说）。"
  // 续写字数预算：按前文实际字数计算剩余额度（2026-11-10 修订：
  // 旧文案只说「按剩余篇幅自然推进」，前文已超标时模型仍会继续写，导致整章超标三倍）
  const currentChars = currentContent.replace(/\s+/g, "").length
  const remainingChars = Math.max(300, lengthSpec.targetChars - currentChars)
  return [
    "你是小说正文断点续写助手。",
    modeLine,
    "",
    "硬性要求：",
    "1. 只输出续写的新内容：禁止重复、改写或总结前文的任何句子。",
    "2. 无缝衔接：续写前先核对断点处人物的姿势/位置、伤情、随身持有物、时段（对照任务书【物理状态清单】与前文末段），保持完全连贯，不得无故变化。",
    "3. 写完本章剩余内容直到完整结尾（含结尾钩子），不要中途停笔。",
    "4. 不要再次输出章节标题（标题已在前文开头）；不要输出任何解释、分析或修改说明。",
    `5. 如果前文实际已经写到完整结尾（含结尾钩子），只输出${DRAFT_COMPLETE_SENTINEL}标记，不要输出其他任何内容。`,
    `6. 字数预算：前文约 ${currentChars} 字，整章目标约 ${lengthSpec.targetChars} 字；续写部分控制在约 ${remainingChars} 字以内，写完剩余场景与结尾钩子后立即停止，不要超写。`,
    "",
    chapterNumber ? `目标章节：第${chapterNumber}章` : "目标章节：用户请求中的章节",
    `用户请求：${userRequest}`,
    goldenThreeChapterSection(goldenThreeChapter),
    "",
    "写作任务书：",
    taskBrief,
    "",
    "前文（从其结尾续写）：",
    currentContent,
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
    "4a. 返修不得引入物理状态矛盾：人物姿势/位置、伤情、随身持有物、时段必须与任务书【物理状态清单】及原稿一致；修复审稿问题时不得顺手改动无关的物理细节。",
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
    "5a. 扩写不得改变任何人物的物理状态：姿势/位置、伤情、随身持有物、时段必须与已有正文和任务书【物理状态清单】一致。",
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
    "3a. 事实性细节保护：人物伤情（如「缺了一只手」不得写成「瞎了一只手」）、姿势/位置、随身持有物、称谓、数字等不得在去AI味过程中被近义词替换或走样；替换措辞前先核对确切含义。",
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
    "4. 不得改变剧情因果、人物目标、已完成事件、关键对话含义、人物物理状态（姿势/伤情/持有物/时段）和下一章钩子。",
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
