import type { LlmConfig } from "@/stores/wiki-store"
import { streamChat, type ChatMessage, type RequestOverrides, type StreamCallbacks } from "@/lib/llm-client"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { useWikiStore } from "@/stores/wiki-store"
import { buildContextPack, contextPackToPrompt, contextPackToPromptWithReport, type ContextPack } from "./context-engine"
import { resolveNovelModel } from "./model-resolver"
import { reviewChapter, reviewChapterWithStatus, type NovelReviewResult } from "./review-adapter"
import type { TaskRouteResult } from "./task-router"
import type { GoldenThreeChapterRequest } from "./golden-three-chapters"
import {
  resolveChapterLengthSpec,
  type ChapterLengthSpec,
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterExpansionPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterRevisionPrompt,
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
  currentContent?: string
}

export interface DeepChapterGenerationDeps {
  buildContextPack: typeof buildContextPack
  contextPackToPrompt: typeof contextPackToPrompt
  contextPackToPromptWithReport?: typeof contextPackToPromptWithReport
  reviewChapter: typeof reviewChapter
  reviewChapterWithStatus?: typeof reviewChapterWithStatus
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
  const writingConfig = resolveWritingConfig(input.llmConfig)
  const lengthSpec = resolveCurrentChapterLengthSpec()
  const { loadCustomDeAiSkill } = await import("./de-ai-adapter")
  const customDeAiSkill = await loadCustomDeAiSkill(input.projectPath)

  // 通道健康探测（阶段-1）：写作通道挂死/空响应时在 30 秒内中止，不让用户白等
  // 几分钟才发现失败（2026-11-02 起每次深度生成前执行一次）。
  await probeWritingChannel(writingConfig, deps, signal, callbacks)
  assertNotAborted(signal)

  // 输出预算降档状态：跨阶段共享。某阶段空响应降档后，后续阶段直接从降档值起步，
  // 避免每个阶段都重新撞一次通道的大预算不稳定区。
  let currentBudget = lengthSpec.maxOutputTokens

