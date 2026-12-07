import type { DeepChapterGenerationResumeCheckpoint } from "@/lib/novel/deep-chapter-generation"

const DEEP_CHAPTER_FAILURE_RE = /深度生成章节失败|继续未完成失败|deep chapter generation failed|continue unfinished failed/i
const THINK_BLOCK_RE = /<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/i
const MAX_RESUME_CONTEXT_CHARS = 60_000
const RESUME_CONTEXT_COMMENT_RE = /<!--\s*qmai-continue-unfinished-context:([\s\S]*?)\s*-->/g
const RESUME_STAGES = ["after_context", "after_task_brief", "after_draft", "after_review", "after_revision"]

export interface ContinueUnfinishedDeepChapterContext {
  originalRequest?: string
  resumeContext: string
  rootResumeContext?: string
  checkpoint?: DeepChapterGenerationResumeCheckpoint
}

function isValidResumeCheckpoint(value: unknown): value is DeepChapterGenerationResumeCheckpoint {
  if (!value || typeof value !== "object") return false
  const checkpoint = value as Partial<DeepChapterGenerationResumeCheckpoint>
  return checkpoint.version === 1
    && typeof checkpoint.originalRequest === "string" && Boolean(checkpoint.originalRequest.trim())
    && checkpoint.originalRequest.trim() !== "继续未完成"
    && typeof checkpoint.stage === "string" && RESUME_STAGES.includes(checkpoint.stage)
    && (checkpoint.chapterNumber === undefined || (Number.isInteger(checkpoint.chapterNumber) && checkpoint.chapterNumber > 0))
    && [checkpoint.taskBrief, checkpoint.draftContent, checkpoint.currentContent].every((item) => item === undefined || typeof item === "string")
    && (checkpoint.reviewResults === undefined || (Array.isArray(checkpoint.reviewResults) && checkpoint.reviewResults.every((item) =>
      item && typeof item === "object" && ["error", "warning", "info"].includes(item.severity) && typeof item.message === "string",
    )))
}

export function canContinueUnfinishedDeepChapter(content: string): boolean {
  return DEEP_CHAPTER_FAILURE_RE.test(content) && THINK_BLOCK_RE.test(content)
}

export function isFailedDeepChapterMessage(content: string): boolean {
  return DEEP_CHAPTER_FAILURE_RE.test(content)
}

/** 渲染器把思考区放在最终正文之前；失败消息的阶段总结和错误说明不属于正文。 */
export function getUnfinishedDeepChapterProse(content: string): string {
  const visible = stripContinueUnfinishedDeepChapterContext(content)
  const closing = [...visible.matchAll(/<\/think(?:ing)?>/gi)].pop()
  const prose = closing
    ? visible.slice((closing.index ?? 0) + closing[0].length).trim()
    : /<think(?:ing)?>/i.test(visible) ? "" : visible.trim()
  const summary = prose.search(/(?:^|\n)[ \t]*(?:已完成阶段：|已保留可恢复的阶段快照|出错：(?:深度生成章节失败|继续未完成失败)|(?:Error:\s*)?(?:deep chapter generation failed|continue unfinished failed))/i)
  return (summary >= 0 ? prose.slice(0, summary) : prose).trim()
}

function compactResumeContext(content: string): string {
  const trimmed = content.trim()
  if (trimmed.length <= MAX_RESUME_CONTEXT_CHARS) return trimmed

  const headLength = 12_000
  const tailLength = MAX_RESUME_CONTEXT_CHARS - headLength
  return [
    trimmed.slice(0, headLength),
    "",
    `【中间过长内容已省略 ${trimmed.length - MAX_RESUME_CONTEXT_CHARS} 字，下面保留靠近中断处的内容】`,
    "",
    trimmed.slice(-tailLength),
  ].join("\n")
}

export function stripContinueUnfinishedDeepChapterContext(content: string): string {
  return content.replace(RESUME_CONTEXT_COMMENT_RE, "").trimEnd()
}

export function appendContinueUnfinishedDeepChapterContext(
  content: string,
  context: ContinueUnfinishedDeepChapterContext,
): string {
  const payload = encodeURIComponent(JSON.stringify(context))
  return `${stripContinueUnfinishedDeepChapterContext(content)}\n<!-- qmai-continue-unfinished-context:${payload} -->`
}

export function extractContinueUnfinishedDeepChapterContext(
  content: string,
): ContinueUnfinishedDeepChapterContext | null {
  const matches = [...content.matchAll(RESUME_CONTEXT_COMMENT_RE)]
  const encoded = matches.length > 0 ? matches[matches.length - 1]?.[1]?.trim() : undefined
  if (!encoded) return null

  try {
    const parsed = JSON.parse(decodeURIComponent(encoded)) as ContinueUnfinishedDeepChapterContext
    if (!parsed || typeof parsed.resumeContext !== "string") return null
    return {
      originalRequest: typeof parsed.originalRequest === "string" ? parsed.originalRequest : undefined,
      resumeContext: parsed.resumeContext,
      rootResumeContext: typeof parsed.rootResumeContext === "string" ? parsed.rootResumeContext : undefined,
      checkpoint: isValidResumeCheckpoint(parsed.checkpoint) ? parsed.checkpoint : undefined,
    }
  } catch {
    return null
  }
}

