import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_FIRST_TOKEN_TIMEOUT_MS, streamChat } from "./llm-client"

const { httpFetch } = vi.hoisted(() => ({ httpFetch: vi.fn() }))
vi.mock("./tauri-fetch", () => ({
  getHttpFetch: async () => httpFetch,
  isFetchNetworkError: () => false,
}))
vi.mock("./local-cli-config", () => ({ resolveRuntimeLocalCliConfig: async (config: unknown) => config }))

const config = {
  provider: "openai" as const, apiKey: "test", model: "test-model", ollamaUrl: "",
  customEndpoint: "", maxContextSize: 128000,
}
function response(text: string): Response {
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n`)
  const split = bytes.findIndex((byte) => byte >= 128) + 1
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split || bytes.length))
      if (split) controller.enqueue(bytes.slice(split))
      controller.close()
    },
  }))
}
/**
 * 模拟"连接已建立但服务端迟迟不吐内容"的流：流保持打开，只有在传入 signal
 * abort 时才抛 AbortError（真实 fetch 的 body 读取行为）。
 */
function hangingResponse(init?: RequestInit): Response {
  return new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => {
        controller.error(new DOMException("Aborted", "AbortError"))
      })
    },
  }))
}
afterEach(() => { vi.useRealTimers(); httpFetch.mockReset() })

describe("流式请求生命周期", () => {
  it("思考结束但无正文时返回中文诊断并保留截断信号和实际输出额度", async () => {
    httpFetch.mockResolvedValue(new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "思".repeat(15861) }, finish_reason: null }] })}`,
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
      "data: [DONE]",
      "",
    ].join("\n")))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(config, [], { onToken, onDone, onError }, undefined, {
      max_tokens: 16384,
      reasoning: { mode: "high" },
    })

    expect(onToken).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      code: "reasoning_only",
      finishReason: "length",
      reasoningChars: 15861,
      outputBudget: 16384,
    })
    expect(onError.mock.calls[0]?.[0].message).toContain("未返回正文")
  })

  it("HTTP错误后也释放超时资源", async () => {
    vi.useFakeTimers()
    httpFetch.mockResolvedValue(new Response("请求被拒绝", { status: 400 }))
    const onError = vi.fn()
    await streamChat(config, [], { onToken: vi.fn(), onDone: vi.fn(), onError })
    expect(onError).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
  it("末尾没有换行也保留模型的截断信号", async () => {
    httpFetch.mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"正文"},"finish_reason":"length"}]}'))
    const onDone = vi.fn()
    await streamChat(config, [], { onToken: vi.fn(), onDone, onError: vi.fn() })
    expect(onDone).toHaveBeenCalledWith({ finishReason: "length" })
  })
  it("启动前已取消时不发送请求", async () => {
    const controller = new AbortController()
    controller.abort()
    httpFetch.mockResolvedValue(response("不应输出"))
    const onToken = vi.fn()
    await streamChat(config, [], { onToken, onDone: vi.fn(), onError: vi.fn() }, controller.signal)
    expect(httpFetch).not.toHaveBeenCalled()
    expect(onToken).not.toHaveBeenCalled()
  })
  it("并发请求独立解码跨数据块的中文", async () => {
    httpFetch.mockResolvedValueOnce(response("甲")).mockResolvedValueOnce(response("乙"))
    const outputs = ["", ""]
    await Promise.all(outputs.map((_, index) => streamChat(config, [], {
      onToken: (token) => { outputs[index] += token }, onDone: vi.fn(), onError: vi.fn(),
    })))
    expect(outputs).toEqual(["甲", "乙"])
  })
  it("完成后清理超时定时器", async () => {
    vi.useFakeTimers()
    httpFetch.mockResolvedValue(response("正文"))
    const onError = vi.fn()
    await streamChat(config, [], { onToken: vi.fn(), onDone: vi.fn(), onError })
    expect(onError).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("首 token 超时：连接后长时间无任何内容时报明确错误（2026-11-05 NIM 慢启动场景）", async () => {
    vi.useFakeTimers()
    httpFetch.mockImplementation(async (_url: string, init?: RequestInit) => hangingResponse(init))
    const onError = vi.fn()
    const onDone = vi.fn()

    const pending = streamChat(config, [], { onToken: vi.fn(), onDone, onError })
    await vi.advanceTimersByTimeAsync(DEFAULT_FIRST_TOKEN_TIMEOUT_MS + 100)
    await pending

    expect(onError).toHaveBeenCalledOnce()
    expect(String(onError.mock.calls[0][0].message)).toContain("首字响应超时")
    expect(onDone).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("首 token 超时：收到内容后计时器被清除，不误报超时", async () => {
    vi.useFakeTimers()
    httpFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      // 先吐一个 token，随后保持打开（模拟慢速但正常的流）
      const base = response("正文")
      void init
      return base
    })
    const onError = vi.fn()
    const onToken = vi.fn()
    const pending = streamChat(config, [], { onToken, onDone: vi.fn(), onError })
    await vi.advanceTimersByTimeAsync(DEFAULT_FIRST_TOKEN_TIMEOUT_MS + 100)
    await pending

    expect(onToken).toHaveBeenCalledWith("正文")
    expect(onError).not.toHaveBeenCalled()
  })
})
