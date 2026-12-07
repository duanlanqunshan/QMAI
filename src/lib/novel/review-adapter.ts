import { streamChat, type StreamCallbacks } from "@/lib/llm-client"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { nextReasoningOutputBudget, resolveGenerationBudget } from "@/lib/generation-budget"
import { isReasoningOnlyResponseError } from "@/lib/llm-errors"
import { getOutputLanguage, buildLanguageReminder } from "@/lib/output-language"
import { contextPackToPrompt, buildContextPack, type ContextPack } from "./context-engine"
import { resolveNovelModel } from "./model-resolver"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { searchWiki } from "@/lib/search"
import { getFileName } from "@/lib/path-utils"
import { computeContextBudget } from "@/lib/context-budget"
import { readFile } from "@/commands/fs"
import { diffLinesToRows } from "@/lib/text-diff"

export interface NovelReviewResult {
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  relatedMemory: string
  suggestion: string
}

/** 审稿开始前回传给 UI 的本次实际加载的参考资料清单（中文展示用）。 */
export interface ReviewLoadedContext {
  /** 📄 目标章节（来自 ContextPack.task） */
  chapter?: string
  /** 🎯 章纲要求（来自 ContextPack.chapterGoal） */
  outlineGoal?: string
  /** 👤 相关人物（来自 ContextPack.characterStates，按行取要点） */
  characters?: string[]
  /** 🧠 核心记忆/伏笔（来自 ContextPack.foreshadowingStates，按行取要点） */
  memories?: string[]
  /** 📚 参考维基源（中文标题列表，来自轻量检索命中的 wiki 文件 frontmatter title） */
  wikiSources?: string[]
}

export interface NovelReviewCallbacks {
  onThinking?: (content: string) => void
  /** 审稿开始前回传本次实际加载的参考资料清单（emoji 中文列表数据源）。 */
  onContextLoaded?: (ctx: ReviewLoadedContext) => void
}

const REVIEW_CONNECTION_ATTEMPTS = 3
const REVIEW_RETRY_DELAYS = [2000, 4000]

function isReviewConnectionLost(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /connection lost|during streaming|fetch failed|econnreset|etimedout|econnrefused|socket hang up|failed to fetch|network error|network request failed/i.test(error.message)
}

async function waitForReviewRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

const REVIEW_DIMENSIONS = [
  "是否违背总大纲",
  "是否违背分卷大纲",
  "是否违背章节目标",
  "本章必须完成项是否已完成",
  "本章避免违背项是否存在违背",
  "下一章推进建议是否被忽略或反向推进",
  "是否人设崩坏",
  "是否人物动机不一致",
  "是否时间线错误",
  // 物理连续性（2026-11-09）：同段内姿势/伤情/持有物矛盾此前无人负责检查
  // （实测案例：「站着醒来」紧接「蹲在屋子中间」、「缺了一只手」被写成「瞎了一只手」）
  "是否人物物理状态前后矛盾（姿势/位置、伤情、随身持有物、时段；如前文站着后文蹲着、缺了一只手写成瞎了一只手）",
  // 数字一致性（2026-11-10）：跨句数字矛盾（「活了两个月」vs「半月前」、「两天来」与单日时间线）此前无人负责
  "是否数字前后不一致（人物存活时长、日期、相对时长、账目等数字前后矛盾或与上下文冲突）",
  // 钩子回收（2026-11-10）：开篇立起的悬念被正文遗忘（如「牌是被人塞进手里的」之后再无任何提及）
  "是否正文立起后未再回应的悬念（开篇或中段抛出的钩子被遗忘，之后再无任何提及或呼应）",
  "是否地点错误",
  "是否能力体系崩坏",
  "是否伏笔遗忘",
  "是否提前泄露秘密",
  "是否角色知道了不该知道的信息",
  "是否新增未登记设定",
  "是否剧情水文",
  "是否缺少章节钩子",
  // 以下维度与审查中心六维审查对齐，避免保存前审稿与审查中心结论矛盾：
  "是否爽点缺失或爽点被旁人代打/作者硬送削弱",
  "是否新增规则/设定缺少边界代价与触发条件",
  "是否节奏拖沓或场景缺目标阻力结果",
  "是否结尾未在高张力或强情绪点收束",
  "是否未留下新危机/新目标/新反转使读者失去追读动力",
  // 跨章复用漂移复查（Bug2-B）：防止本章"复用前文关键段但措辞漂移"——
  // 原样复用应逐字照搬，一旦改写就会形成剧情/语义矛盾。
  "是否原样复用前文关键段但措辞已漂移（非原样照搬）",
]

