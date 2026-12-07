import type { LlmConfig } from "@/stores/wiki-store"
import { streamChat, DEFAULT_LLM_REQUEST_TIMEOUT_MS, type ChatMessage, type RequestOverrides, type StreamCallbacks } from "@/lib/llm-client"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { nextReasoningOutputBudget, resolveGenerationBudget } from "@/lib/generation-budget"
import { isReasoningOnlyResponseError } from "@/lib/llm-errors"
import { useWikiStore } from "@/stores/wiki-store"
import { buildContextPack, contextPackToPrompt, contextPackToPromptWithReport, extractChapterNumberFromTask, type ContextPack } from "./context-engine"
import { resolveNovelModel } from "./model-resolver"
import { reviewChapter, reviewChapterWithStatus, type NovelReviewResult } from "./review-adapter"
import type { TaskRouteResult } from "./task-router"
import type { ChapterQualityStatus, ChapterReviewMode } from "./chapter-quality"
import {
  extractUserSpecifiedChapterTitle,
  generateChapterTitleCandidates,
  isPlaceholderChapterTitle,
  listMeaningfulChapterTitles,
  loadStoredChapterTitle,
  type ChapterTitleInfo,
} from "./chapter-title"
import { stripTitleRuleNoteFromContent } from "./chapter-content-cleanup"
import type { GoldenThreeChapterRequest } from "./golden-three-chapters"
import {
  resolveChapterLengthSpec,
  type ChapterLengthSpec,
  buildDeepChapterBriefPrompt,
  buildDeepChapterContinuationPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterExpansionPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterRevisionPrompt,
  isDraftCompleteSentinel,
  trimSeamOverlap,
} from "./deep-chapter-prompts"

export interface DeepChapterGenerationInput {
  projectPath: string
  userRequest: string
  chapterNumber?: number
  goldenThreeChapter?: GoldenThreeChapterRequest
  dismantlingReferenceDirective?: string
  llmConfig: LlmConfig
  resumeCheckpoint?: DeepChapterGenerationResumeCheckpoint
}

export interface DeepChapterGenerationCallbacks {
  onThinking?: (content: string) => void
  /**
   * 阶段产物透明化：每个阶段完成时回调一次，把完整产物（markdown 形式）
   * 推给 UI。UI 复用 deep-thinking-stream 按 `## 标题` 归入对应折叠块。
   * 中断后用户可在对话框里看到前置阶段完整产物，不再黑盒。
   */
  onStageOutput?: (stage: DeepChapterStage, title: string, content: string) => void
  onFinalContent?: (content: string) => void
  onCheckpoint?: (checkpoint: DeepChapterGenerationResumeCheckpoint) => void
  onPreviousChaptersAnalysisStatus?: (status: { injected: boolean; detail: string }) => void
  onContextReport?: (report: import("./context-engine").ContextPromptResult & { prompt: string }) => void
}

export type DeepChapterStage =
  | "context"
  | "task_brief"
  | "draft"
  | "expansion"
  | "review"
  | "revision"
  | "final_polish"

export interface DeepChapterGenerationResult {
  finalContent: string
  taskBrief: string
  draftContent: string
  reviewResults: NovelReviewResult[]
  revised: boolean
  qualityStatus: ChapterQualityStatus
}

export type DeepChapterGenerationResumeStage =
  | "after_context"
  | "after_task_brief"
  | "after_draft"
  | "after_review"
  | "after_revision"

export interface DeepChapterGenerationResumeCheckpoint {
  version: 1
  originalRequest: string
  chapterNumber?: number
  stage: DeepChapterGenerationResumeStage
  taskBrief?: string
  draftContent?: string
  reviewResults?: NovelReviewResult[]
  /** Optional in v1 for backward compatibility; absent legacy state is inferred conservatively. */
  reviewStatus?: "completed" | "failed"
  reviewFailureReason?: string
  reviewMode?: "full" | "compact"
  currentContent?: string
}

export interface DeepChapterGenerationDeps {
  buildContextPack: typeof buildContextPack
  contextPackToPrompt: typeof contextPackToPrompt
  contextPackToPromptWithReport?: typeof contextPackToPromptWithReport
  reviewChapter: typeof reviewChapter
  reviewChapterWithStatus?: typeof reviewChapterWithStatus
  /** 纯占位章的自动命名；测试/兼容调用未提供时只回退，不影响正文。 */
  generateChapterTitles?: typeof generateChapterTitleCandidates
  streamChat: (
    config: LlmConfig,
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
    requestOverrides?: RequestOverrides,
  ) => Promise<void>
}

const defaultDeps: DeepChapterGenerationDeps = {
  buildContextPack,
  contextPackToPrompt,
  contextPackToPromptWithReport,
  reviewChapter,
  reviewChapterWithStatus,
  generateChapterTitles: generateChapterTitleCandidates,
  streamChat,
}

const REPEAT_CHECK_MIN_CHARS = 600
const REPEAT_WINDOW_CHARS = 120
const REPEAT_HIT_LIMIT = 3
// 空正文硬下限：初稿+扩写两轮后仍低于该字数（如模型只返回章节标题，约 8~10 字），
// 直接终止深度链路。真实正文片段不会低于这个量级；低于它继续审稿/润色只会白耗
// 十几分钟超时，最后把“只有标题”的空章节当成功交付（用户保存后得到 0 字章节）。
const DEEP_PROSE_HARD_FLOOR_CHARS = 150
const USER_ABORT_MESSAGE = "已停止生成"
const PREVIOUS_CHAPTERS_TIMEOUT_MS = 2 * 60 * 1000
const TASK_BRIEF_TIMEOUT_MS = 3 * 60 * 1000
const DRAFT_TIMEOUT_MS = 8 * 60 * 1000
const EXPANSION_TIMEOUT_MS = 3 * 60 * 1000

// 断流自动续写（2026-11-09 多段生成引擎）：流异常中断/触发 length 上限时，
// 自动从实际断点续写（带前文末段锚 + 任务书物理状态清单 + 禁复述指令）；
// 重试耗尽才回退到「保留半成品 + 继续未完成」的旧行为。
const MAX_DRAFT_CONTINUATIONS = 2
// 片段短于此值不值得续写（续写一段几十字的碎片价值极低），直接走扩写/失败路径。
const MIN_CONTINUABLE_CHARS = 200

