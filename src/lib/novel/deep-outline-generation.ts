import type { LlmConfig } from "@/stores/wiki-store"
import { streamChat, type ChatMessage, type RequestOverrides, type StreamCallbacks } from "@/lib/llm-client"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"

export interface DeepOutlineGenerationInput {
  llmConfig: LlmConfig
  userRequest: string
  context: string
  historyMessages?: ChatMessage[]
  systemPrompt?: string
  contextReport?: string
  contextBudgetChars?: number
}

export interface DeepOutlineGenerationCallbacks {
  onThinking?: (content: string) => void
  onFinalContent?: (content: string) => void
  onPromptReport?: (promptChars: number) => void
  onStagePromptReport?: (stage: "taskBrief" | "draft" | "selfCheck", promptChars: number) => void
  onStagePromptBudgetReport?: (stage: "taskBrief" | "draft" | "selfCheck", promptChars: number, budgetChars: number | undefined) => void
}

export interface DeepOutlineGenerationResult {
  finalContent: string
  taskBrief: string
  draftContent: string
  selfCheck: string
}

export interface DeepOutlineGenerationDeps {
  streamChat: (
    config: LlmConfig,
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
    requestOverrides?: RequestOverrides,
  ) => Promise<void>
}

const defaultDeps: DeepOutlineGenerationDeps = {
  streamChat,
}

export async function runDeepOutlineGeneration(
  input: DeepOutlineGenerationInput,
  callbacks: DeepOutlineGenerationCallbacks = {},
  deps: DeepOutlineGenerationDeps = defaultDeps,
  signal?: AbortSignal,
): Promise<DeepOutlineGenerationResult> {
  const safeContext = ensureString(input.context)
  const safeUserRequest = ensureString(input.userRequest)
  const history = formatRecentHistory(input.historyMessages ?? [])

  const taskBriefMessages = fitOutlineStageMessages(
    input.systemPrompt,
    buildOutlineTaskBriefPrompt(safeContext, history, safeUserRequest),
    input.contextBudgetChars,
  )
  callbacks.onStagePromptReport?.("taskBrief", countMessageChars(taskBriefMessages))
  callbacks.onStagePromptBudgetReport?.("taskBrief", countMessageChars(taskBriefMessages), input.contextBudgetChars)

  callbacks.onThinking?.(formatStageThinking(
    "阶段1：大纲上下文分析",
    [
      `用户要求：${safeUserRequest || "未提供用户要求"}`,
      input.contextReport?.trim() ? `资料加载状态：\n${input.contextReport}` : "",
      safeContext.trim()
        ? `已读取大纲/章节上下文，约 ${safeContext.length} 字。`
        : "未读取到现有大纲或章节上下文，将仅基于本次要求生成。",
      history ? "已纳入本轮大纲对话历史。" : "暂无可用的大纲对话历史。",
    ].join("\n"),
  ))
  const taskBrief = await collectModelText(
    input.llmConfig,
    taskBriefMessages,
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking("阶段2：大纲任务书", partial)),
  )
  callbacks.onThinking?.(formatStageThinking("阶段2：大纲任务书", taskBrief))

  const draftPrompt = buildOutlineDraftPrompt(safeContext, history, taskBrief, safeUserRequest)
  const draftMessages = fitOutlineStageMessages(input.systemPrompt, draftPrompt, input.contextBudgetChars)
  const draftPromptChars = countMessageChars(draftMessages)
  callbacks.onPromptReport?.(draftPromptChars)
  callbacks.onStagePromptReport?.("draft", draftPromptChars)
  callbacks.onStagePromptBudgetReport?.("draft", draftPromptChars, input.contextBudgetChars)
  const draftContent = await collectModelText(
    input.llmConfig,
    draftMessages,
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：大纲草稿", partial)),
  )
  callbacks.onThinking?.(formatStageThinking("阶段3：大纲草稿", [
    draftContent,
    "",
    `大纲草稿生成完成，约 ${draftContent.length} 字。`,
  ].join("\n")))

  const selfCheckPrompt = buildOutlineSelfCheckPrompt(safeContext, history, taskBrief, draftContent, safeUserRequest)
  const selfCheckMessages = fitOutlineStageMessages(input.systemPrompt, selfCheckPrompt, input.contextBudgetChars)
  callbacks.onStagePromptReport?.("selfCheck", countMessageChars(selfCheckMessages))
  callbacks.onStagePromptBudgetReport?.("selfCheck", countMessageChars(selfCheckMessages), input.contextBudgetChars)
  const selfCheck = await collectModelText(
    input.llmConfig,
    selfCheckMessages,
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking("阶段4：大纲自检", partial)),
  )
  callbacks.onThinking?.(formatStageThinking("阶段4：大纲自检", selfCheck))
  callbacks.onThinking?.(formatStageThinking("阶段5：完成", "采用自检后的大纲草稿作为最终输出。"))
  callbacks.onFinalContent?.(draftContent)

  return {
    finalContent: draftContent,
    taskBrief,
    draftContent,
    selfCheck,
  }
}

