import type { ChatMessage, RequestOverrides, StreamCallbacks } from "@/lib/llm-client"
import { streamChat } from "@/lib/llm-client"
import type { LlmConfig } from "@/stores/wiki-store"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { applyChapterEditPatches, parseChapterEditPatches } from "./chapter-edit-patch"
import { buildHumanWritingDirective } from "@/lib/writing/human-writing"

export interface DeepChapterEditChapter {
  chapterNumber: number
  content: string
  /**
   * 可选：章节标题（从章节细纲读取）。
   * 整章重写时，模型应在重写稿正文开头写上此标题，让读者一眼看到本章主题。
   * 局部 SEARCH/REPLACE 模式不使用此字段。
   */
  title?: string
}

/**
 * 邻章上下文（仅作为参考注入，不会被作为目标章节写回）。
 * 由调用方（chat-panel）在调用 runDeepChapterEdit 之前读取并传入。
 */
export interface DeepChapterEditAdjacentChapter {
  chapterNumber: number
  content: string
}

export interface DeepChapterEditInput {
  userRequest: string
  chapters: DeepChapterEditChapter[]
  llmConfig: LlmConfig
  /** 可选：邻章（上一章/下一章）原文，注入到分析阶段与补丁阶段的 prompt，让 AI 有连续性上下文 */
  adjacentChapters?: DeepChapterEditAdjacentChapter[]
  /** 可选：本次调用实际读取的资料页面清单，供 UI 显示"📎 参考资料" */
  usedDocuments?: { title: string; path: string }[]
  /**
   * 可选：资料页正文，已按预算拼成 Markdown 段落，每页形如：
   *   ## 页面标题
   *   <正文（按 maxPageSize 截断）>
   * 模型在分析/补丁两阶段都能读到，让检索结果真正进入上下文。
   * 与 usedDocuments 关系：usedDocuments 给 UI 列表展示，referenceContext 给模型读。
   */
  referenceContext?: string
  customWritingSkill?: string
}

export interface DeepChapterEditResult {
  analysis: string
  chapters: DeepChapterEditChapter[]
  /** 透传调用方传入的 usedDocuments（如无则为空数组），供 UI 显示"📎 参考资料" */
  usedDocuments: { title: string; path: string }[]
  /**
   * 是否为整章重写模式。
   * - false: chapters 中的 content 是 patch 应用后的结果，可直接写回。
   * - true:  patch 阶段未产出有效 SEARCH/REPLACE 块，chapters 中的 content
   *          是模型在 patch 阶段输出的"完整章节重写稿"，调用方必须让用户
   *          手动确认后才能覆盖原章节文件。
   */
  rewriteMode: boolean
}

export type DeepChapterEditStage = "analysis" | "patch"

export type DeepChapterEditEvent =
  | "start"
  | "end"
  | "timeout"
  | "retry"
  | "error"

/** 阶段状态回调，UI 据此实时显示进度和具体故障原因。 */
export interface DeepChapterEditStageStatus {
  stage: DeepChapterEditStage
  event: DeepChapterEditEvent
  detail?: string
  /** 已收到的正文 token 字符数（仅 streamChat 路径有值） */
  contentChars?: number
  /** 已收到的推理 token 字符数（仅 streamChat 路径有值） */
  reasoningChars?: number
}

export interface DeepChapterEditDeps {
  collectText: (
    config: LlmConfig,
    messages: ChatMessage[],
    signal?: AbortSignal,
    requestOverrides?: RequestOverrides,
  ) => Promise<string>
  /** 直接使用底层 streamChat（可透出 reasoning/content token），优先于 collectText */
  streamChat?: typeof streamChat
  /** 阶段状态回调 */
  onStage?: (status: DeepChapterEditStageStatus) => void
  /** 推理 token 实时回调（仅 streamChat 路径触发） */
  onReasoningToken?: (token: string) => void
  /** 正文 token 实时回调（仅 streamChat 路径触发） */
  onToken?: (token: string) => void
}