/** 拼接续写片段：剪掉开头复述的前文末句与重复标题；前文以句末标点收尾时换行拼接，半句中断则直接接字。 */
function joinDraftSegments(existing: string, piece: string): string {
  const cleaned = piece
    .replace(/^\s*#{1,3}\s*第[^\n]*\n+/, "")
    .trim()
  if (!cleaned) return existing
  const trimmed = trimSeamOverlap(existing, cleaned)
  if (!trimmed) return existing
  const endsSentence = /[。！？…」』”]\s*$/.test(existing)
  return `${existing.trimEnd()}${endsSentence ? "\n" : ""}${trimmed}`
}
const REVISION_TIMEOUT_MS = 4 * 60 * 1000
const FINAL_POLISH_TIMEOUT_MS = 5 * 60 * 1000

export function shouldUseDeepChapterGeneration(_route: TaskRouteResult | null, enabled: boolean): boolean {
  return enabled
}

function createResumeCheckpoint(
  input: DeepChapterGenerationInput,
  stage: DeepChapterGenerationResumeStage,
  data: Partial<DeepChapterGenerationResumeCheckpoint> = {},
): DeepChapterGenerationResumeCheckpoint {
  const originalRequest = input.resumeCheckpoint?.originalRequest?.trim() || input.userRequest.trim()
  return {
    version: 1,
    originalRequest,
    chapterNumber: input.resumeCheckpoint?.chapterNumber ?? input.chapterNumber,
    stage,
    ...data,
  }
}

function checkpointStageAtLeast(
  checkpoint: DeepChapterGenerationResumeCheckpoint | null | undefined,
  target: DeepChapterGenerationResumeStage,
): boolean {
  if (!checkpoint) return false
  const order: DeepChapterGenerationResumeStage[] = [
    "after_context",
    "after_task_brief",
    "after_draft",
    "after_review",
    "after_revision",
  ]
  return order.indexOf(checkpoint.stage) >= order.indexOf(target)
}

function hasCheckpointTaskBrief(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string } {
  return Boolean(checkpoint?.taskBrief?.trim()) && checkpointStageAtLeast(checkpoint, "after_task_brief")
}

function hasCheckpointDraft(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string } {
  return hasCheckpointTaskBrief(checkpoint) && Boolean(checkpoint.draftContent?.trim()) && checkpointStageAtLeast(checkpoint, "after_draft")
}

function hasCheckpointReview(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string, reviewResults: NovelReviewResult[] } {
  if (!hasCheckpointDraft(checkpoint) || !Array.isArray(checkpoint.reviewResults) || !checkpointStageAtLeast(checkpoint, "after_review")) {
    return false
  }
  // New checkpoints carry an explicit outcome. For older checkpoints, a non-empty list
  // proves the review returned findings; an empty list is ambiguous and must be retried.
  return checkpoint.reviewStatus === "completed" || checkpoint.reviewResults.length > 0
}

function hasCheckpointRevision(
  checkpoint?: DeepChapterGenerationResumeCheckpoint | null,
): checkpoint is DeepChapterGenerationResumeCheckpoint & { taskBrief: string, draftContent: string, reviewResults: NovelReviewResult[], currentContent: string } {
  return hasCheckpointReview(checkpoint) && Boolean(checkpoint.currentContent?.trim()) && checkpointStageAtLeast(checkpoint, "after_revision")
}

export async function runDeepChapterGeneration(
  input: DeepChapterGenerationInput,
  callbacks: DeepChapterGenerationCallbacks = {},
  deps: DeepChapterGenerationDeps = defaultDeps,
  signal?: AbortSignal,
): Promise<DeepChapterGenerationResult> {
  assertNotAborted(signal)
  const resumeCheckpoint = input.resumeCheckpoint
  if (input.chapterNumber === undefined) {
    let resolvedChapterNumber = extractChapterNumberFromTask(input.userRequest)
    if (!resolvedChapterNumber) {
      const selectedFile = useWikiStore.getState().selectedFile
      if (selectedFile) {
        const { readSelectedChapterNumberForFile } = await import("./chapter-utils")
        resolvedChapterNumber = await readSelectedChapterNumberForFile(selectedFile).catch(() => null) ?? undefined
      }
    }
    if (resolvedChapterNumber) input = { ...input, chapterNumber: resolvedChapterNumber }
  }
  const writingConfig = resolveWritingConfig(input.llmConfig)
  const lengthSpec = resolveCurrentChapterLengthSpec()
  const { loadCustomDeAiSkill } = await import("./de-ai-adapter")
  const customDeAiSkill = await loadCustomDeAiSkill(input.projectPath)

  // 联通性探测只确认是否有有效输出；思考也算可达，正文由正式阶段验证。
  await probeWritingChannel(writingConfig, deps, signal, callbacks)
  assertNotAborted(signal)

  // 输出预算降档状态：跨阶段共享。某阶段空响应降档后，后续阶段直接从降档值起步，
  // 避免每个阶段都重新撞一次通道的大预算不稳定区。
  // NIM GLM（思考无法关闭）按端点取 ≥32768（resolveGenerationBudget 为思考与结果共同
  // 预留空间）；从字数规格直接取 12000 会被思考吃干，深度写作整链路空响应。
  let currentBudget = resolveGenerationBudget(writingConfig, lengthSpec.maxOutputTokens).initial

  // 阶段0：前情分析（仅当章节号>1时）
  let previousChaptersAnalysis = ""
  const previousAnalysisReport = {
    injected: false,
    detail: resumeCheckpoint
      ? "未启动：恢复生成沿用已有上下文。"
      : input.chapterNumber === 1
        ? "第1章无需前情分析，没有前章。"
        : input.chapterNumber
          ? "未获得前情分析：未找到可读取的前章，或模型未返回有效内容。"
          : "未启动：未识别目标章号。",
  }
  if (input.chapterNumber && input.chapterNumber > 1 && !resumeCheckpoint) {
    callbacks.onThinking?.(formatStageThinking("阶段0：前情分析", "正在读取并分析前3章完整内容..."))
    const { analyzePreviousChapters } = await import("./previous-chapters-analysis")
    // 阶段0独立超时：2 分钟。前情分析不阻断后续阶段，失败降级为空字符串。
    // 用 reasoning=low 避免思考型模型长 CoT 把 2 分钟耗光。
    const prevController = new AbortController()
    const prevTimeoutId = setTimeout(() => prevController.abort(), PREVIOUS_CHAPTERS_TIMEOUT_MS)
    const prevCombined = combineAbortSignals(signal, prevController.signal)
    let prevTimedOut = false
    const onPrevAbort = () => { if (!signal?.aborted) prevTimedOut = true }
    prevController.signal.addEventListener("abort", onPrevAbort, { once: true })
    try {
      previousChaptersAnalysis = await analyzePreviousChapters(
        input.projectPath,
        input.chapterNumber,
        writingConfig,
        3,
        prevCombined,
        { mode: "low" },
      )
      if (previousChaptersAnalysis) {
        previousAnalysisReport.injected = true
        previousAnalysisReport.detail = `已生成并注入前情分析（${previousChaptersAnalysis.length} 字）。`
        callbacks.onThinking?.(formatStageThinking(
          "阶段0：前情分析",
          `已完成前情分析（${previousChaptersAnalysis.length}字）\n\n${previousChaptersAnalysis.slice(0, 500)}...`
        ))
        callbacks.onStageOutput?.("context", "阶段0：前情分析", previousChaptersAnalysis)
      }
    } catch (error) {
      if (signal?.aborted) {
        clearTimeout(prevTimeoutId)
        prevController.signal.removeEventListener("abort", onPrevAbort)
        throw error
      }
      const reason = prevTimedOut
        ? `阶段0前情分析超过${Math.round(PREVIOUS_CHAPTERS_TIMEOUT_MS / 60000)}分钟未完成，已跳过。`
        : `阶段0前情分析失败（${error instanceof Error ? error.message : String(error)}），已跳过。`
      previousAnalysisReport.detail = reason
      callbacks.onThinking?.(formatStageThinking("阶段0：前情分析", reason))
      previousChaptersAnalysis = ""
    } finally {
      clearTimeout(prevTimeoutId)
      prevController.signal.removeEventListener("abort", onPrevAbort)
    }
  }
  callbacks.onPreviousChaptersAnalysisStatus?.(previousAnalysisReport)
  assertNotAborted(signal)

  const contextResult = await safeBuildChapterContextPack(
    deps,
    input.projectPath,
    input.userRequest,
    input.chapterNumber,
  )
  const contextPack = contextResult.pack
  assertNotAborted(signal)
  const novelConfig = useWikiStore.getState().novelConfig
  const contextBudget = novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : 128000
  // 两段式生成（实验开关，默认关）：阶段3按任务书分段规划拆前后两段、每段开 low 思考；
  // 断流自动续写不受此开关影响、始终启用。
  const twoSegmentMode = novelConfig.deepTwoSegmentMode === true
  const contextPromptResult = (deps.contextPackToPromptWithReport ?? contextPackToPromptWithReport)(contextPack, contextBudget)
  const contextPrompt = [
    previousChaptersAnalysis ? `## 前情分析\n\n${previousChaptersAnalysis}` : "",
    contextPromptResult.prompt,
    input.dismantlingReferenceDirective,
    customDeAiSkill ? `## 项目自定义写作规则\n${customDeAiSkill}` : "",
  ].filter(Boolean).join("\n\n")
  callbacks.onContextReport?.({ ...contextPromptResult, prompt: contextPrompt })

  if (!resumeCheckpoint) {
  const contextWarnings = collectContextWarnings(contextPack, contextResult.failureReason)
  const contextThinking = formatContextThinking(input, contextPack, contextResult.failureReason, contextWarnings)
    // 阶段产物只经 onStageOutput 发布一次（2026-11-19 去重：此前 onThinking 与
    // onStageOutput 各推一份、标题还不一致，导致阶段1 内容在思考区出现两遍）。
    callbacks.onStageOutput?.(
      "context",
    contextWarnings.length > 0 ? "阶段1·上下文分析 ⚠️ 资料需检查" : "阶段1·上下文分析",
      contextThinking,
    )
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_context"))
  }
  assertNotAborted(signal)

  let taskBrief = hasCheckpointTaskBrief(resumeCheckpoint) ? resumeCheckpoint.taskBrief.trim() : ""
  let taskBriefDegraded = false
  if (!taskBrief) {
    const briefResult = await collectModelTextWithStageGuard(
      writingConfig,
      [{
        role: "user",
        content: buildDeepChapterBriefPrompt(
          contextPrompt,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          lengthSpec,
          { twoSegment: twoSegmentMode },
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段2：写作任务书", partial)),
      // 任务书是规划任务，开 low 思考帮模型理清结构（质量收益大）；正文等执行阶段仍 off。
      // 思考 token 计入 max_tokens（GLM 实测可耗尽预算），故显式给到与产出阶段相同的
      // 预算上限（默认 4096 会被思考挤干）；任务书另有简化兜底，即使零可见输出也不卡流程。
      { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "low" } },
      TASK_BRIEF_TIMEOUT_MS,
      "2任务书",
      budgetLadderFrom(currentBudget),
    )
    if (briefResult.usedBudget) currentBudget = briefResult.usedBudget
    taskBrief = briefResult.content
    if (briefResult.degradeReason && !taskBrief.trim()) {
      // 兜底任务书：用 userRequest + goldenThreeChapter + 大纲拼最简任务书，继续到阶段3
      taskBrief = buildFallbackTaskBrief(input, contextPack, lengthSpec)
      taskBriefDegraded = true
      callbacks.onThinking?.(formatStageThinking(
        "阶段2：写作任务书",
        `${briefResult.degradeReason}\n\n已使用简化兜底任务书继续生成：\n\n${taskBrief}`,
      ))
    } else if (briefResult.degradeReason) {
      // partial 可用：保留 partial 任务书继续
      taskBriefDegraded = true
      callbacks.onThinking?.(formatStageThinking(
        "阶段2：写作任务书",
        `${briefResult.degradeReason}\n\n已保留部分任务书继续生成。`,
      ))
    }
    assertNotAborted(signal)
    // 去重（2026-11-19）：完成产物只经 onStageOutput 推送一次，标题与流式块
    // （"阶段2：写作任务书"）一致 → 渲染器按标题替换，不再出现 2~3 份任务书。
    callbacks.onStageOutput?.("task_brief", "阶段2：写作任务书", taskBrief)
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  } else if (!resumeCheckpoint || checkpointStageAtLeast(resumeCheckpoint, "after_task_brief")) {
    callbacks.onStageOutput?.("task_brief", "阶段2：写作任务书（恢复）", taskBrief)
  }

  let draftContent = hasCheckpointDraft(resumeCheckpoint) ? resumeCheckpoint.draftContent.trim() : ""
  let pendingLengthIssue: NovelReviewResult | null = null
  if (!draftContent) {
    const draftResult = await collectModelTextWithStageGuard(
      writingConfig,
      [{
        role: "user",
        content: buildDeepChapterDraftPrompt(
          contextPrompt,
          taskBrief,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          lengthSpec,
          { twoSegment: twoSegmentMode },
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", partial)),
      // 单段模式（默认）关闭思考：thinking token 与正文共享 max_tokens，思考一长正文
      // 就被截断成 0 字（GLM flash 实测整章如此）。两段式模式每段只有约半章正文，
      // low 思考装得下（思考 ~1-2k + 正文 ~3-4k token，稳定区 ≤8192~12000）。
      { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: twoSegmentMode ? "low" : "off" } },
      DRAFT_TIMEOUT_MS,
      "3正文初稿",
      budgetLadderFrom(currentBudget),
    )
    if (draftResult.usedBudget) currentBudget = draftResult.usedBudget
    // 流"正常结束"但零可见输出（思考耗尽输出预算/模型仅返回思考内容）：立即终止，
    // 不做标题兜底、不进扩写——同样配置下扩写也会空，再等几分钟毫无意义。
    if (draftResult.degradeReason && !draftResult.content.trim()) {
      assertNotAborted(signal)
      throw new Error(
        `阶段3初稿${draftResult.degradeReason.replace(/^阶段3正文初稿/, "")}`
        + (taskBriefDegraded
          ? "（任务书阶段此前也已降级——写作通道当前不稳定，建议检查「设置→小说→写作模型」的服务状态，或稍后重试）"
          : ""),
      )
    }
    draftContent = ensureChapterHeading(draftResult.content, taskBrief, input.chapterNumber)

    // 断流自动续写引擎（2026-11-09 多段生成引擎）：
    // 检测到流异常中断（降级：网络错误/超时等）时，不再就地放弃等用户点「继续未完成」，
    // 自动从实际断点续写（前文末段锚 + 任务书物理状态清单 + 禁复述指令），最多 2 次；
    // 全部失败才回退到「保留半成品」的旧行为。
    // 注：finishReason=length（额度截断）由 collectModelTextWithStageGuard 内置续写处理，不在此重复。
    let draftBroken = Boolean(draftResult.degradeReason)

    // 两段式模式：段1 收笔后主动发起段2（计划内续写，开 low 思考写完剩余场景与结尾钩子）。
    // 段2 与断流续写共用同一接缝协议——若段1意外写完整章，段2 返回 COMPLETE 哨兵跳过。
    if (twoSegmentMode) {
      assertNotAborted(signal)
      const seg2Result = await collectModelTextWithStageGuard(
        writingConfig,
        [{
          role: "user",
          content: buildDeepChapterContinuationPrompt(
            contextPrompt,
            taskBrief,
            draftContent,
            input.userRequest,
            input.chapterNumber,
            input.goldenThreeChapter,
            lengthSpec,
            { plannedSecond: true },
          ),
        }],
        deps,
        signal,
        (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：后半段正文", partial)),
        { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "low" } },
        DRAFT_TIMEOUT_MS,
        "3后半段正文",
        budgetLadderFrom(currentBudget),
      )
      if (seg2Result.usedBudget) currentBudget = seg2Result.usedBudget
      const seg2Text = stripThinkTagsFinal(seg2Result.content).trim()
      if (seg2Text && !isDraftCompleteSentinel(seg2Text)) {
        draftContent = joinDraftSegments(draftContent, seg2Text)
      }
      draftBroken = draftBroken || Boolean(seg2Result.degradeReason)
    }

    let continuationAttempts = 0
    let sentinelExited = false
    // 触发面（2026-11-10 扩大）：流异常中断【或】正文未达软下限都续写——后者覆盖
    // 「模型提前收笔/思考挤占正文/通道干净地提前结束」等一切短章形态（GLM 通道实测
    // 2179 字提前收章即此因）；COMPLETE 哨兵保证对已完整章节的续写无害。
    while (
      (draftBroken || countChapterChars(draftContent) < lengthSpec.minChars)
      && continuationAttempts < MAX_DRAFT_CONTINUATIONS
      && countChapterChars(draftContent) >= MIN_CONTINUABLE_CHARS
    ) {
      continuationAttempts += 1
      assertNotAborted(signal)
      callbacks.onThinking?.(formatStageThinking(
        "阶段3：断点续写",
        `检测到${draftBroken ? "生成异常中断" : "正文未达目标字数"}（当前约 ${countChapterChars(draftContent)} 字），正在从断点自动续写（第 ${continuationAttempts}/${MAX_DRAFT_CONTINUATIONS} 次）…`,
      ))
      const contResult = await collectModelTextWithStageGuard(
        writingConfig,
        [{
          role: "user",
          content: buildDeepChapterContinuationPrompt(
            contextPrompt,
            taskBrief,
            draftContent,
            input.userRequest,
            input.chapterNumber,
            input.goldenThreeChapter,
            lengthSpec,
          ),
        }],
        deps,
        signal,
        (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：断点续写", partial)),
        // 续写发生在通道脆弱时刻，求快求稳：思考关闭
        { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "off" } },
        DRAFT_TIMEOUT_MS,
        "3断点续写",
        budgetLadderFrom(currentBudget),
      )
      if (contResult.usedBudget) currentBudget = contResult.usedBudget
      const contText = stripThinkTagsFinal(contResult.content).trim()
      if (contText && isDraftCompleteSentinel(contText)) {
        // 前文实际已写完整章：无需拼接，中断发生在收尾之后
        sentinelExited = true
        draftBroken = false
        break
      }
      if (contText) {
        const beforeChars = countChapterChars(draftContent)
        draftContent = joinDraftSegments(draftContent, contText)
        if (countChapterChars(draftContent) - beforeChars < 30) {
          // 续写没有有效产出（空转/复述被接缝去重剪光），停止空转烧通道
          break
        }
      }
      draftBroken = Boolean(contResult.degradeReason)
    }

    if (draftBroken) {
      // 回退旧行为：保留半成品，用户可「继续未完成」（恢复快照）或「重新生成」
      callbacks.onThinking?.(formatStageThinking(
        "阶段3：正文初稿",
        `正文生成异常中断，自动续写 ${continuationAttempts} 次后仍未补全`
          + `${countChapterChars(draftContent) < MIN_CONTINUABLE_CHARS ? "（片段过短，未执行续写）" : ""}，`
          + `已保留部分初稿（约 ${countChapterChars(draftContent)} 字），可继续扩写或在对话框查看。`,
      ))
    } else if (sentinelExited) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段3：正文初稿",
        `模型确认前文已完整收章（约 ${countChapterChars(draftContent)} 字，未达目标字数但按模型判断已收束），跳过续写拼接。`,
      ))
    } else if (continuationAttempts > 0) {
      callbacks.onThinking?.(formatStageThinking(
        "阶段3：正文初稿",
        `初稿未完整（异常中断或字数不足），已自动断点续写 ${continuationAttempts} 次补全，当前约 ${countChapterChars(draftContent)} 字。`,
      ))
    }
    // 注：超长正文不做阶段3自动整理——历史决策（见 deep-chapter-generation.spec
    // 「sends long drafts directly to review without a stage 4 length rewrite」等回归锁）：
    // 长稿直接进审稿，由审稿维度与人工判断处理；字数控制靠提示词预算前置约束。
    assertNotAborted(signal)
    if (countChapterChars(draftContent) < lengthSpec.minChars) {
      const expandResult = await collectModelTextWithStageGuard(
        writingConfig,
        [{
          role: "user",
          content: buildDeepChapterExpansionPrompt(
            contextPrompt,
            taskBrief,
            draftContent,
            input.userRequest,
            input.chapterNumber,
            input.goldenThreeChapter,
            lengthSpec,
          ),
        }],
        deps,
        signal,
        (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文扩写补足", partial)),
        { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "off" } },
        EXPANSION_TIMEOUT_MS,
        "3正文扩写",
        budgetLadderFrom(currentBudget),
      )
      if (expandResult.usedBudget) currentBudget = expandResult.usedBudget
      if (expandResult.degradeReason) {
        // 扩写超时/失败：不再静默接受短稿，强制执行一次质量门并把字数不足注入阻断项
        const cleaned = stripThinkTagsFinal(expandResult.content)
        if (countChapterChars(cleaned) > countChapterChars(draftContent)) {
          draftContent = preserveChapterHeading(draftContent, cleaned, taskBrief, input.chapterNumber)
        }
        callbacks.onThinking?.(formatStageThinking(
          "阶段3：正文扩写补足",
          `${expandResult.degradeReason}\n\n初稿仍不足 ${lengthSpec.minChars} 字（当前 ${countChapterChars(draftContent)} 字），已记录为阻断项，等待阶段4审稿与返修强制处理。`,
        ))
        pendingLengthIssue = {
          severity: "error",
          type: "plot",
          message: `正文字数严重短缺（${countChapterChars(draftContent)} 字 / 目标约 ${lengthSpec.targetChars} 字，软下限 ${lengthSpec.minChars} 字），必须返修补足。`,
          evidence: draftContent.slice(0, 80),
          relatedMemory: "",
          suggestion: `请将章节扩写至接近 ${lengthSpec.targetChars} 字（不低于 ${lengthSpec.minChars} 字），补足场景铺陈、行动推进、对话交锋和结尾钩子。`,
        }
      } else {
        draftContent = preserveChapterHeading(draftContent, stripThinkTagsFinal(expandResult.content), taskBrief, input.chapterNumber)
      }
      assertNotAborted(signal)
      // “扩写请求成功返回但内容依然过短”（例如模型只回了个章节标题）此前会静默放行：
      // 不登记阻断项 → 审稿一旦超时，阶段5直接跳过 → 空章节被当成功交付。
      // 这里补上与超时分支同等的登记，让阶段5返修强制补足。
      if (!pendingLengthIssue && countChapterChars(draftContent) < lengthSpec.minChars) {
        pendingLengthIssue = {
          severity: "error",
          type: "plot",
          message: `正文字数严重短缺（${countChapterChars(draftContent)} 字 / 目标约 ${lengthSpec.targetChars} 字，软下限 ${lengthSpec.minChars} 字），必须返修补足。`,
          evidence: draftContent.slice(0, 80),
          relatedMemory: "",
          suggestion: `请将章节扩写至接近 ${lengthSpec.targetChars} 字（不低于 ${lengthSpec.minChars} 字），补足场景铺陈、行动推进、对话交锋和结尾钩子。`,
        }
        callbacks.onThinking?.(formatStageThinking(
          "阶段3：正文扩写补足",
          `扩写后仍不足 ${lengthSpec.minChars} 字（当前 ${countChapterChars(draftContent)} 字），已记录为阻断项，等待阶段5返修强制处理。`,
        ))
      }
      callbacks.onStageOutput?.("expansion", "阶段3：正文扩写补足", draftContent)
    }
    const draftSummary = [
      draftContent,
      "",
      `初稿生成完成，约 ${countChapterChars(draftContent)} 字。`,
    ].join("\n")
    callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", draftSummary))
    callbacks.onStageOutput?.("draft", "阶段3：正文初稿", draftContent)
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_draft", { taskBrief, draftContent }))
  } else if (!resumeCheckpoint || checkpointStageAtLeast(resumeCheckpoint, "after_draft")) {
    callbacks.onStageOutput?.("draft", "阶段3：正文初稿（恢复）", draftContent)
  }

  // 空正文硬门（新生成与恢复路径都会经过）：两轮生成后仍几乎没有正文（如只返回章节标题，
  // 约 8~10 字）时直接终止深度链路。继续走审稿/润色不仅白耗十几分钟，还会把空内容当
  // “完成”交付，用户点保存后得到 0 字章节却看到“已更新第N章内容”。
  {
    const proseHardFloor = Math.min(DEEP_PROSE_HARD_FLOOR_CHARS, lengthSpec.minChars)
    if (countChapterChars(draftContent) < proseHardFloor) {
      throw new Error(
        `阶段3正文过短：模型生成的内容只有约 ${countChapterChars(draftContent)} 字（几乎是空正文，可能只有章节标题）。` +
        `请点击“重新生成”重试；若反复出现，建议在设置中更换写作任务模型，或关闭深度写作改用普通写作模式。`,
      )
    }
  }

  let reviewCompleted = hasCheckpointReview(resumeCheckpoint) && resumeCheckpoint.reviewStatus !== "failed"
  let reviewFailureReason = resumeCheckpoint?.reviewFailureReason ?? ""
  let reviewMode: "full" | "compact" = resumeCheckpoint?.reviewMode ?? "full"
  let reviewResults = hasCheckpointReview(resumeCheckpoint) ? resumeCheckpoint.reviewResults : []
  // 只有旧数组接口时，空数组无法区分“通过”与“失败后吞错”，保守显示未完成。
  if (!hasCheckpointReview(resumeCheckpoint) && !deps.reviewChapterWithStatus) {
    reviewCompleted = false
    reviewFailureReason = "旧审稿接口无法确认空结果代表通过还是失败。"
  }
  if (!hasCheckpointReview(resumeCheckpoint)) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段4：AI审稿",
      "正在检查正文完整性、剧情连续性、是否被截断以及是否存在阻断问题。",
    ))
    reviewCompleted = true
    reviewFailureReason = ""
    try {
      if (deps.reviewChapterWithStatus) {
        const result = signal
          ? await deps.reviewChapterWithStatus(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking }, signal, { contextPack })
          : await deps.reviewChapterWithStatus(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking }, undefined, { contextPack })
        reviewCompleted = result.status === "completed"
        reviewResults = result.status === "completed" ? result.issues : []
        if (result.status === "completed") reviewMode = result.mode ?? "full"
        if (result.status === "failed") reviewFailureReason = result.reason
      } else {
        // 兼容既有调用方注入的旧数组 API；生产默认路径使用带状态的新接口。
        reviewResults = signal
          ? await deps.reviewChapter(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking }, signal)
          : await deps.reviewChapter(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking })
        reviewCompleted = reviewResults.length > 0
        if (!reviewCompleted) reviewFailureReason = "旧审稿接口返回空列表，无法判定审稿已完成且通过。"
      }
    } catch (err) {
      console.error("[Deep Chapter] Review failed:", err)
      reviewCompleted = false
      reviewFailureReason = err instanceof Error ? err.message : String(err)
      reviewResults = []
    }
    reviewResults = reviewResults || []
    // 把阶段3扩写失败时记录的字数阻断项并入审稿结果，让其强制进入阶段5返修
    if (pendingLengthIssue) {
      const alreadyFlagged = reviewResults.some((item) =>
        item.severity === "error" && /字数|短缺|不足/.test(item.message),
      )
      if (!alreadyFlagged) reviewResults.unshift(pendingLengthIssue)
    }
    assertNotAborted(signal)
    const reviewOutput = formatReviewThinking(reviewResults, reviewCompleted)
    callbacks.onThinking?.(formatStageThinking("阶段4：AI审稿", reviewOutput))
    const blockingCount = reviewResults.filter((i) => i.severity === "error").length
    callbacks.onStageOutput?.(
      "review",
      "阶段4：AI审稿",
      reviewCompleted
        ? `${reviewMode === "compact" ? "⚠️ 精简硬约束审稿完成（完整分析已降级）" : "✅ 审稿完成"}：${blockingCount}个阻断 / ${reviewResults.length}个问题。\n\n${reviewOutput}`
        : `⚠️ 审稿未完成。${reviewFailureReason || "审稿未能完成，不能视为审稿通过。"}\n\n${reviewOutput}`,
    )
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_review", {
      taskBrief,
      draftContent,
      reviewResults,
      reviewStatus: reviewCompleted ? "completed" : "failed",
      reviewMode,
      ...(reviewCompleted ? {} : { reviewFailureReason }),
    }))
  } else if (resumeCheckpoint && checkpointStageAtLeast(resumeCheckpoint, "after_review")) {
    const restoredReviewPassed = reviewCompleted && reviewResults.length === 0
    callbacks.onStageOutput?.(
      "review",
      restoredReviewPassed
        ? "阶段4·AI审稿（恢复）✅ 已通过"
        : `阶段4·AI审稿（恢复）⚠️ ${reviewCompleted ? "发现问题" : "未完成/需重新审稿"}`,
      [reviewFailureReason, formatReviewThinking(reviewResults, reviewCompleted)].filter(Boolean).join("\n\n"),
    )
  }

  const blockingIssues = reviewResults.filter((item) => item.severity === "error")
  let currentContent = draftContent
  let revised = false

  if (hasCheckpointRevision(resumeCheckpoint)) {
    currentContent = resumeCheckpoint.currentContent.trim()
    revised = true
  } else if (blockingIssues.length === 0) {
    callbacks.onThinking?.(formatStageThinking(
      reviewCompleted ? "阶段5：无需自动返修" : "阶段5：跳过自动返修（审稿未完成）",
      reviewCompleted
        ? "AI审稿已完成且未发现阻断问题，跳过自动返修，进入阶段6简单审查与去AI味。"
        : "AI审稿未完成，无法判断是否需要返修；保留正文继续润色，但不得将本章视为已通过审稿。",
    ))
  } else {
    const revResult = await collectModelTextWithStageGuard(
      writingConfig,
      [{
        role: "user",
        content: buildDeepChapterRevisionPrompt(
          contextPrompt,
          taskBrief,
          draftContent,
          blockingIssues,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段5：自动返修", partial)),
      { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "off" } },
      REVISION_TIMEOUT_MS,
      "5自动返修",
      budgetLadderFrom(currentBudget),
    )
    if (revResult.usedBudget) currentBudget = revResult.usedBudget
    let revisedContent = preserveChapterHeading(draftContent, revResult.content, taskBrief, input.chapterNumber)
    if (revResult.degradeReason) {
      // 返修超时/失败：保留阶段3初稿或阶段4之前的正文，不让整章失败
      callbacks.onThinking?.(formatStageThinking(
        "阶段5：自动返修",
        `${revResult.degradeReason}\n\n已保留阶段3初稿作为返修后正文继续润色。`,
      ))
      revisedContent = revisedContent.trim() ? revisedContent : draftContent
    } else {
      // 返修长度守卫：返修输出明显短于初稿（<90%）说明返修被截断（模型提前收尾/通道截断），
      // 采纳会让字数倒退（2026-11-02 实测：初稿 3406 字 → 返修 1491 字被静默采纳）。
      // 回退采用初稿继续润色。
      const revisedChars = countChapterChars(revisedContent)
      const draftChars = countChapterChars(draftContent)
      if (draftChars > 0 && revisedChars < Math.floor(draftChars * 0.9)) {
        callbacks.onThinking?.(formatStageThinking(
          "阶段5：自动返修",
          `返修输出仅约 ${revisedChars} 字，明显短于初稿（约 ${draftChars} 字）——疑似返修输出被截断，已回退采用初稿继续润色，避免字数倒退。`,
        ))
        revisedContent = draftContent
      }
    }
    assertNotAborted(signal)
    const revSummary = [
      `检测到 ${blockingIssues.length} 个阻断问题，已自动返修一次。`,
      "",
      formatReviewIssueList(blockingIssues),
      "",
      `返修后正文约 ${countChapterChars(revisedContent)} 字。`,
    ].join("\n")
    callbacks.onThinking?.(formatStageThinking("阶段5：自动返修", revSummary))
    callbacks.onStageOutput?.(
      "revision",
      "阶段5：自动返修",
      revisedContent,
    )
    currentContent = revisedContent
    revised = true
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_revision", {
      taskBrief,
      draftContent,
      reviewResults,
      currentContent: revisedContent,
    }))
  }

  const polishOutcome = await finalPolishChapter(
    writingConfig,
    contextPrompt,
    taskBrief,
    currentContent,
    input,
    callbacks,
    deps,
    signal,
    customDeAiSkill || undefined,
    lengthSpec,
  )
  const polishedWithHeading = preserveChapterHeading(currentContent, polishOutcome.content, taskBrief, input.chapterNumber)
  const titled = await applyChapterTitleWorkflow(
    polishedWithHeading,
    taskBrief,
    contextPack,
    input,
    writingConfig,
    callbacks,
    deps,
    signal,
  )
  const finalContent = titled.content
  assertNotAborted(signal)
  const postPolishReview = await reviewPolishedChapter({
    finalContent,
    prePolishContent: currentContent,
    projectPath: input.projectPath,
    chapterNumber: input.chapterNumber,
    deps,
    signal,
    contextPack,
    initialReviewCompleted: reviewCompleted,
  })
  const finalReviewCompleted = postPolishReview.passed
  // 终审完成时展示终审问题；终审失败/跳过则保留初审详情，不用空数组抹掉已有结果。
  const displayedReviewIssues = postPolishReview.status === "completed" ? postPolishReview.issues : reviewResults
  const displayedReviewSource = postPolishReview.status === "completed" ? "final" as const : "initial" as const
  // 终稿字数门（软性警告，不阻止保存）：返修/润色阶段若被截断，字数可能反而比初稿少
  //（2026-11-02 实测：初稿 3406 字 → 终稿 1491 字仍标"完成"）。让用户在保存前看到明确警告。
  const finalChars = countChapterChars(finalContent)
  const shortFinal = finalChars < lengthSpec.minChars
  callbacks.onThinking?.(formatStageThinking(
    "阶段7：完成",
    [
      polishOutcome.completed
        ? revised ? "正文生成、返修与润色已完成。" : "正文生成与润色已完成。"
        : `${revised ? "正文生成与返修已完成" : "正文生成已完成"}；最终润色未完成，已保留润色前正文。`,
      `终稿字数：约 ${finalChars} 字${shortFinal ? `（低于软下限 ${lengthSpec.minChars} 字，本轮生成不完整——建议「继续未完成」或「重新生成」补足后再保存）` : "（达标；字数达标不代表审稿通过）"}。`,
      reviewCompleted
        ? `前置 AI 初审：${reviewMode === "compact" ? "精简硬约束审稿完成（完整分析已降级）" : "完整审稿完成"}。`
        : "前置 AI 审稿未完成，本章不能视为审稿通过。",
      `终稿一致性复核：${postPolishReview.message}`,
    ].filter(Boolean).join("\n"),
  ))
  callbacks.onStageOutput?.(
    "final_polish",
    "阶段6：简单审查与去AI味",
    [
      finalReviewCompleted ? "✅ 终稿复核已通过。" : "⚠️ 终稿复核未完成/需人工确认。",
      shortFinal ? `⚠️ 正文偏短：约 ${finalChars} 字，低于软下限 ${lengthSpec.minChars} 字。` : "",
      `${finalContent}\n\n【终稿一致性复核】\n${postPolishReview.message}`,
    ].filter(Boolean).join("\n\n"),
  )
  callbacks.onFinalContent?.(finalContent)
  return {
    finalContent,
    taskBrief,
    draftContent,
    reviewResults,
    revised,
    qualityStatus: {
      initialReview: reviewCompleted ? "completed" : "failed",
      finalReview: postPolishReview.status,
      initialReviewMode: reviewMode,
      finalReviewMode: postPolishReview.mode,
      requiresManualReview: !reviewCompleted || !postPolishReview.passed,
      polishCompleted: polishOutcome.completed,
      ...(!reviewCompleted ? { initialReviewReason: reviewFailureReason || "审稿未完成" } : {}),
      ...(!postPolishReview.passed ? { finalReviewReason: postPolishReview.message } : {}),
      blockingIssueCount: displayedReviewIssues.filter((item) => item.severity === "error").length,
      reviewIssues: displayedReviewIssues,
      reviewIssueSource: displayedReviewSource,
      chapterTitle: titled.info,
    },
  }
}

