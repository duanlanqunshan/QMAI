import { streamChat, type StreamCallbacks } from "@/lib/llm-client"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { getOutputLanguage, buildLanguageReminder } from "@/lib/output-language"
import { contextPackToPrompt, buildContextPack, type ContextPack } from "./context-engine"
import { resolveNovelModel } from "./model-resolver"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { searchWiki } from "@/lib/search"
import { getFileName } from "@/lib/path-utils"
import { computeContextBudget } from "@/lib/context-budget"
import { readFile } from "@/commands/fs"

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
  | { status: "completed"; issues: NovelReviewResult[] }
  | { status: "failed"; reason: string }

/** 与兼容旧数组 API 的 reviewChapter 不同，此接口明确区分审稿完成与审稿失败。 */
export async function reviewChapterWithStatus(
  projectPath: string,
  chapterContent: string,
  chapterNumber?: number,
  callbacks: NovelReviewCallbacks = {},
  signal?: AbortSignal,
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

  if (signal?.aborted) throw new Error("已停止生成")

  // 事项 B：复用轻量检索收集命中 wiki 文件的中文标题，与 ContextPack 字段一起
  // 通过 onContextLoaded 回传给 UI 渲染【已加载的写作参考资料】emoji 中文清单。
  const wikiSourceTitles = await collectWikiSourceTitles(projectPath, chapterNumber)
  if (signal?.aborted) throw new Error("已停止生成")
  const loadedCtx = extractLoadedContext(contextPack, wikiSourceTitles)
  callbacks.onContextLoaded?.(loadedCtx)

  callbacks.onThinking?.("正在审稿...")

  const outputLang = getOutputLanguage()
  const langReminder = buildLanguageReminder(outputLang)

  // 两段式审稿：分析阶段（深度推理）+ JSON 阶段（关闭推理，专注输出干净 JSON）。
  // 与六维审查链路对齐，避免单次 medium 推理在素材不足时凭空编造人物与设定。
  const basePrompt = buildReviewPrompt(contextPack, chapterContent)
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

  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), 300000)

  const combinedSignal = signal
    ? combineSignals(signal, timeoutController.signal)
    : timeoutController.signal

  // ===== 第 1 段：分析阶段（高推理）=====
  let analysisResult = ""
  let analysisStreamError: Error | null = null
  const analysisCallbacks: StreamCallbacks = {
    onToken: (token: string) => {
      analysisResult += token
      callbacks.onThinking?.(formatAnalysisThinking(token))
    },
    onDone: () => {},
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
      { reasoning: { mode: "high" } },
    )
    if (analysisStreamError) throw analysisStreamError
    if (signal?.aborted) throw new Error("已停止生成")
    if (timeoutController.signal.aborted) throw new Error("审稿分析阶段超时。")
    clearTimeout(timeoutId)
  } catch (err) {
    clearTimeout(timeoutId)
    if (signal?.aborted) throw new Error("已停止生成")
    console.error("[Novel Review] Analysis stage failed:", err)
    return { status: "failed", reason: `审稿分析阶段失败：${err instanceof Error ? err.message : String(err)}` }
  }

  if (signal?.aborted) throw new Error("已停止生成")

  // ===== 第 2 段：JSON 阶段（关闭推理，max_tokens 提到 8192，专注输出干净 JSON 数组）=====
  const jsonPrompt = `${basePrompt}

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

  let contentResult = ""
  let jsonStreamError: Error | null = null
  const jsonCallbacks: StreamCallbacks = {
    onToken: (token: string) => {
      contentResult += token
    },
    onDone: () => {},
    onError: (error: Error) => {
      jsonStreamError = error
      console.error("[Novel Review] JSON stream error:", error)
    },
  }

  const jsonTimeoutController = new AbortController()
  const jsonTimeoutId = setTimeout(() => jsonTimeoutController.abort(), 180000)
  const jsonCombinedSignal = signal
    ? combineSignals(signal, jsonTimeoutController.signal)
    : jsonTimeoutController.signal

  try {
    await streamChat(
      llmConfig,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: jsonPrompt },
      ],
      jsonCallbacks,
      jsonCombinedSignal,
      // JSON 阶段强制关闭 reasoning，把 token 全部花在 JSON 输出上，避免被推理吃掉预算
      { reasoning: { mode: "off" }, max_tokens: 8192 },
    )
    if (jsonStreamError) throw jsonStreamError
    if (signal?.aborted) throw new Error("已停止生成")
    if (jsonTimeoutController.signal.aborted) throw new Error("审稿结果生成阶段超时。")
    clearTimeout(jsonTimeoutId)
  } catch (err) {
    clearTimeout(jsonTimeoutId)
    if (signal?.aborted) throw new Error("已停止生成")
    console.error("[Novel Review] JSON stage failed:", err)
    return { status: "failed", reason: `审稿结果生成阶段失败：${err instanceof Error ? err.message : String(err)}` }
  }

  if (signal?.aborted) throw new Error("已停止生成")

  const jsonMatch = contentResult.match(/\[[\s\S]*\]/)
  if (!jsonMatch) {
    console.warn("[Novel Review] No JSON array found in result:", contentResult.slice(0, 500))
    return { status: "failed", reason: "审稿模型未返回有效 JSON 结果。" }
  }

  try {
    const parsed = JSON.parse(jsonMatch[0])
    if (!Array.isArray(parsed)) {
      console.warn("[Novel Review] Parsed result is not an array:", parsed)
      return { status: "failed", reason: "审稿模型返回的 JSON 格式不正确。" }
    }
    return { status: "completed", issues: parsed.map((item: Record<string, unknown>) => ({
      severity: validateSeverity(item.severity),
      type: String(item.type || "unknown"),
      message: String(item.message || ""),
      evidence: String(item.evidence || ""),
      relatedMemory: String(item.relatedMemory || ""),
      suggestion: String(item.suggestion || ""),
    })) }
  } catch (err) {
    console.error("[Novel Review] JSON parse failed:", err)
    return { status: "failed", reason: `审稿结果解析失败：${err instanceof Error ? err.message : String(err)}` }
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