export function buildReviewPrompt(pack: ContextPack, chapterContent: string): string {
  const novelConfig = useWikiStore.getState().novelConfig
  const contextBudget = novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : 128000
  return `${contextPackToPrompt(pack, contextBudget)}

审稿维度（每条都必须给出 pass 或 issue，不允许只查明显错误）：
${REVIEW_DIMENSIONS.map((key, i) => `${i + 1}. ${i18n.t(key)}`).join("\n")}

${i18n.t("novel.reviewPrompt.specialChecksTitle")}
- ${i18n.t("novel.reviewPrompt.specialChecks.mustDo")}
- ${i18n.t("novel.reviewPrompt.specialChecks.mustAvoid")}
- ${i18n.t("novel.reviewPrompt.specialChecks.nextChapterAdvice")}

【跨章复用漂移复查 · 强制规则】
当本章存在原样复用前文章节（演讲、口号、信件、布告等）时，须按以下阈值判定：
- 字符差异率 < 30%：视为原样复用，pass，不发 issue。
- 字符差异率 30% ~ 70%：视为"复用但措辞漂移"，发 warning，type=style，message 必须标出本章正文片段与前文复用段的差异位置，suggestion 给出"逐字照搬前文原文"的修改建议。
- 字符差异率 > 70%：视为已重写（非复用），pass，不发 issue。
注意：reviewTopChapterEnding 与 recentSummaries 是前文原文线索来源，比对时引用即可；不得凭素材不足脑补前文。

${i18n.t("novel.reviewPrompt.chapterContent")}
${chapterContent.slice(0, 8000)}

${i18n.t("novel.reviewPrompt.outputFormat")}
[
  {
    "severity": "error|warning|info",
    "type": "character_consistency|timeline|foreshadowing|setting|plot|style",
    "message": "问题描述",
    "evidence": "正文片段",
    "relatedMemory": "相关记忆引用",
    "suggestion": "修改建议"
  }
]

${i18n.t("novel.reviewPrompt.emptyArrayFallback")}`
}

const HARD_REVIEW_DIMENSIONS = [
  "是否违背总大纲、分卷大纲或章节目标",
  "本章必须完成项是否已完成、避免违背项是否被触犯",
  "是否人设崩坏或人物动机不一致",
  "是否时间线错误",
  "是否人物物理状态前后矛盾（姿势/位置、伤情、随身持有物、时段）",
  "是否数字前后不一致",
  "是否地点错误或能力体系崩坏",
  "是否伏笔遗忘、提前泄露秘密或角色知道不该知道的信息",
  "是否新增未登记设定",
  "是否原样复用前文关键段但措辞已漂移",
]

const REVIEW_JSON_INSTRUCTION = `直接输出 JSON 数组，不要代码块、分析或前言后记。每个问题对象格式：
[{"severity":"error|warning|info","type":"character_consistency|timeline|foreshadowing|setting|plot|style","message":"问题描述","evidence":"正文逐字片段","relatedMemory":"相关素材引用","suggestion":"修改建议"}]
没有问题时输出 []。证据不足时必须 pass，不得编造。`

function buildHardConstraintContext(pack: ContextPack): string {
  const sections: Array<[string, string | string[]]> = [
    ["当前任务", pack.task],
    ["章节目标", pack.chapterGoal],
    ["大纲要求", pack.outline.slice(0, 12000)],
    ["上一章结尾", pack.previousChapterEnding.slice(0, 2500)],
    ["最近剧情摘要", pack.recentSummaries.slice(-3)],
    ["人物状态", pack.characterStates.slice(0, 4000)],
    ["人物小传硬约束", pack.characterBios.slice(0, 4000)],
    ["角色认知状态", pack.cognitionStates.slice(0, 3000)],
    ["时间线", pack.timeline.slice(0, 3000)],
    ["伏笔状态", pack.foreshadowingStates.slice(0, 3000)],
    ["能力/正史规则", pack.canonRules.slice(0, 3000)],
    ["相关地点/组织/物品", pack.relatedSettings.slice(0, 3000)],
    ["术语守卫", pack.terminologyGuard.slice(0, 2000)],
    ["本章必须完成", pack.mustDo],
    ["本章禁止违背", pack.mustAvoid],
  ]
  return sections
    .filter(([, value]) => Array.isArray(value) ? value.length > 0 : Boolean(value.trim()))
    .map(([title, value]) => `## ${title}\n${Array.isArray(value) ? value.join("\n") : value}`)
    .join("\n\n")
}