interface FinalPolishOutcome {
  content: string
  completed: boolean
  reason?: string
}

async function finalPolishChapter(
  writingConfig: LlmConfig,
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  input: DeepChapterGenerationInput,
  callbacks: DeepChapterGenerationCallbacks,
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
  customDeAiSkill?: string,
  lengthSpec: ChapterLengthSpec = resolveChapterLengthSpec(),
): Promise<FinalPolishOutcome> {
  assertNotAborted(signal)
  callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", "正在进行最后一遍简单审查，去除复读、机械套话和 AI 味。"))

  // 沿用阶段6的轻量请求档位，但恢复不依赖端点能否关闭思考。
  // 始终思考的模型也由通用阶段守卫观测活动、预留结果空间并处理截断。
  const polished = await runFinalPolishWithFallback(
    writingConfig,
    contextPrompt,
    taskBrief,
    currentContent,
    input,
    callbacks,
    deps,
    signal,
    customDeAiSkill,
    lengthSpec,
  )
  assertNotAborted(signal)
  const polishedClean = stripThinkTagsFinal(polished.content).trim()
  if (!polishedClean) {
    return {
      content: currentContent,
      completed: false,
      reason: polished.reason ?? "最终润色未返回有效正文，已保留润色前正文。",
    }
  }

  // P1-6 质量门：最终润色不得把已达标章节压到过短（含被清洗后低于软下限的情况）。
  // 一旦跌破软下限或相比润色前损失超过 15%，直接回退到润色前正文，保住字数与已完成返修成果。
  const prevChars = countChapterChars(currentContent)
  const nextChars = countChapterChars(polishedClean)
  if (nextChars < lengthSpec.minChars || nextChars < Math.floor(prevChars * 0.85)) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段6：简单审查与去AI味",
      `润色后字数回退保护触发：润色前 ${prevChars} 字 → 润色后 ${nextChars} 字（软下限 ${lengthSpec.minChars}），已放弃润色结果，保留润色前正文。`,
    ))
    return {
      content: currentContent,
      completed: false,
      reason: `润色后字数回退保护触发，已保留润色前正文（润色前 ${prevChars} 字 → 润色后 ${nextChars} 字）。`,
    }
  }
  return { content: polishedClean, completed: true }
}

