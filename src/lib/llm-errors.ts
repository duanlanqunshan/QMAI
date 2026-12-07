export interface ReasoningOnlyDetails {
  finishReason?: string
  reasoningChars?: number
  outputBudget?: number
}

/** 服务已经结束，但只返回思考。它与本地超时、网络错误及真正空流不同。 */
export class ReasoningOnlyResponseError extends Error implements ReasoningOnlyDetails {
  readonly code = "reasoning_only"
  readonly finishReason?: string
  readonly reasoningChars: number
  readonly outputBudget?: number

  constructor(details: ReasoningOnlyDetails & { reasoningChars: number }) {
    const budget = details.outputBudget ? `；本次输出额度 ${details.outputBudget} token` : ""
    super(
      `模型请求已结束，只返回了 ${details.reasoningChars} 字符思考，未返回正文`
      + `（结束信号：${details.finishReason || "服务未提供"}${budget}）。`
      + "这不是本地思考字数或时长限制；思考文本不能当作正文或已完成阶段。",
    )
    this.name = "ReasoningOnlyResponseError"
    this.finishReason = details.finishReason
    this.reasoningChars = details.reasoningChars
    this.outputBudget = details.outputBudget
  }
}

/** 兼容旧客户端/测试回放的英文诊断；新代码不再依赖界面文案识别错误。 */
export function isReasoningOnlyResponseError(error: unknown): error is Error & ReasoningOnlyDetails {
  return error instanceof Error && (
    (error as Error & { code?: string }).code === "reasoning_only"
    || /no actual response content/i.test(error.message)
  )
}