function buildCompactReviewPrompt(pack: ContextPack, chapterContent: string): string {
  return `${buildHardConstraintContext(pack)}

## 精简硬约束审稿
完整审稿分析未能完成。本轮只检查会导致剧情或设定错误的硬约束，不评价文风、节奏、爽点或追读性，也不得把未检查的质量维度视为通过：
${HARD_REVIEW_DIMENSIONS.map((item, index) => `${index + 1}. ${item}`).join("\n")}

## 章节正文
${chapterContent.slice(0, 8000)}

${REVIEW_JSON_INSTRUCTION}`
}

function renderPolishDiff(previousContent: string, finalContent: string): string {
  const rows = diffLinesToRows(previousContent, finalContent).filter((row) => row.kind !== "same")
  if (rows.length === 0) return "（无文本差异）"
  const limited = rows.slice(0, 60)
  const text = limited.map((row) => {
    const before = (row.originalText ?? "").slice(0, 400)
    const after = (row.modifiedText ?? "").slice(0, 400)
    if (row.kind === "added") return `+ ${after}`
    if (row.kind === "removed") return `- ${before}`
    return `- ${before}\n+ ${after}`
  }).join("\n")
  return `${text}${rows.length > limited.length ? `\n（其余 ${rows.length - limited.length} 行差异省略）` : ""}`
}

function buildPolishDiffReviewPrompt(pack: ContextPack, previousContent: string, finalContent: string): string {
  return `${buildHardConstraintContext(pack)}

## 终稿一致性复核：润色前后差异
只检查润色差异是否引入新的剧情、人物、物理状态、时间线、数字、认知或设定冲突；不重复完整文风、节奏、爽点与追读性审稿。
${HARD_REVIEW_DIMENSIONS.map((item, index) => `${index + 1}. ${item}`).join("\n")}

### 润色前后差异
${renderPolishDiff(previousContent, finalContent)}

### 润色后完整正文
${finalContent.slice(0, 8000)}

${REVIEW_JSON_INSTRUCTION}`
}

/**
 * 从 ContextPack 已有字段提取 emoji 中文清单数据，供 UI 展示
 * 【已加载的写作参考资料】。不二次检索，只读 pack 中已拼接好的文本。
 */
function extractLoadedContext(pack: ContextPack, wikiSources: string[]): ReviewLoadedContext {
  const splitLines = (s: string | undefined): string[] | undefined => {
    if (!s || !s.trim()) return undefined
    const items = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    return items.length > 0 ? items.slice(0, 6) : undefined
  }
  return {
    chapter: pack.task?.trim() || undefined,
    outlineGoal: pack.chapterGoal?.trim() || undefined,
    characters: splitLines(pack.characterStates),
    memories: splitLines(pack.foreshadowingStates),
    wikiSources: wikiSources.length > 0 ? wikiSources.slice(0, 12) : undefined,
  }
}

/**
 * 复用 chat-panel.tsx 改章节流程的轻量检索逻辑（searchWiki topK=10 + 图谱 1 跳扩展），
 * 只收命中 wiki 文件的 frontmatter 中文 title，不构造 systemMessages、不重复 buildContextPack。
 */