async function runFinalPolishWithFallback(
  writingConfig: LlmConfig,
  contextPrompt: string,
  taskBrief: string,
  currentContent: string,
  input: DeepChapterGenerationInput,
  callbacks: DeepChapterGenerationCallbacks,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  customDeAiSkill: string | undefined,
  lengthSpec: ChapterLengthSpec,
): Promise<FinalPolishOutcome> {
  // 最终润色属于非阻断增强。与其他阶段共用活动守卫，失败时保留已完成正文。

  // 安全耗时诊断：只记录模型名、provider、reasoning mode、总耗时与结果，
  // 不记录 prompt、正文、API key 或完整 endpoint。
  // 开发者工具 → Console 可见，用于未来复现"卡 20+ 分钟"时定位
  // 是模型长推理、网络重试、中转站不关闭流，还是显式超时降级。
  const diagStartedAt = Date.now()
  const diagModel = writingConfig.model
  const diagProvider = writingConfig.provider

  let rawResult: string
  let failureReason = ""
  try {
    rawResult = await collectModelText(
      writingConfig,
      [{
        role: "user",
        content: buildDeepChapterFinalPolishPrompt(
          contextPrompt,
          taskBrief,
          currentContent,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          customDeAiSkill,
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", partial)),
      {
        max_tokens: lengthSpec.maxOutputTokens,
        reasoning: { mode: "off" },
      },
    )
  } catch (err) {
    const elapsedMs = Date.now() - diagStartedAt
    const message = err instanceof Error ? err.message : String(err)
    const timedOut = /连续无新输出|总时长兜底/.test(message)
    console.debug(
      "[deep-chapter] stage6 elapsed_ms=%d provider=%s model=%s reasoning=off result=%s timeout_ms=%d",
      elapsedMs,
      diagProvider,
      diagModel,
      timedOut ? "timeout" : "error",
      FINAL_POLISH_TIMEOUT_MS,
    )
    // 用户主动停止：必须向上抛出，不降级、不假装成功。
    if (signal?.aborted) {
      throw err
    }
    // 阶段6 超时 / 网络错误 / 只输出推理无正文 / 接口异常：
    // 降级保留阶段5可用正文，不让整个深度写作任务失败。
    const reason = `阶段6最终润色未完成（${message}），已保留审稿/返修后的正文。`
    failureReason = reason
    callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", reason))
    rawResult = ""
  }

  if (rawResult) {
    console.debug(
      "[deep-chapter] stage6 elapsed_ms=%d provider=%s model=%s reasoning=off result=ok",
      Date.now() - diagStartedAt,
      diagProvider,
      diagModel,
    )
  }

  signal?.throwIfAborted()
  return {
    content: rawResult,
    completed: Boolean(rawResult.trim()),
    ...(failureReason ? { reason: failureReason } : {}),
  }
}

function resolveCurrentChapterLengthSpec(): ChapterLengthSpec {
  const novelConfig = useWikiStore.getState().novelConfig
  return resolveChapterLengthSpec(novelConfig?.chapterTargetChars)
}

function resolveWritingConfig(llmConfig: LlmConfig): LlmConfig {
  const novelConfig = useWikiStore.getState().novelConfig
  return resolveNovelModel(llmConfig, novelConfig, "writing")
}

/**
 * 流式安全的思考标签剥离器。
 *
 * 思考型模型（DeepSeek-R1/Kimi K2/Qwen 等）在输出正文时可能把 chain-of-thought
 * 直接写进 `delta.content`，形态为 ` thinking ...  response` 或 `<think>...</think>`。
 * 由于流式 token 逐字到达，`<thin` 和 `k>` 可能被拆进两个 token，普通整段正则
 * 会失败或误删。这里用"滚动缓冲 + 状态机"增量剥离：只在确认落在思考块外的文本
 * 才吐出，块外文本也会因尾部可能藏着被截断的开标签而暂留，待 `flush()` 归还。
 */
export class ThinkTagStripper {
  // 只匹配 angle-bracket 思考块，与 chapter-content-cleanup.ts 的 stripThinkingBlocks 保持一致；
  // 不处理 " thinking " 空格形态，避免误伤正文中的正常英文单词。
  private static readonly OPENERS = ["<thinking>", "<think>"]
  private static readonly CLOSERS = ["</thinking>", "</think>"]

  private inBlock = false
  private buffer = ""

  private static lowerAt(text: string, index: number, needle: string): boolean {
    for (let i = 0; i < needle.length; i++) {
      const ch = text[index + i]
      if (ch === undefined) return false
      if (ch.toLowerCase() !== needle[i]) return false
    }
    return true
  }

  /** 送入一个 chunk，返回可确认安全的正文（可能为空）。 */
  push(chunk: string): string {
    this.buffer += chunk
    return this.drain(false)
  }

  /** 流结束时归还所有仍未吐出的安全文本。 */
  flush(): string {
    // 若仍处于思考块内且未闭合，说明正文从未开始，丢弃缓冲
    if (this.inBlock) {
      this.buffer = ""
      this.inBlock = false
      return ""
    }
    const tail = this.buffer
    this.buffer = ""
    return tail
  }

  private drain(final: boolean): string {
    let out = ""
    while (this.buffer.length > 0) {
      if (this.inBlock) {
        // 在思考块内：寻找最近的闭合标签
        let closeIndex = -1
        let closeLen = 0
        for (const closer of ThinkTagStripper.CLOSERS) {
          for (let i = 0; i < this.buffer.length; i++) {
            if (ThinkTagStripper.lowerAt(this.buffer, i, closer)) {
              closeIndex = i
              closeLen = closer.length
              break
            }
          }
          if (closeIndex >= 0) break
        }
        if (closeIndex >= 0) {
          this.buffer = this.buffer.slice(closeIndex + closeLen)
          this.inBlock = false
          continue
        }
        // 未闭合：末尾可能藏着被截断的闭合标签，保留最后若干字符；其余全部丢弃
        const keep = this.maxPartialLen(ThinkTagStripper.CLOSERS)
        if (this.buffer.length <= keep) {
          if (final) this.buffer = ""
          return out
        }
        this.buffer = this.buffer.slice(this.buffer.length - keep)
        return out
      }

      // 块外：寻找最近的开标签
      let openIndex = -1
      let openLen = 0
      for (const opener of ThinkTagStripper.OPENERS) {
        for (let i = 0; i < this.buffer.length; i++) {
          if (ThinkTagStripper.lowerAt(this.buffer, i, opener)) {
            openIndex = i
            openLen = opener.length
            break
          }
        }
        if (openIndex >= 0) break
      }
      if (openIndex >= 0) {
        out += this.buffer.slice(0, openIndex)
        this.buffer = this.buffer.slice(openIndex + openLen)
        this.inBlock = true
        continue
      }
      // 无开标签：末尾可能藏着被截断的开标签（如尾部恰是 "<thin"），保留其可能长度
      const keep = this.maxPartialLen(ThinkTagStripper.OPENERS)
      if (this.buffer.length <= keep) {
        if (final) {
          out += this.buffer
          this.buffer = ""
        }
        return out
      }
      const safeLength = this.buffer.length - keep
      out += this.buffer.slice(0, safeLength)
      this.buffer = this.buffer.slice(safeLength)
      return out
    }
    return out
  }

  /** 给定标签集合，返回"可能是某个标签被截断前缀"的最大可能长度。 */
  private maxPartialLen(tags: string[]): number {
    let max = 0
    for (const tag of tags) {
      if (tag.length - 1 > max) max = tag.length - 1
    }
    return max
  }
}

export function stripThinkTagsFinal(content: string): string {
  // 终局兜底：对完整文本再做一次整段清洗（与 chapter-content-cleanup 的
  // stripThinkingBlocks 一致），处理跨 token 后仍残留的闭合/未闭合标签。
  return content
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/<think(?:ing)?>[\s\S]*$/gi, "")
    .replace(/<\/think(?:ing)?>/gi, "")
}

interface PostPolishReviewOutcome {
  status: "completed" | "failed" | "skipped"
  passed: boolean
  mode: ChapterReviewMode
  message: string
  issues: NovelReviewResult[]
}

interface ReviewPolishedChapterInput {
  finalContent: string
  prePolishContent: string
  projectPath: string
  chapterNumber?: number
  deps: DeepChapterGenerationDeps
  signal?: AbortSignal
  contextPack: ContextPack
  initialReviewCompleted: boolean
}

async function reviewPolishedChapter({
  finalContent,
  prePolishContent,
  projectPath,
  chapterNumber,
  deps,
  signal,
  contextPack,
  initialReviewCompleted,
}: ReviewPolishedChapterInput): Promise<PostPolishReviewOutcome> {
  if (prePolishContent === finalContent) {
    return initialReviewCompleted
      ? { status: "skipped", passed: true, mode: "not-run", message: "通过；终稿与润色前正文相同，无新增润色差异，继承初审结果。", issues: [] }
      : { status: "skipped", passed: false, mode: "not-run", message: "复核未执行：终稿与润色前正文相同，但前置 AI 审稿未完成，不能视为通过。", issues: [] }
  }
  const review = deps.reviewChapterWithStatus
  if (!review) {
    return { status: "skipped", passed: false, mode: "not-run", message: "复核未执行：当前审稿接口不可用。", issues: [] }
  }
  try {
    const result = await review(
      projectPath,
      finalContent,
      chapterNumber,
      {},
      signal,
      { contextPack, scope: "polish-diff", previousContent: prePolishContent },
    )
    if (result.status === "failed") {
      return { status: "failed", passed: false, mode: "full", message: `复核未完成：${result.reason}`, issues: [] }
    }
    const blockingCount = result.issues.filter((issue) => issue.severity === "error").length
    const compact = result.mode === "compact"
    return {
      status: "completed",
      passed: blockingCount === 0,
      mode: compact ? "compact" : "full",
      issues: result.issues,
      message: blockingCount > 0
        ? `发现 ${blockingCount} 个一致性问题，请人工复核。`
        : compact
          ? "通过（精简硬约束复核）；未发现新增设定或明显连续性冲突，完整分析未执行。"
          : "通过；未发现新增设定或明显连续性冲突。",
    }
  } catch (error) {
    if (signal?.aborted) throw error
    return { status: "failed", passed: false, mode: "full", message: `复核未完成：${error instanceof Error ? error.message : String(error)}`, issues: [] }
  }
}

/**
 * 由当前预算生成降档阶梯（递减、去重）：[当前值, 8192, 6000]。
 *
 * 依据（2026-11-02 实测）：hcnsec 等中转对大 max_tokens（≥16000）请求会挂死/空响应/500，
 * ≤8192 基本稳定；NIM 行为类似。深度生成各阶段遇到空响应重试时自动降一档，
 * 避免通道对大预算的不稳定一票否决整章生成。
 */
function budgetLadderFrom(maxOutputTokens: number): number[] {
  return [...new Set([maxOutputTokens, 8192, 6000])]
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b - a)
}

/**
 * 阶段输出被输出额度截断（finishReason=length/max_tokens）后的最大自动续写轮数。
 * 含首次请求在内整阶段 ≤4 次请求；续写携带已输出末尾上下文（CONTINUATION_TAIL_CHARS），
 * 直到模型正常收尾。2026-11-07：长输出（大目标字数/长思考）被截断不再静默丢尾。
 */
const MAX_LENGTH_CONTINUATION_ROUNDS = 3

/** 续写请求携带的已输出末尾上下文长度（与 complete-text 的续写格式保持一致）。 */
const CONTINUATION_TAIL_CHARS = 6000

/** 输出额度截断的 finishReason 形态：OpenAI 兼容 "length"、Anthropic "max_tokens"。 */
function isLengthCutoff(finishReason?: string): boolean {
  return /^(length|max_tokens)$/i.test(finishReason ?? "")
}

/** 探测只确认通道可达；思考输出不代表正文或章节阶段已完成。 */
type ProbeOutcome = { ok: true; reasoningOnly?: boolean; budgetLimited?: boolean } | { ok: false; detail: string }

async function probeWritingChannelOnce(
  config: LlmConfig,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
): Promise<ProbeOutcome> {
  // 探测条件与「设置→小说→测试模型」对齐（2026-11-19）：
  //  - 输出额度 8192（同日二次上调：max_tokens 只是上限不是花费——收到首个正文/思考
  //    即中止请求，上调不增加实际用量；4096 曾对齐设置页测试条件并实测 M3.1 通过，
  //    再留一倍思考余量防"琐碎提示也长思考"的模型。正式写作额度更高：阶段 12000 起步、
  //    审稿 16384、NIM GLM 32768，见 resolveGenerationBudget 与各阶段调用）。
  //  - 等待 95 秒：NIM 免费通道冷启动常需 30~90 秒，20 秒会把"慢但可用"误判为失败。
  //  - temperature 0.6 与任务模型测试一致（NIM 上 <0.01 本就会被改写为 0.6）。
  // 收到首个正文或思考即提前结束；思考输出不代表正文或章节阶段已完成。
  const probeTimeoutMs = 95_000
  const probeBudget = resolveGenerationBudget(config, 8192).initial
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), probeTimeoutMs)
  let streamError: Error | null = null
  let gotContent = false
  let gotReasoning = false
  let finishReason: string | undefined
  try {
    await deps.streamChat(
      config,
      [{ role: "user", content: "连接测试，请只回复两个字母：OK" }],
      {
        onToken: (token) => {
          if (token.trim()) {
            gotContent = true
            timeoutController.abort()
          }
        },
        onReasoningToken: (token) => {
          if (token.trim()) {
            gotReasoning = true
            timeoutController.abort()
          }
        },
        onDone: (info) => { finishReason = info?.finishReason },
        onError: (error) => {
          streamError = error
        },
      },
      combineAbortSignals(signal, timeoutController.signal),
      { max_tokens: probeBudget, temperature: 0.6, reasoning: config.reasoning ?? { mode: "auto" } },
    )
  } catch (error) {
    if (signal?.aborted) throw error
    streamError = error instanceof Error ? error : new Error(String(error))
  } finally {
    clearTimeout(timeoutId)
  }
  assertNotAborted(signal)
  const probeError = streamError as Error | null
  if (gotContent || gotReasoning || isReasoningOnlyResponseError(probeError)) {
    return { ok: true, reasoningOnly: !gotContent }
  }
  // 小探测额度用尽说明服务已经响应，不能把它当作正式任务无法产出正文的证据。
  if (!probeError && isLengthCutoff(finishReason)) return { ok: true, budgetLimited: true }
  if (probeError) return { ok: false, detail: probeError.message }
  return {
    ok: false,
    detail: `未收到有效正文或思考（已等待 ${Math.round(probeTimeoutMs / 1000)} 秒、输出额度 ${probeBudget} token），暂不能确认通道可达`,
  }
}