function findConfirmedStageContent(content: string, stageTitle: RegExp): string {
  let result = ""
  for (const match of content.matchAll(/<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi)) {
    const block = match[1]?.trim() || ""
    const heading = block.match(/^##[ \t]+([^\r\n]+)\r?\n?/)
    const title = heading?.[1] || ""
    if (!heading || !stageTitle.test(title) || !/✅|（恢复）|\(恢复\)/.test(title) || /未完成|进行中|超时|失败/.test(title)) continue
    const body = block.slice(heading[0].length).trim()
    if (body) result = body
  }
  return result
}

/** 旧消息只从原始链的已确认产物恢复，绝不从未完成思考猜测阶段或审稿通过。 */
export function resolveDeepChapterResumeCheckpoint(
  content: string,
  originalRequest: string,
  chapterNumber?: number,
): DeepChapterGenerationResumeCheckpoint | undefined {
  const persisted = extractContinueUnfinishedDeepChapterContext(content)
  if (persisted?.checkpoint) return persisted.checkpoint
  const request = persisted?.originalRequest?.trim() || originalRequest.trim()
  if (!request) return undefined
  const root = persisted?.rootResumeContext || persisted?.resumeContext || content
  const taskBrief = findConfirmedStageContent(root, /^阶段2[·：:]\s*写作任务书/)
  if (!taskBrief) return undefined
  const draft = findConfirmedStageContent(root, /^阶段3[·：:]\s*正文(?:初稿|扩写补足)/)
  const hasProse = draft.replace(/^#{1,6}[^\n]*$/gm, "").replace(/\s+/g, "").length >= 150
  return {
    version: 1,
    originalRequest: request,
    chapterNumber,
    stage: hasProse ? "after_draft" : "after_task_brief",
    taskBrief,
    ...(hasProse ? { draftContent: draft } : {}),
  }
}

export function getContinueUnfinishedDeepChapterNotice(content: string): string {
  const persisted = extractContinueUnfinishedDeepChapterContext(content)
  const checkpoint = persisted?.checkpoint
  const root = persisted?.rootResumeContext || persisted?.resumeContext || content
  const taskBrief = checkpoint?.taskBrief?.trim() || findConfirmedStageContent(root, /^阶段2[·：:]\s*写作任务书/)
  const draft = checkpoint?.draftContent?.trim() || findConfirmedStageContent(root, /^阶段3[·：:]\s*正文(?:初稿|扩写补足)/)
  if (taskBrief && draft.replace(/^#{1,6}[^\n]*$/gm, "").replace(/\s+/g, "").length >= 150) {
    return "已有已确认的任务书和正文，将从未完成的审查或修订阶段继续，不从头重写正文。"
  }
  if (taskBrief) return "已有已确认的写作任务书，将从正文生成阶段继续，不重跑任务书。"
  return "暂无可复用的任务书或正文，将根据原始需求重新请求未完成阶段；失败思考不会被当作已完成产物。"
}

export function buildContinueUnfinishedDeepChapterPrompt(input: {
  originalRequest?: string
  failedAssistantContent: string
  persistedOriginalRequest?: string
  resumeContext?: string
  rootResumeContext?: string
}): string {
  const originalRequest =
    input.persistedOriginalRequest?.trim() ||
    input.originalRequest?.trim() ||
    "未找到上一条用户原始请求，请根据已有思考过程继续完成本章。"
  const rootResumeContext = compactResumeContext(
    input.rootResumeContext?.trim() || (input.resumeContext ?? input.failedAssistantContent),
  )
  const latestResumeContext = compactResumeContext(input.resumeContext ?? input.failedAssistantContent)
  const hasSeparateLatestContext =
    latestResumeContext.trim().length > 0 &&
    latestResumeContext.trim() !== rootResumeContext.trim()

  return [
    "继续未完成的深度章节生成。",
    "",
    "原始用户请求：",
    originalRequest,
    "",
    "上一次已经生成出来的思考过程和阶段内容如下。请把它当作已完成上下文，不要从头重复生成这些阶段：",
    rootResumeContext,
    ...(hasSeparateLatestContext
      ? [
          "",
          "最近一次“继续未完成”失败时的输出如下。它只作为补充参考，不能覆盖上面的原始阶段链：",
          latestResumeContext,
        ]
      : []),
    "",
    "续写要求：",
    "1. 先判断原始阶段链最后停在哪个阶段，从第一次未完成的那个缺口继续。",
    "2. 不要重复阶段1上下文分析、阶段2任务书等已经完成的大段内容。",
    "3. 如果上方已有正文草稿，就继续后续审查、返修、简单审查、去AI味或补全正文；如果还没有正文草稿，就从正文生成阶段继续。",
    "4. 最近一次失败输出如果和原始阶段链冲突，以原始阶段链为准。",
    "5. 这次重点是节省 token：不要复述已有思考，不要解释为什么继续，直接把未完成的章节内容补完整。",
    "6. 最终输出必须是可直接保存到章节库的完整章节正文；如果需要少量承接说明，请放在思考中，不要混入正文。",
  ].join("\n")
}