function buildOutlineStageMessages(systemPrompt: string | undefined, userPrompt: string): ChatMessage[] {
  return [
    ...(systemPrompt ? [{ role: "system" as const, content: systemPrompt }] : []),
    { role: "user", content: userPrompt },
  ]
}

function countMessageChars(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0)
}

function fitOutlineStageMessages(
  systemPrompt: string | undefined,
  userPrompt: string,
  maxChars: number | undefined,
): ChatMessage[] {
  const messages = buildOutlineStageMessages(systemPrompt, userPrompt)
  if (!maxChars || maxChars <= 0) return messages
  const systemMessage = messages.find((message) => message.role === "system")
  if (systemMessage && systemMessage.content.length >= maxChars) {
    const userMessage = messages.find((message) => message.role === "user")
    const originalPrompt = typeof userMessage?.content === "string" ? userMessage.content : ""
    const requestMarker = "用户要求："
    const requestStart = originalPrompt.indexOf(requestMarker)
    const requestEnd = requestStart >= 0 ? originalPrompt.indexOf("\n", requestStart) : -1
    const userRequest = requestStart >= 0
      ? originalPrompt.slice(requestStart + requestMarker.length, requestEnd >= 0 ? requestEnd : undefined).trim()
      : ""
    const notice = "【系统提示占满预算】"
    const noticeChars = maxChars >= notice.length ? notice.length : 0
    const label = userRequest ? `${requestMarker}${userRequest}` : ""
    const labelChars = Math.min(label.length, Math.max(0, maxChars - noticeChars))
    const preservedLabel = label.slice(0, labelChars)
    const otherContent = originalPrompt.replace(/用户要求：[\s\S]*?(?=\n|$)/, "").trim()
    const otherChars = Math.min(otherContent.length, Math.max(0, maxChars - noticeChars - labelChars))
    if (userMessage) userMessage.content = `${noticeChars ? notice : ""}${preservedLabel}${otherContent.slice(0, otherChars)}`
    systemMessage.content = ""
    return messages
  }
  const fixedChars = systemMessage?.content.length ?? 0
  const availableUserChars = Math.max(0, maxChars - fixedChars)
  const userMessage = messages.find((message) => message.role === "user")
  if (userMessage && userMessage.content.length > availableUserChars) {
    const marker = "【本阶段 prompt 受模型上下文预算约束，前置要求和历史已裁剪。】\n"
    const prompt = typeof userMessage.content === "string" ? userMessage.content : ""
    const userRequestStart = prompt.indexOf("用户要求：")
    const userRequestEnd = userRequestStart >= 0 ? prompt.indexOf("\n", userRequestStart) : -1
    const userRequest = userRequestStart >= 0
      ? prompt.slice(userRequestStart + "用户要求：".length, userRequestEnd >= 0 ? userRequestEnd : undefined).trim()
      : ""
    const requestLabel = "用户要求："
    const contextStart = prompt.includes("已有大纲与章节上下文：")
      ? prompt.indexOf("已有大纲与章节上下文：")
      : prompt.includes("已有上下文：")
        ? prompt.indexOf("已有上下文：")
        : -1
    const contextTail = contextStart >= 0 ? prompt.slice(contextStart) : ""
    const separator = userRequest && contextTail ? "\n" : ""
    const markerChars = availableUserChars >= marker.length ? marker.length : 0
    const requestChars = Math.min(userRequest.length, Math.max(0, availableUserChars - markerChars - requestLabel.length))
    const contentChars = Math.max(0, availableUserChars - markerChars - requestLabel.length - requestChars - separator.length)
    const preservedContext = contextTail.length > contentChars ? contextTail.slice(0, contentChars) : contextTail
    const preservedRequest = userRequest.slice(0, requestChars)
    const body = [preservedRequest ? `${requestLabel}${preservedRequest}` : "", preservedContext].filter(Boolean).join(separator)
    userMessage.content = markerChars ? `${marker}${body}`.slice(0, availableUserChars) : body.slice(0, availableUserChars)
  }
  return messages
}