/**
 * 深度生成前的联通性探测：最小请求收到首个正文或思考即结束，最多尝试 3 次。
 *
 * 目的：通道持续挂死/空响应时**在阶段2之前就中止**，不让用户白等几分钟才发现失败。
 * 但中转站（如 hcnsec）存在**瞬时波动**——单次失败不代表通道不可用（2026-11-02 实测：
 * 设置页测试通过、几秒后探测却拿到空流）。因此失败自动重试，只有连续 3 次都失败才中止，
 * 并在文案里明确提示"可直接重新生成再试"。
 */
async function probeWritingChannel(
  config: LlmConfig,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  callbacks?: DeepChapterGenerationCallbacks,
): Promise<void> {
  const maxAttempts = 3
  let lastDetail = ""
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await probeWritingChannelOnce(config, deps, signal)
    if (outcome.ok) {
      if (outcome.reasoningOnly) {
        callbacks?.onThinking?.(formatStageThinking("通道探测", "已收到思考输出，通道可达。探测不代表正文已生成，将由正式阶段验证结果。"))
      } else if (outcome.budgetLimited) {
        callbacks?.onThinking?.(formatStageThinking("通道探测", "小探测请求因输出额度结束，服务已有响应。将使用正式工作额度验证正文，不把探测结果当作章节产物。"))
      }
      if (attempt > 1) {
        callbacks?.onThinking?.(formatStageThinking("通道探测", `第 ${attempt} 次探测通过（前 ${attempt - 1} 次为通道瞬时波动）。`))
      }
      return
    }
    lastDetail = outcome.detail
    assertNotAborted(signal)
    if (attempt < maxAttempts) {
      callbacks?.onThinking?.(formatStageThinking(
        "通道探测",
        `第 ${attempt}/${maxAttempts} 次探测未通过（${outcome.detail}），可能是服务瞬时波动，稍候自动重试…`,
      ))
      await new Promise((resolve) => setTimeout(resolve, 800))
      assertNotAborted(signal)
    }
  }
  throw new Error(
    `写作通道探测失败（已连续重试 ${maxAttempts} 次）：${lastDetail}。为避免整章白等，本次深度生成未开始。`
    + `目前无法确认服务响应，请检查网络、接口地址和「设置→小说→写作模型」的服务状态后，用当前配置重试。`,
  )
}