const DEEP_EDIT_ANALYSIS_TIMEOUT_MS = 6 * 60 * 1000
const DEEP_EDIT_PATCH_TIMEOUT_MS = 5 * 60 * 1000
const REASONING_ONLY_ERROR = /reasoning(?:\s*\/\s*chain-of-thought)?[\s\S]*no actual response content/i
const NETWORK_ERROR = /connection lost|网络|fetch|Network|timeout.*HTTP|HTTP \d{3}/i
const USER_ABORT_MESSAGE = "深度编辑已取消。"

const defaultDeps: Pick<DeepChapterEditDeps, "collectText"> = {
  collectText: collectModelText,
}

export async function runDeepChapterEdit(
  input: DeepChapterEditInput,
  signal?: AbortSignal,
  deps: Partial<DeepChapterEditDeps> = {},
): Promise<DeepChapterEditResult> {
  const effectiveDeps = { ...defaultDeps, ...deps }
  assertNotAborted(signal)

  const chapterContext = input.chapters
    .map((chapter) => `【第${chapter.chapterNumber}章原文】\n${chapter.content}`)
    .join("\n\n")

  // 邻章参考上下文（方案 B：调用方传入，deep-chapter-edit 不自己读盘，保持纯函数契约）
  const adjacentContext = (input.adjacentChapters ?? []).length > 0
    ? "\n\n" + input.adjacentChapters!
        .map((adj) => `【第${adj.chapterNumber}章·邻章参考】\n${adj.content}`)
        .join("\n\n")
    : ""

  const chapterTitlesHint = input.chapters.some((chapter) => chapter.title?.trim())
    ? [
        "整章重写时，必须在【整章重写】标记后的第一行输出 Markdown 章节标题，格式为 `# 章节标题`。",
        ...input.chapters.map((chapter) => `第${chapter.chapterNumber}章标题：${chapter.title?.trim() || `第${chapter.chapterNumber}章`}`),
      ].join("\n")
    : "整章重写时，必须在【整章重写】标记后的第一行输出 Markdown 章节标题，格式为 `# 第N章`。"

  const usedDocuments = input.usedDocuments ?? []
  const referenceContext = input.referenceContext?.trim()
    ? `\n\n【项目背景与参考资料】\n${input.referenceContext.trim()}`
    : ""

  const analysisMessages: ChatMessage[] = [{
    role: "user",
    content: [
      "你是小说章节深度编辑规划器。",
      "分析用户要求，明确哪些章节和哪些段落需要修改，并明确不得改动的范围。",
      "只输出简短修改计划，不输出章节正文。",
      "无论你思考了多久，最终必须输出一段简短的修改计划文字（中文），不能只有思考没有正文。",
      `用户要求：${input.userRequest}`,
      chapterContext + adjacentContext + referenceContext,
    ].join("\n\n"),
  }]

  const analysis = await collectStageTextWithRetry(
    effectiveDeps,
    input.llmConfig,
    analysisMessages,
    signal,
    { reasoning: { mode: "low" }, max_tokens: 16384 },
    DEEP_EDIT_ANALYSIS_TIMEOUT_MS,
    "analysis",
    "分析阶段",
  )
  // 分析阶段不再需要 finishReason（分析截断不会破坏补丁阶段），所以丢掉；仅解构 text
  const analysisText = analysis.text
  // （若需要，后续可在此透出 analysis 阶段的截断提示；当前只关心 patch 阶段）
  const patchMessages: ChatMessage[] = [{
    role: "user",
    content: [
      "你是小说章节局部修改执行器。",
      buildHumanWritingDirective(input.customWritingSkill),
      "只能输出 SEARCH/REPLACE 修改块，禁止输出完整章节，禁止解释。",
      "每个修改块必须使用以下格式：",
      "【第1章】",
      "<<<<<<< SEARCH",
      "原文中精确且唯一的一段文本",
      "=======",
      "修改后的文本",
      ">>>>>>> REPLACE",
      "SEARCH 文本必须逐字来自原文，且不能匹配多处。没有必要修改的内容不得输出。",
      "如果用户要求的是整章重写或大幅度优化（而非局部修改），无法用 SEARCH/REPLACE 精确定位原文，",
      "则直接输出完整的重写章节正文，不要使用 SEARCH/REPLACE 格式。",
      "输出完整正文时，请在正文开头标注【整章重写】字样，并只输出一个章节的正文。",
      chapterTitlesHint,
      `用户要求：${input.userRequest}`,
      `修改计划：${analysisText}`,
      chapterContext + adjacentContext + referenceContext,
    ].join("\n\n"),
  }]

  const patchResult = await collectStageTextWithRetry(
    effectiveDeps,
    input.llmConfig,
    patchMessages,
    signal,
    { reasoning: { mode: "off" }, max_tokens: 16384 },
    DEEP_EDIT_PATCH_TIMEOUT_MS,
    "patch",
    "补丁阶段",
    true,
  )
  const patchText = patchResult.text
  const patchFinishReason = patchResult.finishReason

  // ── 层4：provider 末段 finishReason 透出 + 截断告警 ──
  // OpenAI 兼容：finish_reason=「length」表示 max_tokens 用尽；
  // Anthropic：stop_reason=「max_tokens」同义；
  // Gemini：finishReason=「MAX_TOKENS」同义。
  // 命中之一即视为「补丁输出被截断」，UI 提示用户「上下文额度不够」。
  // 与下面 truncated 标记双保险：truncated 来自 SEARCH/REPLACE 结构异常，
  // finishReason 来自 provider 终止信号，任一出现都告警——但都不会阻断写回。
  const patchTruncatedByFinishReason =
    patchFinishReason === "length" ||
    patchFinishReason === "max_tokens" ||
    patchFinishReason === "MAX_TOKENS" ||
    patchFinishReason === "content_filter"
  if (patchTruncatedByFinishReason) {
    effectiveDeps.onStage?.({
      stage: "patch",
      event: "error",
      detail: `⚠️ 模型返回的结束信号为「${patchFinishReason}」——补丁阶段输出受到模型上下文额度限制被截断。前面已解析出的有效补丁仍会正常应用，但末尾本应输出的修改可能丢失。建议在「设置」中增大 max_tokens，或拆分本次修改为多个范围更小的请求重试。`,
    })
  }

  const { patches, truncated } = parseChapterEditPatches(patchText)

  // 截断告警：模型在 patch 阶段因 max_tokens/流式中断丢掉了最后一块的闭合标记，
  // 但前面已闭合的有效补丁照常应用——只在 UI 提示用户「部分内容因额度截断未应用」。
  if (truncated) {
    effectiveDeps.onStage?.({
      stage: "patch",
      event: "error",
      detail: `⚠️ 检测到补丁输出被截断（max_tokens 用尽或流式中断），已忽略末尾未闭合的 SEARCH/REPLACE 残块，前面 ${patches.length} 处有效修改仍将正常应用。`,
    })
  }

  // ── 降级路径：patch 为空 → 检查模型是否输出了整章重写稿 ──
  if (patches.length === 0) {
    // 尝试从 patch 阶段输出中提取整章重写内容
    // 模型可能标注了【整章重写】，也可能直接输出了完整章节正文
    const rewriteContent = extractRewrittenChapter(patchText, input.chapters)
    if (rewriteContent) {
      // 降级成功：返回整章重写稿，标记 rewriteMode=true，由调用方让用户确认后写回
      const heading = rewriteContent.split("\n").find((line) => /^#\s+/.test(line)) ?? ""
      const number = heading.match(/第\s*(\d+)\s*章/)
      const candidates = number
        ? input.chapters.filter((chapter) => chapter.chapterNumber === Number(number[1]))
        : input.chapters.length === 1 ? input.chapters : input.chapters.filter((chapter) => chapter.title?.trim() === heading.replace(/^#\s+/, "").trim())
      if (candidates.length !== 1) throw new Error("整章重写稿无法唯一对应目标章节，已停止写回，请指定单章后重试。")
      const rewrittenChapters = candidates.map((chapter) => ({
        chapterNumber: chapter.chapterNumber,
        content: ensureRewrittenChapterTitle(rewriteContent, chapter),
      }))
      return {
        analysis: analysisText,
        chapters: rewrittenChapters,
        usedDocuments,
        rewriteMode: true,
      }
    }
    // 降级也失败：明确报错
    throw new Error("深度编辑没有返回有效的局部修改或整章重写内容，已停止写回。")
  }

  const chapters = input.chapters.flatMap((chapter) => {
    if (!patches.some((patch) => patch.chapterNumber === chapter.chapterNumber)) return []
    const applied = applyChapterEditPatches(chapter.content, patches, chapter.chapterNumber)
    if (!applied.ok) throw new Error(applied.message)
    return [{ ...chapter, content: applied.content }]
  })
  if (chapters.length === 0) {
    throw new Error("深度编辑返回的修改没有命中本次待修改章节，已停止写回。")
  }

  return { analysis: analysisText, chapters, usedDocuments, rewriteMode: false }
}

function ensureRewrittenChapterTitle(content: string, chapter: DeepChapterEditChapter): string {
  const trimmed = content.trim()
  if (/^#\s+.+$/m.test(trimmed.split("\n").slice(0, 3).join("\n"))) return trimmed
  const title = chapter.title?.trim() || `第${chapter.chapterNumber}章`
  return `# ${title}\n\n${trimmed}`
}

/**
 * 从 patch 阶段的原始输出中提取整章重写内容。
 *
 * 模型在无法使用 SEARCH/REPLACE 时，会输出完整章节正文。我们通过以下方式识别：
 * 1. 包含【整章重写】标记 → 提取标记之后的正文
 * 2. 无补丁标记时，必须以明确的数字章节标题开头且达到最低长度。
 * 多章请求还必须唯一对应原章节，不能仅凭长度把解释当正文。
 *
 * 如果无法识别为整章重写，返回 null。
 */
function extractRewrittenChapter(
  patchResult: string,
  originalChapters: DeepChapterEditChapter[],
): string | null {
  const raw = patchResult.trim()
  if (!raw) return null

  const chapterNumber = raw.match(/^【整章重写】\s*#\s*第\s*(\d+)\s*章|^#\s*第\s*(\d+)\s*章/)
  const targetChapter = chapterNumber
    ? originalChapters.find((chapter) => chapter.chapterNumber === Number(chapterNumber[1] ?? chapterNumber[2]))
    : originalChapters[0]
  if (!targetChapter) return null

  // 重写稿至少达到目标原章长度的 50%，且绝对长度 >= 100 字。
  const minLen = Math.max(targetChapter.content.length * 0.5, 100)

  // 1) 显式【整章重写】标记
  const rewriteMarker = /^【整章重写】[\s:：]*/
  if (rewriteMarker.test(raw)) {
    const content = raw.replace(rewriteMarker, "").trim()
    if (content.length >= minLen) {
      return content
    }
  }

  // 2) 无标记时必须有明确章节标题，不再仅凭长度猜测正文。
  const hasSearchReplaceMarkers = /<<<<<<<|=======|>>>>>>>/.test(raw)
  if (!hasSearchReplaceMarkers && /^#\s+第\s*\d+\s*章[^\n]*\n/.test(raw) && raw.length >= minLen) {
    return raw
  }

  return null
}

async function collectModelText(
  config: LlmConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
): Promise<string> {
  let content = ""
  let error: Error | null = null
  await streamChat(config, messages, {
    onToken: (token) => { content += token },
    onDone: () => {},
    onError: (streamError) => { error = streamError },
  }, signal, {
    ...requestOverrides,
    reasoning: requestOverrides?.reasoning ?? resolveUserVisibleReasoning(config.reasoning),
  })
  if (error) throw error
  return content.trim()
}

/**
 * 分层超时 + reasoning 分级 + reasoning-only/超时自动重试 + 失败降级。
 *
 * 设计目标：
 * - 阶段级软超时优先于全局 stopgap 触发；
 * - 用户主动停止永远向上抛出（不被降级吞掉）；
 * - reasoning-only 响应 → 自动 off 重试一次；
 * - 超时一律不重试——避免无界延长用户等待时间，让准确的中文诊断立即上报；
 * - 超时时根据已收到的 token 数分类诊断，让用户知道是"连不上"还是"在思考"还是"未完成"；
 * - onStage 回调实时透出阶段进度，UI 不再黑盒。
 */
async function collectStageTextWithRetry(
  deps: DeepChapterEditDeps,
  config: LlmConfig,
  messages: ChatMessage[],
  signal: AbortSignal | undefined,
  requestOverrides: RequestOverrides,
  timeoutMs: number,
  stage: DeepChapterEditStage,
  stageName: string,
  retryOnReasoningOnly = true,
): Promise<{ text: string; finishReason?: string }> {
  assertNotAborted(signal)
  try {
    return await collectStageText(deps, config, messages, signal, requestOverrides, timeoutMs, stage, stageName)
  } catch (error) {
    if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
    // 超时不重试——避免无界延长用户等待时间，让准确的中文诊断立即上报
    if (isTimeoutError(error)) throw error
    // 非 reasoning-only 错误（网络错误等）直接抛出，已有 isNetworkError 给过中文
    if (!isReasoningOnlyError(error)) throw error
    if (!retryOnReasoningOnly) throw error

    // 只剩一种重试场景：reasoning-only 响应 + retryOnReasoningOnly=true
    deps.onStage?.({ stage, event: "retry", detail: `已自动关闭思考模式重试${stageName}…` })

    try {
      return await collectStageText(
        deps, config, messages, signal,
        { ...requestOverrides, reasoning: { mode: "off" } },
        timeoutMs, stage, `${stageName}重试`,
      )
    } catch (retryError) {
      if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
      if (isReasoningOnlyError(retryError)) {
        throw new Error(`${stageName}的模型只返回了思考过程，没有返回可执行内容；关闭思考模式重试后仍然失败，已停止写回。`)
      }
      throw retryError
    }
  }
}

async function collectStageText(
  deps: DeepChapterEditDeps,
  config: LlmConfig,
  messages: ChatMessage[],
  signal: AbortSignal | undefined,
  requestOverrides: RequestOverrides,
  timeoutMs: number,
  stage: DeepChapterEditStage,
  stageName: string,
): Promise<{ text: string; finishReason?: string }> {
  assertNotAborted(signal)
  deps.onStage?.({ stage, event: "start", detail: `${stageName}开始…` })

  // 阶段级独立超时 controller，与外部 signal 合并；timeout 触发时 abort 子调用，
  // 由 streamChat/collectText 自己抛出 abort 错误，外层 try/catch 统一分类。
  // 这样可以彻底避开 new Promise(executor) + setTimeout reject + await then-handler 注册
  // 时序引发的 Node PromiseRejectionHandledWarning / unhandledRejection 噪声。
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs)
  let timedOut = false
  const onTimeoutAbort = () => {
    if (!signal?.aborted) timedOut = true
  }
  timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })

  // 合并外部 signal 与阶段超时 signal：任一 abort 都让底层调用感知。
  const combinedSignal = signal
    ? combineAbortSignals(signal, timeoutController.signal)
    : timeoutController.signal

  let contentChars = 0
  let reasoningChars = 0

  const cleanup = () => {
    clearTimeout(timeoutId)
    timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
  }

  try {
    let content = ""

    if (deps.streamChat) {
      // ---- streamChat 路径：透出 reasoning/content token，带超时分类 ----
      let streamError: Error | null = null
      let streamFinishReason: string | undefined
      const callbacks: StreamCallbacks = {
        onToken: (token) => {
          contentChars += token.length
          content += token
          deps.onToken?.(token)
        },
        onReasoningToken: (token) => {
          reasoningChars += token.length
          deps.onReasoningToken?.(token)
        },
        onDone: (info) => {
          // 层4：透传 provider 末段 chunk 的 finishReason（length/stop/content_filter...）
          // 调用方据此识别「max_tokens 截断」并 UI 提示用户。
          streamFinishReason = info?.finishReason
        },
        onError: (error) => { streamError = error },
      }

      await deps.streamChat(
        config, messages, callbacks, combinedSignal,
        { ...requestOverrides, reasoning: requestOverrides.reasoning ?? resolveUserVisibleReasoning(config.reasoning) },
      )

      if (streamError) throw streamError
      assertNotAborted(signal)
      if (timedOut) throw buildTimeoutError(stage, stageName, timeoutMs, contentChars, reasoningChars, deps)
      deps.onStage?.({ stage, event: "end", detail: `${stageName}完成 ✅`, contentChars, reasoningChars })
      return { text: content.trim(), finishReason: streamFinishReason }
    } else {
      // ---- collectText 路径：不透出 token，但仍有阶段回调和超时分类 ----
      // 与 streamChat 路径对称：未显式指定 reasoning 时让用户配置生效。
      content = await deps.collectText(config, messages, combinedSignal, {
        ...requestOverrides,
        reasoning: requestOverrides.reasoning ?? resolveUserVisibleReasoning(config.reasoning),
      })
    }

    assertNotAborted(signal)
    if (timedOut) throw buildTimeoutError(stage, stageName, timeoutMs, contentChars, reasoningChars, deps)
    deps.onStage?.({ stage, event: "end", detail: `${stageName}完成 ✅`, contentChars, reasoningChars })
    return { text: content.trim(), finishReason: undefined }
  } catch (err) {
    // 用户主动停止：必须向上抛出，不吞掉
    if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)

    if (timedOut) {
      throw buildTimeoutError(stage, stageName, timeoutMs, contentChars, reasoningChars, deps)
    }

    if (err instanceof Error && isNetworkError(err)) {
      const detail = `无法连接到模型服务，请检查网络或模型设置。`
      deps.onStage?.({ stage, event: "error", detail })
      throw new Error(`${stageName}：无法连接到模型服务，请检查网络或模型设置。`)
    }

    throw err
  } finally {
    cleanup()
  }
}

function buildTimeoutError(
  stage: DeepChapterEditStage,
  stageName: string,
  timeoutMs: number,
  contentChars: number,
  reasoningChars: number,
  deps: DeepChapterEditDeps,
): Error {
  const minutes = Math.round(timeoutMs / 60000)
  let detail: string
  let message: string
  if (contentChars === 0 && reasoningChars === 0) {
    detail = `已连接到模型，但${minutes}分钟内未收到任何响应，可能模型过载或线路不稳定。`
    message = `${stageName}：已连接到模型，但${minutes}分钟内未收到任何响应，可能模型过载或线路不稳定。`
  } else if (contentChars === 0 && reasoningChars > 0) {
    detail = `模型已收到请求并思考（${reasoningChars}字符），但在思考阶段耗时过长，未输出有效内容。`
    message = `${stageName}：模型在思考阶段耗时过长（已思考${reasoningChars}字符），未输出有效内容，已停止写回。`
  } else {
    detail = `模型已开始输出但未在${minutes}分钟时限内完成，已停止写回。`
    message = `${stageName}：模型已开始输出但未在时限内完成，已停止写回。`
  }
  deps.onStage?.({ stage, event: "timeout", detail, contentChars, reasoningChars })
  return new Error(message)
}

function isReasoningOnlyError(error: unknown): boolean {
  return error instanceof Error && REASONING_ONLY_ERROR.test(error.message)
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /未收到任何响应|思考阶段耗时过长|未在.*分钟时限内完成|超过.*分钟/.test(error.message)
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return NETWORK_ERROR.test(error.message)
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const activeSignals = signals.filter(Boolean) as AbortSignal[]
  if (activeSignals.length === 0) return undefined
  if (activeSignals.length === 1) return activeSignals[0]
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const activeSignal of activeSignals) {
    if (activeSignal.aborted) {
      controller.abort()
      break
    }
    activeSignal.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}
