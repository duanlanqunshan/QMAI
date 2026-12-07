import { streamChat, type ChatMessage, type RequestOverrides } from "./llm-client"
import { nextReasoningOutputBudget, resolveGenerationBudget } from "./generation-budget"
import { isReasoningOnlyResponseError, ReasoningOnlyResponseError } from "./llm-errors"
import type { LlmConfig } from "@/stores/wiki-store"

export interface CompleteTextOptions {
  signal?: AbortSignal
  maxOutputTokens?: number
  maxRequests?: number
  requestOverrides?: RequestOverrides
  onUpdate?: (text: string) => void
  onReasoningToken?: (token: string) => void
  onRetry?: (detail: string) => void
}

export interface CompleteTextResult {
  text: string
  requestCount: number
  outputBudget: number
  finishReason?: string
}

function stripLeadingThinking(text: string): { text: string; reasoningChars: number } {
  let visible = text
  let reasoningChars = 0
  while (true) {
    const match = visible.match(/^\s*<think(?:ing)?>([\s\S]*?)(?:<\/think(?:ing)?>|$)/i)
    if (!match) return { text: visible, reasoningChars }
    reasoningChars += match[1]?.length ?? 0
    visible = visible.slice(match[0].length)
  }
}

/** 一次输出不是整个任务的上限；被 token 额度截断时携带现有文本继续。 */
export async function generateCompleteText(
  config: LlmConfig,
  messages: ChatMessage[],
  options: CompleteTextOptions = {},
  generate: typeof streamChat = streamChat,
): Promise<CompleteTextResult> {
  let budget = resolveGenerationBudget(config, options.maxOutputTokens).initial
  let text = ""
  let reasoningRetries = 0
  let emptyRetries = 0
  for (let request = 1; request <= (options.maxRequests ?? 6); request++) {
    if (options.signal?.aborted) throw new Error("已停止生成")
    let part = ""
    let finishReason: string | undefined
    let error: Error | null = null
    let reasoningChars = 0
    let accepting = true
    const currentMessages = text
      ? [...messages, { role: "user" as const, content: `上一次输出因额度停止。只接续未完成的内容，不复述，不解释，不重新输出开头。以下是已输出的末尾：\n${text.slice(-6000)}` }]
      : messages
    try {
      await generate(config, currentMessages, {
        onToken: (token) => {
          if (!accepting || options.signal?.aborted) return
          part += token
          options.onUpdate?.(text + stripLeadingThinking(part).text)
        },
        onReasoningToken: (token) => {
          if (!accepting || options.signal?.aborted) return
          reasoningChars += token.length
          options.onReasoningToken?.(token)
        },
        onDone: (info) => {
          if (!accepting) return
          finishReason = info?.finishReason
          accepting = false
        },
        onError: (streamError) => {
          if (!accepting) return
          error = streamError
          accepting = false
        },
      }, options.signal, {
        ...options.requestOverrides,
        max_tokens: budget,
        reasoning: options.requestOverrides?.reasoning ?? config.reasoning ?? { mode: "auto" },
      })
    } catch (streamError) {
      error = streamError instanceof Error ? streamError : new Error(String(streamError))
    } finally {
      accepting = false
    }
    if (options.signal?.aborted) throw new Error("已停止生成")
    const visiblePart = stripLeadingThinking(part)
    part = visiblePart.text
    if (!error && !part.trim() && reasoningChars + visiblePart.reasoningChars > 0) {
      error = new ReasoningOnlyResponseError({ reasoningChars: reasoningChars + visiblePart.reasoningChars, finishReason })
    }
    const streamError = error as Error | null
    if (streamError) {
      if (isReasoningOnlyResponseError(streamError)) {
        const nextBudget = nextReasoningOutputBudget(config, budget, streamError.outputBudget)
        if (request < (options.maxRequests ?? 6) && reasoningRetries < 2 && (nextBudget > budget || reasoningRetries === 0)) {
          reasoningRetries += 1
          options.onRetry?.(`模型只返回思考、没有正文；保持思考设置，输出额度 ${budget} → ${nextBudget} token，正在进行第 ${reasoningRetries} 次有限恢复。`)
          budget = nextBudget
          continue
        }
      }
      throw streamError
    }
    if (!part.trim()) {
      emptyRetries += 1
      if (emptyRetries < 2 && request < (options.maxRequests ?? 6)) {
        options.onRetry?.("模型未返回有效内容，正在有限重试；已有正文仍保留。")
        continue
      }
      throw new Error("模型连续两次未返回有效内容，已停止自动重试；没有新正文可保存，已有内容仍保留。")
    }
    emptyRetries = 0
    reasoningRetries = 0
    text += part
    if (!/^(length|max_tokens)$/i.test(finishReason ?? "")) {
      return { text: text.trim(), requestCount: request, outputBudget: budget, finishReason }
    }
    options.onRetry?.("本次输出达到服务端额度，已保留正文，正在接续未完成的部分。")
  }
  throw new Error("多次续生成后任务仍未完整结束")
}