/**
 * 分层超时 + reasoning 分级 + 失败降级辅助。
 *
 * 设计目标：
 * - 阶段级软超时优先于 30min 全局 stopgap 触发；
 * - 用户主动停止永远向上抛出（不被降级吞掉）；
 * - 超时/网络错误/reasoning-only/接口异常一律降级，返回 partial；
 * - console.debug 输出诊断（provider/model/reasoning/ms/result，不含 prompt/正文/key）。
 *
 * 返回值 { content, degradeReason, emptyVisible?, finishReason? }：
 *   - 成功：content 为模型输出，degradeReason 为 null；finishReason 为 provider 末段
 *     stop 信号（"stop"/"length"…，仅流正常结束时携带），供外层判断截断续写。
 *   - 降级：content 为已收到 partial（可能为空），degradeReason 为中文说明；
 *     emptyVisible=true 表示服务端"正常结束"但可见正文 0 字（空响应）。
 */
async function collectModelTextAttemptWithStageGuard(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  onUpdate: ((content: string) => void) | undefined,
  requestOverrides: RequestOverrides,
  timeoutMs: number,
  stageName: string,
  budgetOverride?: number,
): Promise<{ content: string; degradeReason: string | null; emptyVisible?: boolean; reasoningOnly?: boolean; finishReason?: string; outputBudget?: number }> {
  assertNotAborted(signal)

  // 阶段时限用于检测连续停滞，正文和思考都是活动；另保留单次请求总时长兜底。
  const timeoutController = new AbortController()
  let timedOut = false
  let timeoutKind: "stall" | "total" = "stall"
  const expire = (kind: "stall" | "total") => {
    if (signal?.aborted || timeoutController.signal.aborted) return
    timeoutKind = kind
    timeoutController.abort()
  }
  let timeoutId = setTimeout(() => expire("stall"), timeoutMs)
  const totalTimeoutId = setTimeout(() => expire("total"), DEFAULT_LLM_REQUEST_TIMEOUT_MS)
  const onTimeoutAbort = () => {
    if (!signal?.aborted) timedOut = true
  }
  timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })
  const combinedSignal = combineAbortSignals(signal, timeoutController.signal)
  const noteActivity = (length: number) => {
    if (length === 0 || combinedSignal?.aborted) return
    clearTimeout(timeoutId)
    timeoutId = setTimeout(() => expire("stall"), timeoutMs)
  }
  const timeoutReason = () => timeoutKind === "total"
    ? `阶段${stageName}达到${Math.round(DEFAULT_LLM_REQUEST_TIMEOUT_MS / 60000)}分钟总时长兜底，已保留已生成内容。`
    : `阶段${stageName}连续无新输出超过${Math.round(timeoutMs / 60000)}分钟（含思考），已保留已生成内容。`

  const reasoningMode = requestOverrides.reasoning?.mode ?? "auto"
  const diagStartedAt = Date.now()
  const diagProvider = config.provider
  const diagModel = config.model

  let content = ""
  let streamError: Error | null = null
  let cutoffReason: string | null = null
  let finishReason: string | undefined
  let reasoningChars = 0
  let lastReasoningProgressAt = -Infinity
  let inlineThinkingSeen = false
  let rawTagTail = ""
  const stripper = new ThinkTagStripper()
  const streamController = new AbortController()
  const innerSignal = combineAbortSignals(combinedSignal, streamController.signal)
  const stopStream = (reason: string) => {
    if (cutoffReason) return
    cutoffReason = reason
    streamController.abort()
  }

  try {
    await deps.streamChat(
      config,
      messages,
      {
        onToken: (token) => {
          if (signal?.aborted) {
            stopStream(USER_ABORT_MESSAGE)
            return
          }
          noteActivity(token.length)
          const tagScan = rawTagTail + token
          inlineThinkingSeen = inlineThinkingSeen || /<think(?:ing)?>/i.test(tagScan)
          rawTagTail = tagScan.slice(-16)
          content += stripper.push(token)
          const loopStart = findRepeatedTailStart(content)
          if (loopStart !== null) {
            content = content.slice(0, loopStart).trimEnd()
            onUpdate?.(`${content}\n\n（已检测到模型重复输出，已自动停止重复内容。）`)
            stopStream("检测到模型重复输出，已自动停止重复内容。")
            return
          }
          if (inlineThinkingSeen && !content.trim()) {
            if (Date.now() - lastReasoningProgressAt >= 30_000) {
              lastReasoningProgressAt = Date.now()
              onUpdate?.("（模型仍在思考（内联思考通道），尚未返回可见正文。）")
            }
          } else {
            onUpdate?.(content)
          }
        },
        onReasoningToken: (token) => {
          noteActivity(token.length)
          reasoningChars += token.length
          if (token.length > 0 && Date.now() - lastReasoningProgressAt >= 30_000) {
            lastReasoningProgressAt = Date.now()
            onUpdate?.(`${content}${content ? "\n\n" : ""}（模型仍在思考，已接收 ${reasoningChars} 字符思考；${content ? "已有部分正文" : "尚未返回正文"}。）`)
          }
        },
        onDone: (info) => { finishReason = info?.finishReason },
        onError: (error) => {
          streamError = error
        },
      },
      innerSignal,
      {
        ...requestOverrides,
        ...(budgetOverride !== undefined ? { max_tokens: budgetOverride } : {}),
        reasoning: requestOverrides.reasoning ?? resolveUserVisibleReasoning(config.reasoning),
      },
    )
  } catch (err) {
    const elapsedMs = Date.now() - diagStartedAt
    console.debug(
      "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=%s timeout_ms=%d",
      stageName, elapsedMs, diagProvider, diagModel, reasoningMode,
      timedOut ? "timeout" : "error", timeoutMs,
    )
    // 用户主动停止：必须向上抛出，不降级、不假装成功。
    if (signal?.aborted) {
      clearTimeout(timeoutId)
      timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
      throw err
    }
    if (!timedOut && !content.trim() && isReasoningOnlyResponseError(err)) {
      return {
        content: "",
        degradeReason: `阶段${stageName}模型请求已结束，只返回思考而没有正文。`,
        emptyVisible: true,
        reasoningOnly: true,
        finishReason: err.finishReason,
        outputBudget: err.outputBudget,
      }
    }
    // 降级：超时 / 网络错误 / 接口异常
    const reason = timedOut
      ? timeoutReason()
      : `阶段${stageName}未完成（${err instanceof Error ? err.message : String(err)}），已保留已生成内容。`
    content = stripThinkTagsFinal(content + stripper.flush())
    onUpdate?.(`${content.trim()}\n\n（${reason}）`)
    return { content: content.trim(), degradeReason: reason }
  } finally {
    clearTimeout(timeoutId)
    clearTimeout(totalTimeoutId)
    timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
  }

  if (signal?.aborted) {
    throw new Error(USER_ABORT_MESSAGE)
  }
  // 底层取消可能只回传 onDone；不能因此把停滞后的半成品标为正常完成。
  if (timedOut) {
    content = stripThinkTagsFinal(content + stripper.flush())
    const reason = timeoutReason()
    onUpdate?.(`${content.trim()}\n\n（${reason}）`)
    return { content: content.trim(), degradeReason: reason }
  }
  const reportedStreamError = streamError as Error | null
  if (reportedStreamError && !(cutoffReason && isRequestCancelledError(reportedStreamError))) {
    // 仍降级（不抛）：超时以外的流错误也保留 partial
    if (signal?.aborted) throw reportedStreamError
    // 无正文时仍须区分只返回思考与首字响应超时；保留结束信号供外层选择恢复策略。
    const reasoningError = isReasoningOnlyResponseError(reportedStreamError) ? reportedStreamError : null
    if (!content.trim() && (
      reasoningError
      || /首字响应超时/.test(reportedStreamError.message)
    )) {
      console.debug(
        "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=%s timeout_ms=%d",
        stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
        "empty_visible_reasoning", timeoutMs,
      )
      return {
        content: "",
        degradeReason: `阶段${stageName}${reasoningError ? "模型请求已结束，只返回思考而没有正文" : "首字响应超时，没有收到可见内容"}。`,
        emptyVisible: true,
        reasoningOnly: Boolean(reasoningError),
        finishReason: reasoningError?.finishReason ?? finishReason,
        outputBudget: reasoningError?.outputBudget,
      }
    }
    console.debug(
      "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=%s timeout_ms=%d",
      stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
      timedOut ? "timeout" : "error", timeoutMs,
    )
    const reason = timedOut
      ? timeoutReason()
      : `阶段${stageName}未完成（${reportedStreamError.message}），已保留已生成内容。`
    content = stripThinkTagsFinal(content + stripper.flush())
    onUpdate?.(`${content.trim()}\n\n（${reason}）`)
    return { content: content.trim(), degradeReason: reason }
  }
  console.debug(
    "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=ok",
    stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
  )
  content = stripThinkTagsFinal(content + stripper.flush())
  // 流正常结束但没有结果也不能视为成功；内联思考与真正空流分别走不同恢复策略。
  if (!content.trim()) {
    console.debug(
      "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=empty_visible",
      stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
    )
    return {
      content: "",
      degradeReason: `阶段${stageName}模型服务返回了空响应（可见正文 0 字）。`,
      emptyVisible: true,
      reasoningOnly: reasoningChars > 0 || inlineThinkingSeen,
      finishReason,
    }
  }
  if (cutoffReason) {
    onUpdate?.(`${content.trim()}\n\n（${cutoffReason}）`)
  }
  return { content: content.trim(), degradeReason: null, finishReason }
}

/**
 * 带空响应自动重试与截断续写的阶段守卫。
 *
 * - 无正文自动重试一次：只返回思考或额度截断时保持思考设置并增加结果余量；
 *   真正空流保留既有通道降档策略，特定 NIM GLM 保留已知工作额度。
 * - 输出额度截断携带已输出末尾续写，最多 MAX_LENGTH_CONTINUATION_ROUNDS 轮；
 *   另计至多一次初始空响应重试，失败时保留已完成产物。
 * - 发生停滞、总时长兜底或流错误时保留半成品，不用无限重试延长等待。
 */