async function collectModelText(
  config: LlmConfig,
  messages: ChatMessage[],
  deps: DeepOutlineGenerationDeps,
  signal?: AbortSignal,
  onUpdate?: (content: string) => void,
): Promise<string> {
  let content = ""
  let streamError: Error | null = null

  await deps.streamChat(
    config,
    messages,
    {
      onToken: (token) => {
        content += token
        onUpdate?.(content)
      },
      onDone: () => {},
      onError: (error) => {
        streamError = error
      },
    },
    signal,
    { reasoning: resolveUserVisibleReasoning(config.reasoning) },
  )

  if (streamError) throw streamError
  return content.trim()
}

function buildOutlineTaskBriefPrompt(context: string, history: string, userRequest: string): string {
  return [
    "你是小说大纲规划助手。请先输出一份大纲任务书，不要直接写大纲正文。",
    "",
    "任务书必须包含：",
    "1. 本次要生成或细化的大纲范围。",
    "2. 必须承接的已有剧情、人物状态、伏笔和时间线。",
    "3. 必须避免推翻的既定设定。",
    "4. 本次输出结构和重点。",
    "",
    `用户要求：${userRequest}`,
    history ? `\n近期对话：\n${history}` : "",
    "",
    "已有大纲与章节上下文：",
    context || "暂无可用上下文。",
  ].join("\n")
}

function buildOutlineDraftPrompt(context: string, history: string, taskBrief: string, userRequest: string): string {
  return [
    "你是小说大纲写作助手。请根据大纲任务书生成大纲草稿。",
    "",
    "输出要求：",
    "1. 只输出可保存为大纲的 Markdown 正文。",
    "2. 不要输出思考过程、任务书、解释、引用来源或后续建议。",
    "3. 必须承接已有大纲、章节内容、人物状态和伏笔。",
    "4. 如果用户要求章节细纲，需要写清章节目标、冲突、转折、伏笔推进和结尾钩子。",
    "",
    `用户要求：${userRequest}`,
    history ? `\n近期对话：\n${history}` : "",
    "",
    "大纲任务书：",
    taskBrief,
    "",
    "已有大纲与章节上下文：",
    context || "暂无可用上下文。",
  ].join("\n")
}

function buildOutlineSelfCheckPrompt(
  context: string,
  history: string,
  taskBrief: string,
  draftContent: string,
  userRequest: string,
): string {
  return [
    "你是小说大纲自检助手。请对大纲草稿做一次简短自检。",
    "",
    "只输出自检结论，不要改写正文。检查重点：",
    "1. 是否承接用户要求。",
    "2. 是否推翻已有大纲、人物状态、伏笔、时间线或正史规则。",
    "3. 是否足够具体，能指导后续正文生成。",
    "4. 是否存在明显缺口，并给出简短修正建议。",
    "",
    `用户要求：${userRequest}`,
    history ? `\n近期对话：\n${history}` : "",
    "",
    "大纲任务书：",
    taskBrief,
    "",
    "大纲草稿：",
    draftContent,
    "",
    "已有上下文：",
    context || "暂无可用上下文。",
  ].join("\n")
}

function formatRecentHistory(messages: ChatMessage[]): string {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-6)
    .map((message) => `${message.role === "user" ? "用户" : "AI"}：${ensureString(message.content).slice(0, 1200)}`)
    .join("\n\n")
}

function formatStageThinking(title: string, content: string): string {
  return `## ${title}\n${ensureString(content).trim()}`
}

function ensureString(value: unknown): string {
  return typeof value === "string" ? value : ""
}