async function collectWikiSourceTitles(projectPath: string, chapterNumber: number | undefined): Promise<string[]> {
  const titles: string[] = []
  const seen = new Set<string>()
  try {
    const query = chapterNumber ? `第${chapterNumber}章 章节 伏笔 人设 时间线 设定` : "章节 伏笔 人设 时间线 设定"
    const topResults = await searchWiki(projectPath, query, {
      rerank: true,
      topK: 10,
      rerankPurpose: "用于审稿时挑选最值得展示的参考维基源中文标题清单。",
    }).catch(() => [])

    const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
    const dataVersion = useWikiStore.getState().dataVersion
    const graph = await buildRetrievalGraph(projectPath, dataVersion).catch(() => null)
    const searchHitPaths = new Set(topResults.map((r) => r.path))
    const graphExpansions: { title: string; path: string; relevance: number }[] = []
    if (graph) {
      for (const result of topResults) {
        const nodeId = getFileName(result.path).replace(/\.md$/, "")
        const related = getRelatedNodes(nodeId, graph, 3)
        for (const { node, relevance } of related) {
          if (relevance < 2.0) continue
          if (searchHitPaths.has(node.path)) continue
          graphExpansions.push({ title: node.title, path: node.path, relevance })
        }
      }
      graphExpansions.sort((a, b) => b.relevance - a.relevance)
    }

    const { pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE } = computeContextBudget(
      useWikiStore.getState().llmConfig.maxContextSize,
    )
    let usedChars = 0
    const tryCollect = async (title: string, filePath: string): Promise<void> => {
      if (usedChars >= PAGE_BUDGET) return
      if (seen.has(title)) return
      try {
        const raw = await readFile(filePath)
        const truncated = raw.length > MAX_PAGE_SIZE
          ? raw.slice(0, MAX_PAGE_SIZE) + "\n\n[...truncated...]"
          : raw
        if (usedChars + truncated.length > PAGE_BUDGET) return
        usedChars += truncated.length
        seen.add(title)
        titles.push(title)
      } catch { /* 文件不存在则跳过 */ }
    }
    // P0 标题命中 → P1 内容命中 → P2 图谱扩展 → P3 Overview 兜底
    for (const r of topResults.filter((r) => r.titleMatch)) await tryCollect(r.title, r.path)
    for (const r of topResults.filter((r) => !r.titleMatch)) await tryCollect(r.title, r.path)
    for (const exp of graphExpansions) await tryCollect(exp.title, exp.path)
    if (titles.length === 0) {
      await tryCollect("Overview", `${projectPath}/wiki/overview.md`)
    }
  } catch (err) {
    console.warn("[Novel Review] collectWikiSourceTitles failed:", err)
  }
  return titles
}

export async function reviewChapter(
  projectPath: string,
  chapterContent: string,
  chapterNumber?: number,
  callbacks: NovelReviewCallbacks = {},
  signal?: AbortSignal,
): Promise<NovelReviewResult[]> {
  const result = await reviewChapterWithStatus(projectPath, chapterContent, chapterNumber, callbacks, signal)
  return result.status === "completed" ? result.issues : []
}

export type ReviewChapterStatus =
  | { status: "completed"; issues: NovelReviewResult[]; mode?: "compact" }
  | { status: "failed"; reason: string }

export interface ReviewChapterOptions {
  /** 本轮生成已装配的上下文；传入后不再重复检索和重建。 */
  contextPack?: ContextPack
  /** 终稿复核时用于生成润色前后差异。 */
  previousContent?: string
  scope?: "full" | "polish-diff"
}