async function collectModelTextWithStageGuard(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  onUpdate: ((content: string) => void) | undefined,
  requestOverrides: RequestOverrides,
  timeoutMs: number,
  stageName: string,
  budgetLadder?: number[],
  retryOnEmpty = true,
): Promise<{ content: string; degradeReason: string | null; usedBudget?: number; finishReason?: string }> {
  const ladder = budgetLadder && budgetLadder.length > 0 ? budgetLadder : undefined
  const firstBudget = ladder?.[0]
  let activeBudget = firstBudget
  let result = await collectModelTextAttemptWithStageGuard(
    config, messages, deps, signal, onUpdate, requestOverrides, timeoutMs, stageName, activeBudget,
  )
  // 最终润色已有完整正文可回退，空响应不重复推理；仍共用活动与截断守卫。
  if (result.emptyVisible && !retryOnEmpty) {
    return { content: result.content, degradeReason: result.degradeReason, usedBudget: activeBudget }
  }

  // 空响应自动重试（单次）。普通通道同时把 max_tokens 降一档（如 16000→8192）：
  // hcnsec/NIM 等通道对大预算请求不稳定，降档能显著提高第二次成功的概率。
  // 与模型名无关：思考-only/length 截断走增额（nextReasoningOutputBudget），真空响应走降档。
  if (result.emptyVisible && !signal?.aborted) {
    const needsResultRoom = result.reasoningOnly || isLengthCutoff(result.finishReason)
    const retryBudget = needsResultRoom
      ? nextReasoningOutputBudget(config, activeBudget ?? requestOverrides.max_tokens ?? 8192, result.outputBudget)
      : !ladder || ladder.length < 2 ? activeBudget : ladder[1]
    if (needsResultRoom) {
      onUpdate?.(`（阶段${stageName}未返回可见结果，保持思考设置并增加结果余量后重试；输出额度 ${activeBudget} → ${retryBudget}，结束信号：${result.finishReason || "服务未提供"}…）`)
    } else if (retryBudget !== activeBudget) {
      onUpdate?.(`（阶段${stageName}模型服务返回了空响应，自动重试一次；输出预算降档 ${activeBudget} → ${retryBudget}，避开通道对大预算的不稳定区…）`)
    } else {
      onUpdate?.(`（阶段${stageName}模型服务返回了空响应，自动重试一次…）`)
    }
    activeBudget = retryBudget
    result = await collectModelTextAttemptWithStageGuard(
      config, messages, deps, signal, onUpdate, requestOverrides, timeoutMs, stageName, retryBudget,
    )
    if (result.emptyVisible) {
      return {
        content: result.content,
        degradeReason: `阶段${stageName}模型服务两次返回空响应（正文 0 字；本次输出额度 ${activeBudget} token，结束信号：${result.finishReason || "服务未提供"}）。已停止自动重试并保留已完成阶段；没有正文不能视为生成成功，也不能把失败思考当作正文。`,
        usedBudget: activeBudget,
      }
    }
  }

  // 输出额度截断（finishReason=length/max_tokens）续写：任务没写完而是额度用完时，
  // 携带已输出末尾上下文继续生成，最多 MAX_LENGTH_CONTINUATION_ROUNDS 轮。续写沿用
  // 当前预算——空响应降档只针对空响应场景，不在这里叠加。
  let text = result.content
  let degradeReason = result.degradeReason
  let finishReason = result.finishReason
  for (let round = 1; round <= MAX_LENGTH_CONTINUATION_ROUNDS && isLengthCutoff(finishReason); round++) {
    onUpdate?.(`（阶段${stageName}输出因额度截断，自动续写第 ${round} 轮…）`)
    const continuation = await collectModelTextAttemptWithStageGuard(
      config,
      [
        ...messages,
        {
          role: "user" as const,
          content: `上一次输出因额度停止。只接续未完成的内容，不复述，不解释，不重新输出开头。以下是已输出的末尾：\n${text.slice(-CONTINUATION_TAIL_CHARS)}`,
        },
      ],
      deps,
      signal,
      onUpdate ? (partial) => onUpdate(`${text}${partial}`) : undefined,
      requestOverrides,
      timeoutMs,
      stageName,
      activeBudget,
    )
    if (continuation.emptyVisible || !continuation.content.trim()) {
      // 续写轮失败：主段内容完整可用，保留并停止续写（不空转）。
      console.warn(`[deep-chapter] 阶段${stageName}续写第 ${round} 轮未获得内容，保留已生成内容（${text.length} 字符）。`)
      break
    }
    text += continuation.content
    degradeReason = continuation.degradeReason ?? degradeReason
    finishReason = continuation.finishReason
  }

  return { content: text, degradeReason, usedBudget: activeBudget, finishReason }
}

async function collectModelText(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
  onUpdate?: (content: string) => void,
  requestOverrides?: RequestOverrides,
): Promise<string> {
  assertNotAborted(signal)
  const result = await collectModelTextWithStageGuard(
    config,
    messages,
    deps,
    signal,
    onUpdate,
    {
      ...requestOverrides,
      reasoning: requestOverrides?.reasoning ?? resolveUserVisibleReasoning(config.reasoning),
    },
    FINAL_POLISH_TIMEOUT_MS,
    "6最终润色",
    budgetLadderFrom(resolveGenerationBudget(config, requestOverrides?.max_tokens).initial),
    false,
  )
  assertNotAborted(signal)
  if (result.degradeReason) throw new Error(result.degradeReason)
  // 润色截断守卫（2026-11-19 实测回归）：M3.1 这类始终思考的模型不执行 reasoning off，
  // 思考+润色共享输出额度时 length 截断且续写轮未补全 → 终稿结尾丢失（4031 字却缺了
  // 最后两句还标"达标"）。此时抛错让 runFinalPolishWithFallback 回退采用润色前正文，
  // 不把断尾当成功交付。仅阶段6走此路径；阶段3 的截断行为由外层断点续写引擎负责。
  if (isLengthCutoff(result.finishReason) && result.content.trim()) {
    throw new Error(
      `阶段6最终润色输出因额度截断（结束信号：${result.finishReason}）且自动续写未补全，结尾可能缺失；已回退采用润色前正文。`,
    )
  }
  return result.content
}

function countChapterChars(content: string): number {
  return content.replace(/\s+/g, "").length
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
}

function isRequestCancelledError(error: Error): boolean {
  return /request cancelled|request canceled|aborted|aborterror/i.test(error.message)
}

function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const activeSignals = signals.filter(Boolean) as AbortSignal[]
  if (activeSignals.length === 0) return undefined
  if (activeSignals.length === 1) return activeSignals[0]

  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const signal of activeSignals) {
    if (signal.aborted) {
      controller.abort()
      break
    }
    signal.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}

function findRepeatedTailStart(content: string): number | null {
  const normalized = content.replace(/\r\n/g, "\n")
  const compact = normalized.replace(/\s+/g, "")
  if (compact.length < REPEAT_CHECK_MIN_CHARS) return null

  const tail = compact.slice(-REPEAT_WINDOW_CHARS)
  const first = compact.indexOf(tail)
  if (first === -1 || first >= compact.length - REPEAT_WINDOW_CHARS) return null

  let hits = 0
  let searchIndex = 0
  while (true) {
    const found = compact.indexOf(tail, searchIndex)
    if (found === -1) break
    hits += 1
    if (hits >= REPEAT_HIT_LIMIT) {
      return sourceIndexFromCompactIndex(normalized, first + REPEAT_WINDOW_CHARS)
    }
    searchIndex = found + Math.max(1, tail.length)
  }
  return null
}

function sourceIndexFromCompactIndex(content: string, compactIndex: number): number {
  let seen = 0
  for (let index = 0; index < content.length; index += 1) {
    if (/\s/.test(content[index])) continue
    seen += 1
    if (seen >= compactIndex) return index + 1
  }
  return content.length
}

function collectContextWarnings(pack: ContextPack, failureReason?: string): string[] {
  const warnings: string[] = []
  if (failureReason) warnings.push(`上下文整体加载失败：${failureReason}`)
  const required: Array<[string, string | string[]]> = [
    ["章节目标/大纲", pack.chapterGoal || pack.outline],
    ["当前人物状态", pack.characterStates],
    ["时间线", pack.timeline],
  ]
  for (const [label, value] of required) {
    if (!resourceSize(value)) warnings.push(`关键资料“${label}”为空`)
  }
  return warnings
}

function formatContextThinking(
  input: DeepChapterGenerationInput,
  pack: ContextPack,
  failureReason?: string,
  warnings: string[] = [],
): string {
  const recentSummaries = Array.isArray(pack.recentSummaries) ? pack.recentSummaries : []
  const goldenThreeHints = resolveGoldenThreeThinkingHints(input.goldenThreeChapter)
  return formatStageThinking(
    "阶段1：上下文分析",
    [
      ...goldenThreeHints,
      input.chapterNumber ? `目标章节：第${input.chapterNumber}章` : "目标章节：从用户请求中识别",
      `章节目标：${fallback(pack.chapterGoal, "未读取到明确章节目标")}`,
      `上一章结尾：${fallback(pack.previousChapterEnding, "未读取到上一章结尾")}`,
      `近期剧情：${recentSummaries.length} 条`,
      `人物状态：${summaryText(pack.characterStates)}`,
      `伏笔状态：${summaryText(pack.foreshadowingStates)}`,
      `时间线：${summaryText(pack.timeline)}`,
      `禁止违背：${fallback(pack.mustAvoid, "暂无明确禁止项")}`,
      `必须完成：${fallback(pack.mustDo, "暂无明确必做项")}`,
      "",
      "【写作资料诊断】（✅ 已加载 / ⚠️ 为空，列入诊断的项若为空，请检查对应文件/入库状态）",
      failureReason ? `❌ 上下文整体加载失败：${failureReason}\n已使用空资料兜底继续；建议暂停并检查资料/索引后重试。` : "",
      warnings.length > 0 ? `⚠️ 关键资料质量门：\n${warnings.map((warning) => `- ${warning}`).join("\n")}\n继续生成前建议补充或确认这些资料。` : "",
      ...formatResourceDiagnostics(pack),
    ].join("\n"),
  )
}

function resourceSize(value: string | string[] | undefined): number {
  if (Array.isArray(value)) return value.join("").replace(/\s+/g, "").length
  return (value ?? "").replace(/\s+/g, "").length
}

function formatResourceDiagnostics(pack: ContextPack): string[] {
  const row = (label: string, value: string | string[] | undefined): string => {
    const size = resourceSize(value)
    const arrayExtra = Array.isArray(value) ? `，共 ${value.length} 条` : ""
    return `${size > 0 ? "✅" : "⚠️"} ${label}：${size > 0 ? `${size} 字符${arrayExtra}` : "为空"}`
  }
  return [
    row("项目灵魂", pack.soulDoc),
    row("大纲要求(总纲+设定+卷纲+本章细纲)", pack.outline),
    row("章节目标", pack.chapterGoal),
    row("本章人物状态", pack.characterStates),
    row("角色灵魂", pack.characterAuras),
    row("人物小传(硬约束)", pack.characterBios),
    row("角色认知状态", pack.cognitionStates),
    row("相关地点/组织/物品", pack.relatedSettings),
    row("能力/正史规则", pack.canonRules),
    row("伏笔状态", pack.foreshadowingStates),
    row("时间线", pack.timeline),
    row("最近剧情摘要", pack.recentSummaries),
    row("相关记忆检索", pack.searchResults),
    row("图谱记忆", pack.graphSearchResults),
  ]
}

