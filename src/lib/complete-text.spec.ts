import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { streamChat } from "./llm-client"
import { generateCompleteText } from "./complete-text"
import { ReasoningOnlyResponseError } from "./llm-errors"

const config = { provider: "openai", apiKey: "test", model: "test", customEndpoint: "", ollamaUrl: "", maxContextSize: 128000, reasoning: { mode: "auto" } } as LlmConfig

describe("完整文本生成", () => {
  it("小 JSON 中作为正文数据的 think 字面量不会被清理掉", async () => {
    const literal = '{"example":"<think>正文中的字面标签</think>"}'
    const stream = vi.fn<typeof streamChat>(async (_config, _messages, callbacks) => {
      callbacks.onToken(literal)
      callbacks.onDone({ finishReason: "stop" })
    })
    const result = await generateCompleteText(config, [{ role: "user", content: "给出小 JSON 示例" }], {}, stream)
    expect(result.text).toBe(literal)
  })

  it("持续只返回思考时有限重试，不丢失先前已经输出的正文", async () => {
    const updates: string[] = []
    const stream = vi.fn<typeof streamChat>()
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("先前已经输出的正文。")
        callbacks.onDone({ finishReason: "length" })
      })
      .mockImplementation(async (_config, _messages, callbacks, _signal, overrides) => {
        callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 500, finishReason: "length", outputBudget: overrides?.max_tokens }))
      })

    await expect(generateCompleteText(config, [{ role: "user", content: "继续正文" }], {
      maxOutputTokens: 16384, onUpdate: (value) => updates.push(value),
    }, stream)).rejects.toThrow("未返回正文")
    expect(stream).toHaveBeenCalledTimes(3)
    expect(updates[updates.length - 1]).toBe("先前已经输出的正文。")
  })

  it("恢复期间透出思考和预算重试进度，不把思考混入正文", async () => {
    const thoughts: string[] = []
    const retries: string[] = []
    const stream = vi.fn<typeof streamChat>()
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onReasoningToken?.("本次思考")
        callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 500, finishReason: "length", outputBudget: 8192 }))
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("恢复后的正文")
        callbacks.onDone({ finishReason: "stop" })
      })

    const result = await generateCompleteText(config, [{ role: "user", content: "正文" }], {
      onReasoningToken: (value) => thoughts.push(value),
      onRetry: (value) => retries.push(value),
    }, stream)

    expect(thoughts).toEqual(["本次思考"])
    expect(retries).toHaveLength(1)
    expect(retries[0]).toContain("保持思考设置")
    expect(result.text).toBe("恢复后的正文")
  })

  it("连续空流不会被当成成功，有限重试后说明没有正文可保存", async () => {
    const stream = vi.fn<typeof streamChat>(async (_config, _messages, callbacks) => callbacks.onDone())

    await expect(generateCompleteText(config, [{ role: "user", content: "正文" }], {}, stream))
      .rejects.toThrow("连续两次未返回有效内容")
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it("用户停止后即使底层正常结束也不能接受结果或自动重试", async () => {
    const controller = new AbortController()
    const stream = vi.fn<typeof streamChat>(async (_config, _messages, callbacks) => {
      callbacks.onToken("已输出的一段正文")
      controller.abort()
      callbacks.onDone({ finishReason: "stop" })
    })

    await expect(generateCompleteText(config, [{ role: "user", content: "正文" }], {
      signal: controller.signal,
    }, stream)).rejects.toThrow("已停止生成")
    expect(stream).toHaveBeenCalledOnce()
  })

  it.each(["回调", "抛错", "内联"])("只有思考无正文时增加输出余量重试，保留模型和 high 档位并继续分段正文（%s）", async (delivery) => {
    const highConfig: LlmConfig = { ...config, reasoning: { mode: "high" } }
    const messages = [{ role: "user" as const, content: "输出两段 Markdown 正文，不要求全文 JSON。" }]
    const stream = vi.fn<typeof streamChat>()
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        if (delivery === "内联") {
          callbacks.onToken("<think>只有思考，不是正文</think>")
          callbacks.onDone({ finishReason: "length" })
          return
        }
        callbacks.onReasoningToken?.("只有思考，不是正文")
        const error = new ReasoningOnlyResponseError({
          reasoningChars: 15861, finishReason: "length", outputBudget: 16384,
        })
        if (delivery === "抛错") throw error
        callbacks.onError(error)
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("第一段。\n\n")
        callbacks.onDone({ finishReason: "length" })
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("第二段。")
        callbacks.onDone({ finishReason: "stop" })
      })

    const result = await generateCompleteText(highConfig, messages, { maxOutputTokens: 16384 }, stream)

    expect(result.text).toBe("第一段。\n\n第二段。")
    expect(result.requestCount).toBe(3)
    expect(result.outputBudget).toBe(32768)
    expect(stream.mock.calls.map((call) => call[4]?.max_tokens)).toEqual([16384, 32768, 32768])
    expect(stream.mock.calls.every((call) => call[0] === highConfig && call[4]?.reasoning?.mode === "high")).toBe(true)
    expect(stream.mock.calls[1]?.[1]).toEqual(messages)
    expect(result.text).not.toContain("只有思考")
  })

  it("输出额度截断时继续请求，保留第一段并交付完整 Markdown，不要求全文 JSON", async () => {
    const stream = vi.fn<typeof streamChat>()
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("第一段。\n\n")
        callbacks.onDone({ finishReason: "length" })
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("第二段。")
        callbacks.onDone({ finishReason: "stop" })
      })
    const result = await generateCompleteText(config, [{ role: "user", content: "写两段正文。" }], {}, stream)

    expect(result.text).toBe("第一段。\n\n第二段。")
    expect(result.requestCount).toBe(2)
    expect(stream.mock.calls.every((call) => call[4]?.reasoning?.mode === "auto")).toBe(true)
  })
})