/** 与兼容旧数组 API 的 reviewChapter 不同，此接口明确区分审稿完成与审稿失败。 */
export async function reviewChapterWithStatus(
  projectPath: string,
  chapterContent: string,
  chapterNumber?: number,
  callbacks: NovelReviewCallbacks = {},
  signal?: AbortSignal,
  options: ReviewChapterOptions = {},
): Promise<ReviewChapterStatus> {
  if (signal?.aborted) throw new Error("已停止生成")
  const llmConfig = resolveNovelModel(
    useWikiStore.getState().llmConfig,
    useWikiStore.getState().novelConfig,
    "review",
  )
  if (!hasUsableLlm(llmConfig)) return { status: "failed", reason: "审稿模型未配置或不可用。" }

  const novelMode = useWikiStore.getState().novelMode
  if (!novelMode) return { status: "failed", reason: "小说模式未开启，无法执行章节审稿。" }

  let contextPack: ContextPack
  if (options.contextPack) {
    contextPack = options.contextPack
  } else {
    try {
      contextPack = await buildContextPack(
        projectPath,
        `审稿第${chapterNumber || "?"}章`,
        chapterNumber,
      )
    } catch (err) {
      console.error("[Novel Review] buildContextPack failed:", err)
      return { status: "failed", reason: `审稿上下文加载失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (signal?.aborted) throw new Error("已停止生成")

  // 复用本轮生成上下文时也不再重复检索 wiki 标题，避免初审/终审重复消耗。
  const wikiSourceTitles = options.contextPack ? [] : await collectWikiSourceTitles(projectPath, chapterNumber)
  if (signal?.aborted) throw new Error("已停止生成")
  const loadedCtx = extractLoadedContext(contextPack, wikiSourceTitles)
  callbacks.onContextLoaded?.(loadedCtx)

  callbacks.onThinking?.(`正在审稿...（审稿模型：${llmConfig.model}；范围：${options.scope === "polish-diff" ? "润色差异与硬约束" : "完整审稿"}）`)

  const outputLang = getOutputLanguage()
  const langReminder = buildLanguageReminder(outputLang)

  // 两段式审稿：分析阶段（深度推理）+ JSON 阶段（关闭推理，专注输出干净 JSON）。
  // 与六维审查链路对齐，避免单次 medium 推理在素材不足时凭空编造人物与设定。
  const basePrompt = options.scope === "polish-diff"
    ? buildPolishDiffReviewPrompt(contextPack, options.previousContent ?? "", chapterContent)
    : buildReviewPrompt(contextPack, chapterContent)
  const systemPrompt = `你是一个专业的小说审稿编辑。你的任务是仅依据"章节正文"与下方给定的"上下文素材"检查连贯性问题。
【硬性约束 · 防幻觉】
1. 只允许引用"上下文素材"与"章节正文"中实际存在的人物、地点、设定、伏笔、称谓。
2. 上下文素材中不存在的人物、称谓、设定，禁止虚构、禁止猜测、禁止引用。
3. evidence 必须逐字摘自章节正文；relatedMemory 必须来自给定素材；二者均不得编造。
4. 如某维度素材不足以判断，一律给 pass（无 issue），严禁靠脑补生成问题。
${langReminder}`

  const analysisPrompt = `${basePrompt}

本轮输出要求：
- 只输出审稿阶段分析，不要输出 JSON。
- 逐条维度给出：① 本次依据的素材与正文依据（必须真实存在）② 是否存在问题 ③ 简要结论。
- 不得编造任何未出现在上下文/正文中的人物、称谓或设定；如某维度无素材，直接说明"素材不足，pass"。`

  // ===== 第 1 段：分析阶段（高推理）=====
  // 输出预算（2026-11-19）：此前未传 max_tokens，MiniMax 原生协议默认 4096——
  // 高推理思考先把额度耗尽（实测 11719 字符思考 + finish_reason=length），正文 0 字。
  // 与生成阶段同策略：显式额度；正文与思考都算活动、重置停滞计时（5 分钟无新输出才停），
  // 另有 30 分钟总时长兜底；思考-only 保持 high 档位、增加结果余量后重试一次，不强制关思考。
  const analysisStallMs = 300000
  const analysisTotalMs = 30 * 60 * 1000
  let analysisBudget = resolveGenerationBudget(llmConfig, 16384).initial
  const timeoutController = new AbortController()
  let analysisTimedOut: "stall" | "total" | null = null
  const expireAnalysis = (kind: "stall" | "total") => {
    if (signal?.aborted || timeoutController.signal.aborted) return
    analysisTimedOut = kind
    timeoutController.abort()
  }
  let stallTimeoutId = setTimeout(() => expireAnalysis("stall"), analysisStallMs)
  const totalTimeoutId = setTimeout(() => expireAnalysis("total"), analysisTotalMs)
  const noteAnalysisActivity = () => {
    if (timeoutController.signal.aborted) return
    clearTimeout(stallTimeoutId)
    stallTimeoutId = setTimeout(() => expireAnalysis("stall"), analysisStallMs)
  }

  const combinedSignal = signal
    ? combineSignals(signal, timeoutController.signal)
    : timeoutController.signal

  let analysisResult = ""
  const runAnalysisRequest = async (): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      analysisResult = ""
      const requestStartedAt = Date.now()
      let firstTokenMs: number | undefined
      const noteFirstToken = () => {
        if (firstTokenMs === undefined) firstTokenMs = Date.now() - requestStartedAt
      }
      let analysisStreamError: Error | null = null
      let reasoningChars = 0
      let finishReason: string | undefined
      let lastThinkingNoteAt = 0
      const analysisCallbacks: StreamCallbacks = {
        onToken: (token: string) => {
          noteFirstToken()
          noteAnalysisActivity()
          analysisResult += token
          callbacks.onThinking?.(formatAnalysisThinking(token))
        },
        onReasoningToken: (token: string) => {
          noteFirstToken()
          noteAnalysisActivity()
          reasoningChars += token.length
          const now = Date.now()
          if (token.trim() && now - lastThinkingNoteAt >= 30000) {
            lastThinkingNoteAt = now
            callbacks.onThinking?.(`（审稿分析：模型仍在思考，已接收 ${reasoningChars} 字符思考；思考不算停滞，只有连续无新输出才会计时。）`)
          }
        },
        onDone: (info) => { finishReason = info?.finishReason },
        onError: (error: Error) => {
          analysisStreamError = error
          console.error("[Novel Review] Analysis stream error:", error)
        },
      }

      try {
        await streamChat(
          llmConfig,
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: analysisPrompt },
          ],
          analysisCallbacks,
          combinedSignal,
          { reasoning: { mode: "high" }, max_tokens: analysisBudget },
        )
      } finally {
        console.debug(
          "[Novel Review] analysis elapsed_ms=%d provider=%s model=%s prompt_chars=%d first_token_ms=%s reasoning_chars=%d content_chars=%d finish_reason=%s attempt=%d",
          Date.now() - requestStartedAt,
          llmConfig.provider,
          llmConfig.model,
          analysisPrompt.length,
          firstTokenMs ?? "none",
          reasoningChars,
          analysisResult.length,
          finishReason ?? "none",
          attempt,
        )
      }
      if (analysisStreamError && isReviewConnectionLost(analysisStreamError) && attempt < REVIEW_CONNECTION_ATTEMPTS && !signal?.aborted && !timeoutController.signal.aborted) {
        const delay = REVIEW_RETRY_DELAYS[attempt - 1] ?? 4000
        callbacks.onThinking?.(`（审稿分析：连接中断，${delay / 1000} 秒后自动重试（第 ${attempt + 1}/${REVIEW_CONNECTION_ATTEMPTS} 次）…）`)
        if (!(await waitForReviewRetry(delay, combinedSignal))) break
        continue
      }
      if (analysisStreamError) throw analysisStreamError
      return
    }
  }

  let analysisFailure: unknown = null
  try {
    await runAnalysisRequest()
  } catch (err) {
    const reasoningError = isReasoningOnlyResponseError(err) ? err : null
    if (signal?.aborted) {
      clearTimeout(stallTimeoutId)
      clearTimeout(totalTimeoutId)
      throw new Error("已停止生成")
    }
    if (reasoningError && !timeoutController.signal.aborted) {
      const nextBudget = nextReasoningOutputBudget(llmConfig, analysisBudget, reasoningError.outputBudget)
      callbacks.onThinking?.(`（审稿分析：模型只返回思考、没有正文；保持 high 思考档位，输出额度 ${analysisBudget} → ${nextBudget} token 后重试一次…）`)
      analysisBudget = nextBudget
      try {
        await runAnalysisRequest()
      } catch (retryErr) {
        analysisFailure = retryErr
      }
    } else {
      analysisFailure = err
    }
  }
  if (!analysisFailure) {
    if (signal?.aborted) {
      clearTimeout(stallTimeoutId)
      clearTimeout(totalTimeoutId)
      throw new Error("已停止生成")
    }
    if (timeoutController.signal.aborted) {
      analysisFailure = new Error(
        analysisTimedOut === "total"
          ? "审稿分析阶段达到 30 分钟总时长兜底。"
          : "审稿分析阶段连续无新输出超过 5 分钟（含思考），已判定停滞。",
      )
    }
  }
  clearTimeout(stallTimeoutId)
  clearTimeout(totalTimeoutId)
  const compactFallbackReason = analysisFailure
    ? `完整审稿分析未完成（${analysisFailure instanceof Error ? analysisFailure.message : String(analysisFailure)}）`
    : ""
  if (analysisFailure) {
    console.warn("[Novel Review] Full analysis failed; trying compact hard-constraint review:", analysisFailure)
    callbacks.onThinking?.(`（${compactFallbackReason}；改用精简硬约束审稿，不再原样重复高推理请求。）`)
  }

  if (signal?.aborted) throw new Error("已停止生成")

  // ===== 第 2 段：JSON 阶段；完整分析失败时改为一次精简硬约束 JSON 审稿 =====
  const jsonPrompt = compactFallbackReason
    ? buildCompactReviewPrompt(contextPack, chapterContent)
    : `${basePrompt}

=== 阶段分析结果（仅供参考，不是你本轮要交付的产出） ===
${analysisResult}
=== 阶段分析结束 ===

本轮最终输出要求：
- 直接输出一个 JSON 数组，不要输出 json 代码块（不要用三个反引号包裹）、不要输出分析、不要输出前言后记。
- 数组每个元素是一个问题对象；若无问题输出空数组 []。
- JSON 必须以 [ 开头并以 ] 结尾，中间只能是合法 JSON。
- 必须严格忠于上方阶段分析与给定素材：凡未在"上下文素材"或"章节正文"中真实出现的人物、称谓、设定，一律不得写入 issue。
- 如某维度素材不足，不要生成对应 issue。

${i18n.t("novel.reviewPrompt.outputFormat")}
[
  {
    "severity": "error|warning|info",
    "type": "character_consistency|timeline|foreshadowing|setting|plot|style",
    "message": "问题描述",
    "evidence": "正文片段",
    "relatedMemory": "相关记忆引用",
    "suggestion": "修改建议"
  }
]

${i18n.t("novel.reviewPrompt.emptyArrayFallback")}`

  // ===== 第 2 段：JSON 阶段（关闭推理，专注输出干净 JSON 数组）=====
  // 2026-11-19：180 秒硬切改为「活动检测」——始终思考的模型（如 NIM M3.1）不执行
  // reasoning off，思考+JSON 输出超 180 秒即被砍（实测终稿一致性复核因此失败，而正文
  // 完好）。正文与思考都算活动并重置 180 秒停滞计时；另有 10 分钟总时长兜底。
  // 思考-only 时保持原请求设置、增加结果余量后重试一次（8192 → 16384），不强制改思考档。
  const jsonStallMs = 180_000
  const jsonTotalMs = 10 * 60_000
  let jsonBudget = 8192
  const jsonTimeoutController = new AbortController()
  let jsonTimedOut: "stall" | "total" | null = null
  const expireJson = (kind: "stall" | "total") => {
    if (signal?.aborted || jsonTimeoutController.signal.aborted) return
    jsonTimedOut = kind
    jsonTimeoutController.abort()
  }
  let jsonStallId = setTimeout(() => expireJson("stall"), jsonStallMs)
  const jsonTotalId = setTimeout(() => expireJson("total"), jsonTotalMs)
  const noteJsonActivity = () => {
    if (jsonTimeoutController.signal.aborted) return
    clearTimeout(jsonStallId)
    jsonStallId = setTimeout(() => expireJson("stall"), jsonStallMs)
  }
  const jsonCombinedSignal = signal
    ? combineSignals(signal, jsonTimeoutController.signal)
    : jsonTimeoutController.signal

  const runJsonRequest = async (): Promise<string> => {
    for (let attempt = 1; ; attempt += 1) {
      let contentResult = ""
      const requestStartedAt = Date.now()
      let firstTokenMs: number | undefined
      const noteFirstToken = () => {
        if (firstTokenMs === undefined) firstTokenMs = Date.now() - requestStartedAt
      }
      let jsonStreamError: Error | null = null
      let reasoningChars = 0
      let finishReason: string | undefined
      let lastThinkingNoteAt = 0
      const jsonCallbacks: StreamCallbacks = {
        onToken: (token: string) => {
          noteFirstToken()
          noteJsonActivity()
          contentResult += token
        },
        onReasoningToken: (token: string) => {
          noteFirstToken()
          noteJsonActivity()
          reasoningChars += token.length
          const now = Date.now()
          if (token.trim() && now - lastThinkingNoteAt >= 30000) {
            lastThinkingNoteAt = now
            callbacks.onThinking?.(`（审稿结果生成：模型仍在思考，已接收 ${reasoningChars} 字符思考；思考不算停滞，只有连续无新输出才会计时。）`)
          }
        },
        onDone: (info) => { finishReason = info?.finishReason },
        onError: (error: Error) => {
          jsonStreamError = error
          console.error("[Novel Review] JSON stream error:", error)
        },
      }

      try {
        await streamChat(
          llmConfig,
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: jsonPrompt },
          ],
          jsonCallbacks,
          jsonCombinedSignal,
          // 完整分析失败后的精简审稿使用 auto，不强制关闭模型思考。
          { reasoning: { mode: compactFallbackReason ? "auto" : "off" }, max_tokens: jsonBudget },
        )
      } finally {
        console.debug(
          "[Novel Review] json elapsed_ms=%d provider=%s model=%s prompt_chars=%d first_token_ms=%s reasoning_chars=%d content_chars=%d compact=%s finish_reason=%s attempt=%d",
          Date.now() - requestStartedAt,
          llmConfig.provider,
          llmConfig.model,
          jsonPrompt.length,
          firstTokenMs ?? "none",
          reasoningChars,
          contentResult.length,
          compactFallbackReason ? "true" : "false",
          finishReason ?? "none",
          attempt,
        )
      }
      if (jsonStreamError && isReviewConnectionLost(jsonStreamError) && attempt < REVIEW_CONNECTION_ATTEMPTS && !signal?.aborted && !jsonTimeoutController.signal.aborted) {
        const delay = REVIEW_RETRY_DELAYS[attempt - 1] ?? 4000
        callbacks.onThinking?.(`（审稿结果生成：连接中断，${delay / 1000} 秒后自动重试（第 ${attempt + 1}/${REVIEW_CONNECTION_ATTEMPTS} 次）…）`)
        if (!(await waitForReviewRetry(delay, jsonCombinedSignal))) break
        continue
      }
      if (jsonStreamError) throw jsonStreamError
      return contentResult
    }
    return ""
  }

  let jsonContent = ""
  let jsonFailure: unknown = null
  try {
    jsonContent = await runJsonRequest()
  } catch (err) {
    const reasoningError = isReasoningOnlyResponseError(err) ? err : null
    if (signal?.aborted) {
      clearTimeout(jsonStallId)
      clearTimeout(jsonTotalId)
      throw new Error("已停止生成")
    }
    if (reasoningError && !jsonTimeoutController.signal.aborted && !compactFallbackReason) {
      const nextBudget = nextReasoningOutputBudget(llmConfig, jsonBudget, reasoningError.outputBudget)
      callbacks.onThinking?.(`（审稿结果生成：模型只返回思考、没有 JSON；保持原请求设置，输出额度 ${jsonBudget} → ${nextBudget} token 后重试一次…）`)
      jsonBudget = nextBudget
      try {
        jsonContent = await runJsonRequest()
      } catch (retryErr) {
        jsonFailure = retryErr
      }
    } else {
      jsonFailure = err
    }
  }
  if (!jsonFailure) {
    if (signal?.aborted) {
      clearTimeout(jsonStallId)
      clearTimeout(jsonTotalId)
      throw new Error("已停止生成")
    }
    if (jsonTimeoutController.signal.aborted) {
      jsonFailure = new Error(
        jsonTimedOut === "total"
          ? "审稿结果生成阶段达到 10 分钟总时长兜底。"
          : "审稿结果生成阶段连续无新输出超过 3 分钟（含思考），已判定停滞。",
      )
    }
  }
  clearTimeout(jsonStallId)
  clearTimeout(jsonTotalId)
  if (jsonFailure) {
    console.error("[Novel Review] JSON stage failed:", jsonFailure)
    return { status: "failed", reason: `${compactFallbackReason ? `${compactFallbackReason}；精简硬约束审稿失败` : "审稿结果生成阶段失败"}：${jsonFailure instanceof Error ? jsonFailure.message : String(jsonFailure)}` }
  }

  if (signal?.aborted) throw new Error("已停止生成")
  const contentResult = jsonContent

  const jsonMatch = contentResult.match(/\[[\s\S]*\]/)
  if (!jsonMatch) {
    console.warn("[Novel Review] No JSON array found in result:", contentResult.slice(0, 500))
    return { status: "failed", reason: `${compactFallbackReason ? `${compactFallbackReason}；` : ""}审稿模型未返回有效 JSON 结果。` }
  }

  try {
    const parsed = JSON.parse(jsonMatch[0])
    if (!Array.isArray(parsed)) {
      console.warn("[Novel Review] Parsed result is not an array:", parsed)
      return { status: "failed", reason: `${compactFallbackReason ? `${compactFallbackReason}；` : ""}审稿模型返回的 JSON 格式不正确。` }
    }
    const issues = parsed.map((item: Record<string, unknown>) => ({
      severity: validateSeverity(item.severity),
      type: String(item.type || "unknown"),
      message: String(item.message || ""),
      evidence: String(item.evidence || ""),
      relatedMemory: String(item.relatedMemory || ""),
      suggestion: String(item.suggestion || ""),
    }))
    return compactFallbackReason
      ? { status: "completed", issues, mode: "compact" }
      : { status: "completed", issues }
  } catch (err) {
    console.error("[Novel Review] JSON parse failed:", err)
    return { status: "failed", reason: `${compactFallbackReason ? `${compactFallbackReason}；` : ""}审稿结果解析失败：${err instanceof Error ? err.message : String(err)}` }
  }
}

/**
 * 把分析阶段流式 token 包装成 UI 可读的"正在分析..."思考文本。
 * 每次 token 到达都追加展示，让用户感知审稿进度，避免长时间空白。
 */
function formatAnalysisThinking(token: string): string {
  return `📖 正在分析章节...\n${token}`
}

function combineSignals(signalA: AbortSignal, signalB: AbortSignal): AbortSignal {
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const signal of [signalA, signalB]) {
    // 信号在组合前就已经中止时（例如用户在审稿开始前点了停止），
    // addEventListener 不会再触发，必须立即同步中止组合信号。
    if (signal.aborted) {
      controller.abort()
      return controller.signal
    }
    signal.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}

function validateSeverity(value: unknown): "error" | "warning" | "info" {
  if (value === "error" || value === "warning" || value === "info") return value
  return "warning"
}