  // 阶段0：前情分析（仅当章节号>1时）
  let previousChaptersAnalysis = ""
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
        callbacks.onThinking?.(formatStageThinking(
          "阶段0：前情分析",
          `已完成前情分析（${previousChaptersAnalysis.length}字）\n\n${previousChaptersAnalysis.slice(0, 500)}...`
        ))
        callbacks.onStageOutput?.("context", "阶段0·前情分析", previousChaptersAnalysis)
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
      callbacks.onThinking?.(formatStageThinking("阶段0：前情分析", reason))
      previousChaptersAnalysis = ""
    } finally {
      clearTimeout(prevTimeoutId)
      prevController.signal.removeEventListener("abort", onPrevAbort)
    }
  }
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
    callbacks.onThinking?.(contextThinking)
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
    const briefOutput = formatStageThinking("阶段2：写作任务书 ✅", taskBrief)
    callbacks.onThinking?.(briefOutput)
    callbacks.onStageOutput?.("task_brief", "阶段2·写作任务书 ✅", taskBrief)
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  } else if (!resumeCheckpoint || checkpointStageAtLeast(resumeCheckpoint, "after_task_brief")) {
    callbacks.onStageOutput?.("task_brief", "阶段2·写作任务书（恢复）", taskBrief)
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
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", partial)),
      // 阶段3是写作执行任务（照任务书写正文），关闭思考：thinking token 与正文共享
      // max_tokens，思考一长正文就被截断成 0 字（GLM flash 实测整章如此）。
      { max_tokens: lengthSpec.maxOutputTokens, reasoning: { mode: "off" } },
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
    if (draftResult.degradeReason && draftContent.trim()) {
      // F2：失败但保留已生成 partial 初稿，让用户在聊天里看到部分内容
      callbacks.onThinking?.(formatStageThinking(
        "阶段3：正文初稿",
        `${draftResult.degradeReason}\n\n已保留部分初稿（约 ${countChapterChars(draftContent)} 字），可继续扩写或在对话框查看。`,
      ))
    } else if (draftResult.degradeReason && !draftContent.trim()) {
      // 完全无输出：抛错让用户停下选模型/切普通写作模式（不能让整章空白）
      assertNotAborted(signal)
      throw new Error(`阶段3初稿${draftResult.degradeReason.replace(/^阶段3正文初稿/, "")}`)
    }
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
      callbacks.onStageOutput?.("expansion", "阶段3·正文扩写补足 ✅", draftContent)
    }
    const draftSummary = [
      draftContent,
      "",
      `初稿生成完成，约 ${countChapterChars(draftContent)} 字。`,
    ].join("\n")
    callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", draftSummary))
    callbacks.onStageOutput?.("draft", `阶段3·正文初稿 ✅（约 ${countChapterChars(draftContent)} 字）`, draftContent)
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_draft", { taskBrief, draftContent }))
  } else if (!resumeCheckpoint || checkpointStageAtLeast(resumeCheckpoint, "after_draft")) {
    callbacks.onStageOutput?.("draft", `阶段3·正文初稿（恢复）约 ${countChapterChars(draftContent)} 字`, draftContent)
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
          ? await deps.reviewChapterWithStatus(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking }, signal)
          : await deps.reviewChapterWithStatus(input.projectPath, draftContent, input.chapterNumber, { onThinking: callbacks.onThinking })
        reviewCompleted = result.status === "completed"
        reviewResults = result.status === "completed" ? result.issues : []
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
    const reviewOutput = formatReviewThinking(reviewResults)
    callbacks.onThinking?.(reviewOutput)
    const blockingCount = reviewResults.filter((i) => i.severity === "error").length
    callbacks.onStageOutput?.(
      "review",
      reviewCompleted
        ? `阶段4·AI审稿 ✅（${blockingCount}个阻断 / ${reviewResults.length}个问题）`
        : "阶段4·AI审稿 ⚠️ 未完成",
      reviewCompleted ? reviewOutput : `${reviewFailureReason || "审稿未能完成，不能视为审稿通过。"}\n\n${reviewOutput}`,
    )
    callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_review", {
      taskBrief,
      draftContent,
      reviewResults,
      reviewStatus: reviewCompleted ? "completed" : "failed",
      ...(reviewCompleted ? {} : { reviewFailureReason }),
    }))
  } else if (resumeCheckpoint && checkpointStageAtLeast(resumeCheckpoint, "after_review")) {
    const restoredReviewPassed = reviewCompleted && reviewResults.length === 0
    callbacks.onStageOutput?.(
      "review",
      restoredReviewPassed
        ? "阶段4·AI审稿（恢复）✅ 已通过"
        : `阶段4·AI审稿（恢复）⚠️ ${reviewCompleted ? "发现问题" : "未完成/需重新审稿"}`,
      [reviewFailureReason, formatReviewThinking(reviewResults)].filter(Boolean).join("\n\n"),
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
      "阶段5：无需自动返修",
      reviewCompleted
        ? "AI审稿已完成且未发现阻断问题，跳过自动返修，进入阶段6简单审查与去AI味。"
        : "AI审稿未完成；保留正文继续润色，但不得将本章视为已通过审稿。",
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
      `阶段5·自动返修 ✅（约 ${countChapterChars(revisedContent)} 字）`,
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

  const polishedContent = await finalPolishChapter(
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
  const finalContent = preserveChapterHeading(currentContent, polishedContent, taskBrief, input.chapterNumber)
  const postPolishReview = await reviewPolishedChapter(finalContent, currentContent, input.projectPath, input.chapterNumber, deps, signal)
  const finalReviewCompleted = postPolishReview?.startsWith("通过") ?? false
  // 终稿字数门（软性警告，不阻止保存）：返修/润色阶段若被截断，字数可能反而比初稿少
  //（2026-11-02 实测：初稿 3406 字 → 终稿 1491 字仍标"完成"）。让用户在保存前看到明确警告。
  const finalChars = countChapterChars(finalContent)
  const shortFinal = finalChars < lengthSpec.minChars
  callbacks.onThinking?.(formatStageThinking(
    "阶段7：完成",
    [
      revised ? "采用返修并完成简单审查、去AI味后的正文作为最终正文。" : "已完成最后一遍简单审查与去AI味。",
      `终稿字数：约 ${finalChars} 字${shortFinal ? `（低于软下限 ${lengthSpec.minChars} 字，本轮生成不完整——建议「继续未完成」或「重新生成」补足后再保存）` : "（达标）"}。`,
      postPolishReview ? `终稿一致性复核：${postPolishReview}` : "终稿一致性复核：未能完成，请人工检查。",
      !reviewCompleted ? "前置 AI 审稿未完成，本章不能视为审稿通过。" : "",
    ].filter(Boolean).join("\n"),
  ))
  callbacks.onStageOutput?.(
    "final_polish",
    `阶段6·简单审查与去AI味${finalReviewCompleted ? " + 终稿复核 ✅" : " ⚠️ 终稿复核未完成/需人工确认"}${shortFinal ? " ⚠️ 正文偏短" : ""}`,
    postPolishReview ? `${finalContent}\n\n【终稿一致性复核】\n${postPolishReview}` : finalContent,
  )
  callbacks.onFinalContent?.(finalContent)
  return {
    finalContent,
    taskBrief,
    draftContent,
    reviewResults,
    revised,
  }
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
): Promise<string> {
  assertNotAborted(signal)
  callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", "正在进行最后一遍简单审查，去除复读、机械套话和 AI 味。"))

  // 阶段6是轻量润色（去复读、去机械套话、轻度去 AI 味），不需要复杂推演。
  // 显式关闭 reasoning，避免思考型模型只输出思考过程、耗尽 max_tokens、
  // 不输出正文，最终触发 "reasoning but no content" 整体失败。
  // 阶段3初稿 + 阶段4审稿 + 阶段5返修 已经完成深度推理。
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
  const polishedClean = stripThinkTagsFinal(polished).trim()
  if (!polishedClean) return currentContent

  // P1-6 质量门：最终润色不得把已达标章节压到过短（含被清洗后低于软下限的情况）。
  // 一旦跌破软下限或相比润色前损失超过 15%，直接回退到润色前正文，保住字数与已完成返修成果。
  const prevChars = countChapterChars(currentContent)
  const nextChars = countChapterChars(polishedClean)
  if (nextChars < lengthSpec.minChars || nextChars < Math.floor(prevChars * 0.85)) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段6：简单审查与去AI味",
      `润色后字数回退保护触发：润色前 ${prevChars} 字 → 润色后 ${nextChars} 字（软下限 ${lengthSpec.minChars}），已放弃润色结果，保留润色前正文。`,
    ))
    return currentContent
  }
  return polishedClean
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
): Promise<string> {
  // 阶段6独立超时：5 分钟。阶段5/6 已经有可用正文（阶段3初稿或阶段5返修），
  // 最终润色属于非阻断增强，不应让整个深度写作因润色超时失败。
  // 30 分钟全局超时对阶段6 过于宽松（用户实测卡 20+ 分钟仍不结束）。
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), FINAL_POLISH_TIMEOUT_MS)
  const combinedSignal = combineAbortSignals(signal, timeoutController.signal)

  let timedOut = false
  const onTimeoutAbort = () => {
    if (!signal?.aborted) timedOut = true
  }
  timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })

  // 安全耗时诊断：只记录模型名、provider、reasoning mode、总耗时与结果，
  // 不记录 prompt、正文、API key 或完整 endpoint。
  // 开发者工具 → Console 可见，用于未来复现"卡 20+ 分钟"时定位
  // 是模型长推理、网络重试、中转站不关闭流，还是显式超时降级。
  const diagStartedAt = Date.now()
  const diagModel = writingConfig.model
  const diagProvider = writingConfig.provider

  let rawResult: string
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
      combinedSignal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", partial)),
      {
        max_tokens: lengthSpec.maxOutputTokens,
        reasoning: { mode: "off" },
      },
    )
  } catch (err) {
    const elapsedMs = Date.now() - diagStartedAt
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
      clearTimeout(timeoutId)
      throw err
    }
    // 阶段6 超时 / 网络错误 / 只输出推理无正文 / 接口异常：
    // 降级保留阶段5可用正文，不让整个深度写作任务失败。
    const reason = timedOut
      ? `阶段6最终润色超过${Math.round(FINAL_POLISH_TIMEOUT_MS / 60000)}分钟未完成，已保留审稿/返修后的正文。`
      : `阶段6最终润色未完成（${err instanceof Error ? err.message : String(err)}），已保留审稿/返修后的正文。`
    callbacks.onThinking?.(formatStageThinking("阶段6：简单审查与去AI味", reason))
    rawResult = ""
  } finally {
    clearTimeout(timeoutId)
    timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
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
  return rawResult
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

async function reviewPolishedChapter(
  finalContent: string,
  prePolishContent: string,
  projectPath: string,
  chapterNumber: number | undefined,
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
): Promise<string | null> {
  const review = deps.reviewChapterWithStatus
  if (!review) return null
  try {
    const result = signal
      ? await review(projectPath, finalContent, chapterNumber, {}, signal)
      : await review(projectPath, finalContent, chapterNumber)
    if (result.status === "failed") return `复核未完成：${result.reason}`
    return result.issues.some((issue) => issue.severity === "error")
      ? `发现 ${result.issues.filter((issue) => issue.severity === "error").length} 个一致性问题，请人工复核。`
      : prePolishContent === finalContent
        ? "通过；终稿与润色前正文相同，未发现新增设定或明显连续性冲突。"
        : "通过；未发现新增设定或明显连续性冲突。"
  } catch (error) {
    if (signal?.aborted) throw error
    return `复核未完成：${error instanceof Error ? error.message : String(error)}`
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

/** 单次探测结果：ok = 有可见输出；error/empty = 通道无响应。 */
type ProbeOutcome = { ok: true } | { ok: false; detail: string }

async function probeWritingChannelOnce(
  config: LlmConfig,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
): Promise<ProbeOutcome> {
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), 20_000)
  let streamError: Error | null = null
  let gotContent = false
  try {
    await deps.streamChat(
      config,
      [{ role: "user", content: "连接测试，请只回复两个字母：OK" }],
      {
        onToken: (token) => {
          if (token.trim()) gotContent = true
        },
        onDone: () => {},
        onError: (error) => {
          streamError = error
        },
      },
      combineAbortSignals(signal, timeoutController.signal),
      // 与设置页「测试模型」保持一致（temperature 0），减少探测与实际请求的变量差异。
      { max_tokens: 256, temperature: 0, reasoning: { mode: "off" } },
    )
  } finally {
    clearTimeout(timeoutId)
  }
  assertNotAborted(signal)
  const probeError = streamError as Error | null
  if (probeError) return { ok: false, detail: probeError.message }
  if (!gotContent) return { ok: false, detail: "服务返回了空响应（无任何可见输出）" }
  return { ok: true }
}

/**
 * 深度生成前的写作通道健康探测：发 ≤256 token 的最小请求，最多尝试 3 次。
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
    + `这通常被判定为服务瞬时波动或通道故障——可直接点「重新生成」再试一次，`
    + `或检查「设置→小说→写作模型」的服务状态；若长期如此，请更换稳定模型（推荐 DeepSeek-V4.1-Flash）。`,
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
 * 返回值 { content, degradeReason, emptyVisible? }：
 *   - 成功：content 为模型输出，degradeReason 为 null。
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
): Promise<{ content: string; degradeReason: string | null; emptyVisible?: boolean }> {
  assertNotAborted(signal)

  // 阶段级独立超时 controller，与用户 cancel signal 合并。
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs)
  let timedOut = false
  const onTimeoutAbort = () => {
    if (!signal?.aborted) timedOut = true
  }
  timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })
  const combinedSignal = combineAbortSignals(signal, timeoutController.signal)

  const reasoningMode = requestOverrides.reasoning?.mode ?? "auto"
  const diagStartedAt = Date.now()
  const diagProvider = config.provider
  const diagModel = config.model

  let content = ""
  let streamError: Error | null = null
  let cutoffReason: string | null = null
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
          content += stripper.push(token)
          const loopStart = findRepeatedTailStart(content)
          if (loopStart !== null) {
            content = content.slice(0, loopStart).trimEnd()
            onUpdate?.(`${content}\n\n（已检测到模型重复输出，已自动停止重复内容。）`)
            stopStream("检测到模型重复输出，已自动停止重复内容。")
            return
          }
          onUpdate?.(content)
        },
        onDone: () => {},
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
    // 降级：超时 / 网络错误 / reasoning-only / 接口异常
    const reason = timedOut
      ? `阶段${stageName}超过${Math.round(timeoutMs / 60000)}分钟未完成，已保留已生成内容。`
      : `阶段${stageName}未完成（${err instanceof Error ? err.message : String(err)}），已保留已生成内容。`
    content = stripThinkTagsFinal(content + stripper.flush())
    onUpdate?.(`${content.trim()}\n\n（${reason}）`)
    return { content: content.trim(), degradeReason: reason }
  } finally {
    clearTimeout(timeoutId)
    timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
  }

  if (signal?.aborted) {
    throw new Error(USER_ABORT_MESSAGE)
  }
  const reportedStreamError = streamError as Error | null
  if (reportedStreamError && !(cutoffReason && isRequestCancelledError(reportedStreamError))) {
    // 仍降级（不抛）：超时以外的流错误也保留 partial
    if (signal?.aborted) throw reportedStreamError
    // llm-client 对「有思考无正文」主动抛诊断错误（思考耗尽输出预算，或端点不支持
    // 关闭思考——NVIDIA NIM 上的 GLM 会丢弃 thinking 参数，2026-11-02 实测）。这本质
    // 是空响应（正文 0 字），归入 emptyVisible 让外层自动重试一次，而不是走流错误
    // 降级绕过重试。
    if (!content.trim() && /no actual response content/i.test(reportedStreamError.message)) {
      console.debug(
        "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=%s timeout_ms=%d",
        stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
        "empty_visible_reasoning", timeoutMs,
      )
      return {
        content: "",
        degradeReason: `阶段${stageName}模型只输出了思考内容、没有正文（思考耗尽输出预算，或该端点不支持关闭思考）。`,
        emptyVisible: true,
      }
    }
    console.debug(
      "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=%s timeout_ms=%d",
      stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
      timedOut ? "timeout" : "error", timeoutMs,
    )
const reason = timedOut
      ? `阶段${stageName}超过${Math.round(timeoutMs / 60000)}分钟未完成，已保留已生成内容。`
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
  // 流"正常结束"但剥掉思考后没有任何可见输出。实测主因不是思考：NIM/第三方中转
  // 偶发返回 200 空流（服务端故障，2026-11-02），思考耗尽预算只是次要可能。
  // 不能当成功返回——否则任务书空转进阶段3、正文 0 字被标 ✅ 一路走到"完成"。
  if (!content.trim()) {
    console.debug(
      "[deep-chapter] stage=%s elapsed_ms=%d provider=%s model=%s reasoning=%s result=empty_visible",
      stageName, Date.now() - diagStartedAt, diagProvider, diagModel, reasoningMode,
    )
    return {
      content: "",
      degradeReason: `阶段${stageName}模型服务返回了空响应（可见正文 0 字）。`,
      emptyVisible: true,
    }
  }
  if (cutoffReason) {
    onUpdate?.(`${content.trim()}\n\n（${cutoffReason}）`)
  }
  return { content: content.trim(), degradeReason: null }
}

/**
 * 带空响应自动重试的阶段守卫。
 *
 * NIM / 第三方中转偶发返回 200 空流（服务端故障，正文 0 字但流"正常结束"，2026-11-02
 * 实测），单次重发常可恢复。零可见输出（emptyVisible）时自动重试一次；两次都空则
 * 返回明确指向通道问题的中文说明，由各阶段现有兜底接管（任务书→简化兜底、初稿→报错、
 * 扩写→登记阻断项）。超时/流错误不重试（阶段超时预算不变，避免等待时间翻倍）。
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
): Promise<{ content: string; degradeReason: string | null; usedBudget?: number }> {
  const ladder = budgetLadder && budgetLadder.length > 0 ? budgetLadder : undefined
  const firstBudget = ladder?.[0]
  const first = await collectModelTextAttemptWithStageGuard(
    config, messages, deps, signal, onUpdate, requestOverrides, timeoutMs, stageName, firstBudget,
  )
  if (!first.emptyVisible || signal?.aborted) return { ...first, usedBudget: firstBudget }

  // 空响应自动重试，同时把 max_tokens 降一档（如 16000→8192）：hcnsec/NIM 等通道
  // 对大预算请求不稳定，降档能显著提高第二次成功的概率。
  const retryBudget = ladder && ladder.length > 1 ? ladder[1] : undefined
  if (retryBudget !== undefined && retryBudget !== firstBudget) {
    onUpdate?.(`（阶段${stageName}模型服务返回了空响应，自动重试一次；输出预算降档 ${firstBudget} → ${retryBudget}，避开通道对大预算的不稳定区…）`)
  } else {
    onUpdate?.(`（阶段${stageName}模型服务返回了空响应，自动重试一次…）`)
  }
  const second = await collectModelTextAttemptWithStageGuard(
    config, messages, deps, signal, onUpdate, requestOverrides, timeoutMs, stageName, retryBudget,
  )
  const usedBudget = retryBudget ?? firstBudget
  if (second.emptyVisible) {
    return {
      content: second.content,
      degradeReason: `阶段${stageName}模型服务两次返回空响应（正文 0 字）。常见原因：写作通道不稳定（如 NVIDIA NIM 当前故障），或该模型的思考无法通过参数关闭（NIM 上的 GLM 会丢弃 thinking 参数，思考吃满输出预算）。请检查「设置→小说→写作模型」的服务状态；推荐改用支持思考开关的模型（如 DeepSeek-V4.1-Flash，已实测 thinking:disabled 生效）。`,
      usedBudget,
    }
  }
  return { content: second.content, degradeReason: second.degradeReason, usedBudget }
}

async function collectModelText(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepChapterGenerationDeps,
  signal?: AbortSignal,
  onUpdate?: (content: string) => void,
  requestOverrides?: RequestOverrides,
): Promise<string> {
  let content = ""
  let streamError: Error | null = null
  let cutoffReason: string | null = null
  const stripper = new ThinkTagStripper()
  const streamController = new AbortController()
  const combinedSignal = combineAbortSignals(signal, streamController.signal)
  const stopStream = (reason: string) => {
    if (cutoffReason) return
    cutoffReason = reason
    streamController.abort()
  }

  assertNotAborted(signal)

  await deps.streamChat(
    config,
    messages,
    {
      onToken: (token) => {
        if (signal?.aborted) {
          stopStream(USER_ABORT_MESSAGE)
          return
        }
        content += stripper.push(token)
        const loopStart = findRepeatedTailStart(content)
        if (loopStart !== null) {
          content = content.slice(0, loopStart).trimEnd()
          onUpdate?.(`${content}\n\n（已检测到模型重复输出，已自动停止重复内容。）`)
          stopStream("检测到模型重复输出，已自动停止重复内容。")
          return
        }
        onUpdate?.(content)
      },
      onDone: () => {},
      onError: (error) => {
        streamError = error
      },
    },
    combinedSignal,
    {
      ...requestOverrides,
      reasoning: requestOverrides?.reasoning ?? resolveUserVisibleReasoning(config.reasoning),
    },
  )

  if (signal?.aborted) throw new Error(USER_ABORT_MESSAGE)
  if (streamError && !(cutoffReason && isRequestCancelledError(streamError))) throw streamError
  content = stripThinkTagsFinal(content + stripper.flush())
  if (cutoffReason) {
    onUpdate?.(`${content.trim()}\n\n（${cutoffReason}）`)
  }
  return content.trim()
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
  const existingHeading = extractChapterHeading(content)
  if (existingHeading) return content.trim()
  const title = extractTaskBriefTitle(taskBrief)
  if (!title || !chapterNumber) return content.trim()
  const normalized = content.trim()
  const bareHeading = normalized.match(/^#{1,6}\s*第\s*\d+\s*章\s*(?:\n+|$)/)
  const heading = `# 第${chapterNumber}章 ${title}`
  if (bareHeading) return `${heading}\n\n${normalized.slice(bareHeading[0].length).trimStart()}`.trim()
  return `${heading}\n\n${normalized}`
}

function preserveChapterHeading(
  sourceContent: string,
  nextContent: string,
  taskBrief = "",
  chapterNumber?: number,
): string {
  const taskBriefTitle = extractTaskBriefTitle(taskBrief)
  const sourceHeading = extractChapterHeading(sourceContent)
    ?? (taskBriefTitle && chapterNumber ? `# 第${chapterNumber}章 ${taskBriefTitle}` : null)
  if (!sourceHeading) return nextContent

  const normalized = nextContent.trim()
  const existingHeading = normalized.match(/^#{1,6}\s*第\s*\d+\s*章[^\n]*$/)
  if (existingHeading) {
    return `${sourceHeading}${normalized.slice(existingHeading[0].length)}`.trim()
  }
  return `${sourceHeading}\n\n${normalized}`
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

function formatReviewThinking(reviewResults: NovelReviewResult[]): string {
  if (reviewResults.length === 0) {
    return formatStageThinking("阶段4：AI审稿", "未发现阻断问题。")
  }
  return formatStageThinking(
    "阶段4：AI审稿",
    [
      `发现 ${reviewResults.length} 个问题，其中阻断问题 ${reviewResults.filter((item) => item.severity === "error").length} 个。`,
      "",
      formatReviewIssueList(reviewResults),
    ].join("\n"),
  )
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