function extractChapterHeading(content: string): string | null {
  const match = content.replace(/\r\n?/g, "\n").match(/^#{1,6}\s*(第\s*\d+\s*章[^\n]*)$/m)
  if (!match?.[1]) return null
  const heading = match[1].replace(/\s+/g, " ").trim()
  return /^第\s*\d+\s*章\s*$/u.test(heading) ? null : `# ${heading}`
}

function extractTaskBriefTitle(taskBrief: string): string | null {
  const match = taskBrief.match(/^\s*(?:章节名称|本章标题)\s*[:：]\s*(.+?)\s*$/m)
  const title = match?.[1]?.trim()
  if (!title || /^第\s*\d+\s*章\s*$/u.test(title)) return null
  return title.replace(/^第\s*\d+\s*章\s*/, "").trim() || null
}

function extractOutlineChapterTitle(outline: string, chapterNumber?: number): string | null {
  if (!chapterNumber) return null
  const chapterPrefix = new RegExp(`^\\s*第\\s*${chapterNumber}\\s*章\\s*[:：]?\\s*`, "u")
  const chapterLine = outline.split(/\r?\n/).find((line) => chapterPrefix.test(line))
  if (!chapterLine) return null
  const titleAndEvents = chapterLine.replace(chapterPrefix, "").trim()
  return titleAndEvents.split(/[，,。；;]/, 1)[0]?.trim() || null
}

function ensureChapterHeading(content: string, taskBrief: string, chapterNumber?: number): string {
  const cleanedContent = stripTitleRuleNoteFromContent(content)
  const existingHeading = extractChapterHeading(cleanedContent)
  if (existingHeading) return cleanedContent.trim()
  const title = extractTaskBriefTitle(taskBrief)
  if (!title || !chapterNumber) return cleanedContent.trim()
  const normalized = cleanedContent.trim()
  const bareHeading = normalized.match(/^#{1,6}\s*第\s*\d+\s*章\s*(?:\n+|$)/)
  const heading = `# 第${chapterNumber}章 ${title}`
  if (bareHeading) return `${heading}\n\n${normalized.slice(bareHeading[0].length).trimStart()}`.trim()
  return `${heading}\n\n${normalized}`
}

/**
 * 拆出 nextContent 开头连续的章节标题行（允许中间空行）。
 * 2026-11-19 实测：润色模型会把章节标题重复输出两次，旧逻辑只替换第一个标题行，
 * 第二个残留 → 终稿双标题。此辅助把所有前导标题行摘出来，由调用方决定保留哪个。
 */
function splitLeadingChapterHeadings(nextContent: string): {
  headings: string[]
  rest: string
} {
  const text = nextContent.replace(/\r\n?/g, "\n").trim()
  const lines = text.split("\n")
  const headingRe = /^#{1,6}\s*第\s*\d+\s*章/
  const headings: string[] = []
  let idx = 0
  while (idx < lines.length) {
    const line = lines[idx]!.trim()
    if (headingRe.test(line)) {
      headings.push(line)
      idx += 1
      continue
    }
    if (line === "" && headings.length > 0) {
      idx += 1
      continue
    }
    break
  }
  if (headings.length === 0) return { headings, rest: text }
  return { headings, rest: lines.slice(idx).join("\n").trim() }
}

function preserveChapterHeading(
  sourceContent: string,
  nextContent: string,
  taskBrief = "",
  chapterNumber?: number,
): string {
  const cleanedSource = stripTitleRuleNoteFromContent(sourceContent)
  const cleanedNext = stripTitleRuleNoteFromContent(nextContent)
  const taskBriefTitle = extractTaskBriefTitle(taskBrief)
  const sourceHeading = extractChapterHeading(cleanedSource)
    ?? (taskBriefTitle && chapterNumber ? `# 第${chapterNumber}章 ${taskBriefTitle}` : null)

  const { headings, rest } = splitLeadingChapterHeadings(cleanedNext)
  // 模型输出没有前导标题：原样返回（source 存在时才前置）
  if (headings.length === 0) {
    return sourceHeading ? `${sourceHeading}\n\n${cleanedNext.trim()}` : cleanedNext
  }
  // 有标题：无论模型输出了几个，最终只保留一个——
  // source 有标题（或可从任务书推出）→ 用 source 替换；否则保留模型的第一个。
  const keptHeading = sourceHeading ?? headings[0]!
  return rest ? `${keptHeading}\n\n${rest}` : keptHeading
}

function extractAnyMeaningfulHeadingTitle(content: string): string | null {
  const heading = content.trim().match(/^#{1,6}\s*(.+?)\s*(?:\r?\n|$)/)?.[1]?.trim()
  if (!heading || isPlaceholderChapterTitle(heading)) return null
  const title = heading.replace(/^第\s*\d+\s*章\s*/, "").trim()
  return title && !isPlaceholderChapterTitle(title) ? title : null
}

function replaceLeadingHeadingWithChapterTitle(content: string, chapterNumber: number, title: string): string {
  const normalized = content.trim()
  const nextHeading = `# 第${chapterNumber}章 ${title}`
  const firstHeading = normalized.match(/^#{1,6}\s*.+?(?:\r?\n|$)/)
  if (!firstHeading) return `${nextHeading}\n\n${normalized}`
  return `${nextHeading}\n\n${normalized.slice(firstHeading[0].length).trimStart()}`
}

async function applyChapterTitleWorkflow(
  finalContent: string,
  taskBrief: string,
  contextPack: ContextPack,
  input: DeepChapterGenerationInput,
  writingConfig: LlmConfig,
  callbacks: DeepChapterGenerationCallbacks,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
): Promise<{ content: string; info: ChapterTitleInfo }> {
  const userTitle = extractUserSpecifiedChapterTitle(input.userRequest)
  const storedTitle = input.chapterNumber ? await loadStoredChapterTitle(input.projectPath, input.chapterNumber) : null
  const existingTitle = input.resumeCheckpoint ? extractAnyMeaningfulHeadingTitle(finalContent) : null
  const outlineTitle = extractOutlineChapterTitle(contextPack.outline, input.chapterNumber)
  let title: string | null = null
  let source: ChapterTitleInfo["source"] = "fallback"
  let candidates: string[] = []

  if (userTitle) {
    title = userTitle
    source = "user"
  } else if (storedTitle) {
    title = storedTitle
    source = "existing"
  } else if (outlineTitle) {
    title = outlineTitle
    source = "outline"
  } else if (existingTitle) {
    title = existingTitle
    source = "existing"
  } else if (deps.generateChapterTitles && input.chapterNumber) {
    callbacks.onThinking?.(formatStageThinking("阶段6·章节命名", "正在为当前章节生成候选名称；命名失败不会影响正文。"))
    const existingTitles = await listMeaningfulChapterTitles(input.projectPath, input.chapterNumber)
    candidates = await deps.generateChapterTitles({
      llmConfig: writingConfig,
      chapterNumber: input.chapterNumber,
      finalContent,
      taskBrief,
      contextPack,
      existingTitles,
      streamChat: deps.streamChat,
      signal,
    })
    title = candidates[0] ?? null
    source = title ? "generated" : "fallback"
    callbacks.onThinking?.(formatStageThinking(
      "阶段6·章节命名",
      title
        ? `已选定章节名称：${title}\n候选：${candidates.join(" / ")}`
        : "自动命名未完成，保留裸章号；正文不受影响，可稍后手动填写。",
    ))
  }

  const info: ChapterTitleInfo = {
    title,
    source,
    candidates: title ? candidates.length > 0 ? candidates : [title] : [],
  }
  if (!title || !input.chapterNumber) return { content: finalContent, info }
  if (existingTitle) {
    return title === existingTitle
      ? { content: finalContent, info }
      : { content: replaceLeadingHeadingWithChapterTitle(finalContent, input.chapterNumber, title), info }
  }
  // 章纲/正式标题只负责锁定，不强行插入到原本无标题的正文；只有明确命名或占位章自动命名才新增标题。
  if (source === "user" || source === "generated") {
    return { content: replaceLeadingHeadingWithChapterTitle(finalContent, input.chapterNumber, title), info }
  }
  return { content: finalContent, info }
}

function buildFallbackTaskBrief(
  input: DeepChapterGenerationInput,
  pack: ContextPack,
  lengthSpec: ChapterLengthSpec,
): string {
  const goldenThree = resolveGoldenThreeThinkingHints(input.goldenThreeChapter)
  const chapterTitle = extractOutlineChapterTitle(pack.outline, input.chapterNumber)
  return [
    "## 简化写作任务书",
    `原始要求：${input.userRequest.trim()}`,
    input.chapterNumber ? `目标章节：第${input.chapterNumber}章` : "目标章节：按原始要求判断",
    chapterTitle ? `章节名称：${chapterTitle}` : "",
    `章节目标：${fallback(pack.chapterGoal || pack.outline, "按原始要求推进本章核心剧情")}`,
    `章节大纲：${fallback(pack.outline, "暂无可用大纲，按原始要求组织情节")}`,
    `承接要求：${fallback(pack.previousChapterEnding, "自然承接现有剧情，不凭空跳转")}`,
    `必须完成：${fallback(pack.mustDo, "完成本章主要事件，并留下自然的后续推动力")}`,
    `禁止违背：${fallback(pack.mustAvoid || pack.canonRules, "不得违背既有人物、时间线和世界观设定")}`,
    `篇幅目标：约 ${lengthSpec.targetChars} 字，正文不得少于 ${lengthSpec.minChars} 字。`,
    ...goldenThree,
  ].filter(Boolean).join("\n")
}

function formatReviewThinking(reviewResults: NovelReviewResult[], reviewCompleted: boolean): string {
  if (!reviewCompleted) {
    return "未获得有效审稿结论；空结果不代表无阻断问题。"
  }
  if (reviewResults.length === 0) {
    return "审稿完成，未发现阻断问题。"
  }
  return [
    `发现 ${reviewResults.length} 个问题，其中阻断问题 ${reviewResults.filter((item) => item.severity === "error").length} 个。`,
    "",
    formatReviewIssueList(reviewResults),
  ].join("\n")
}

function formatStageThinking(title: string, content: string): string {
  return `## ${title}\n${content.trim()}`
}

function formatReviewIssueList(reviewResults: NovelReviewResult[]): string {
  return reviewResults
    .map((item, index) => [
      `${index + 1}. [${severityLabel(item.severity)}] ${item.message}`,
      item.evidence ? `   - 证据：${item.evidence}` : "",
      item.relatedMemory ? `   - 相关记忆：${item.relatedMemory}` : "",
      item.suggestion ? `   - 建议：${item.suggestion}` : "",
    ].filter(Boolean).join("\n"))
    .join("\n")
}

function fallback(value: string | null | undefined, fallbackText: string): string {
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed ? trimForThinking(trimmed, 180) : fallbackText
}

function summaryText(value: string | null | undefined): string {
  const trimmed = typeof value === "string" ? value.trim() : ""
  return trimmed ? trimForThinking(trimmed, 140) : "暂无"
}

function trimForThinking(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength)}...`
}

function severityLabel(severity: NovelReviewResult["severity"]): string {
  if (severity === "error") return "严重"
  if (severity === "warning") return "提醒"
  return "信息"
}

function resolveGoldenThreeThinkingHints(goldenThreeChapter?: GoldenThreeChapterRequest): string[] {
  if (!goldenThreeChapter?.enabled || !goldenThreeChapter.targetChapter) return []
  if (goldenThreeChapter.outputMode === "first_chapter_with_directions") {
    return [
      "黄金三章：已启用",
      "执行策略：当前按黄金三章规则生成第1章正文，并在正文后给出第2章、第3章写作方向。",
    ]
  }
  return [
    "黄金三章：已启用",
    `执行策略：当前按黄金三章规则生成第${goldenThreeChapter.targetChapter}章正文。`,
  ]
}


async function safeBuildChapterContextPack(
  deps: DeepChapterGenerationDeps,
  projectPath: string,
  userRequest: string,
  chapterNumber?: number,
): Promise<{ pack: ContextPack; failureReason?: string }> {
  try {
    return { pack: await deps.buildContextPack(projectPath, userRequest, chapterNumber) }
  } catch (error) {
    return {
      failureReason: error instanceof Error ? error.message : String(error),
      pack: {
      task: userRequest,
      chapterGoal: "",
      outline: "",
      recentSummaries: [],
      previousChapterEnding: "",
      characterStates: "",
      soulDoc: "",
      characterAuras: "",
      cognitionStates: "",
      foreshadowingStates: "",
      timeline: "",
      terminologyGuard: "",
      relatedSettings: "",
      canonRules: "",
      characterBios: "",
      writingStyle: "",
      searchResults: "",
      graphSearchResults: "",
      mustDo: "",
      mustAvoid: "",
      nextChapterAdvice: "",
      revisionDirectives: "",
      },
    }
  }
}
