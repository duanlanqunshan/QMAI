import { afterEach, describe, expect, it, vi } from "vitest"
import { streamChat } from "./llm-client"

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
afterEach(() => { vi.useRealTimers(); httpFetch.mockReset() })

describe("流式请求生命周期", () => {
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
})
