// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { useChatStore } from "@/stores/chat-store"
import type { DeepChapterGenerationCallbacks, DeepChapterGenerationInput } from "@/lib/novel/deep-chapter-generation"
import { ChatPanel } from "./chat-panel"
import { appendContinueUnfinishedDeepChapterContext } from "./chat-resume"
import { ReasoningOnlyResponseError } from "@/lib/llm-errors"

const { runDeep, stream, write } = vi.hoisted(() => ({ runDeep: vi.fn(), stream: vi.fn(), write: vi.fn() }))
vi.mock("@/lib/novel/deep-chapter-generation", () => ({ runDeepChapterGeneration: runDeep }))
vi.mock("@/lib/llm-client", async (original) => ({ ...await original<typeof import("@/lib/llm-client")>(), streamChat: stream }))
vi.mock("@/lib/settings-model-list", async (original) => ({
  ...await original<typeof import("@/lib/settings-model-list")>(),
  fetchLlmModelList: async () => ({ models: [] }),
}))
vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(),
  readFile: async () => "",
  listDirectory: async () => [],
  fileExists: async () => false,
  writeFile: write,
}))
vi.mock("./chat-input", () => ({ ChatInput: () => null }))
vi.mock("./chat-shared", async (original) => ({ ...await original<typeof import("./chat-shared")>(), useSourceFiles: () => {} }))
vi.mock("@/lib/novel/context-engine", async (original) => ({
  ...await original<typeof import("@/lib/novel/context-engine")>(),
  buildContextPack: async () => ({ outline: "", task: "生成第1章" }),
  contextPackToPromptWithReport: () => ({ prompt: "原始章节资料", items: [], missing: [], taskGoalMissing: false }),
}))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
let wikiBefore: ReturnType<typeof useWikiStore.getState>
let chatBefore: ReturnType<typeof useChatStore.getState>

beforeEach(() => {
  vi.clearAllMocks()
  wikiBefore = useWikiStore.getState()
  chatBefore = useChatStore.getState()
  useWikiStore.setState({
    project: { id: "resume-project", name: "恢复测试", path: "E:/Novel" },
    novelMode: true,
    llmConfig: { provider: "custom", apiKey: "test", model: "test-model", customEndpoint: "https://example.test/v1", ollamaUrl: "", maxContextSize: 128000 },
  })
  useChatStore.setState({
    activeConversationId: "resume-test",
    conversations: [{ id: "resume-test", title: "恢复测试", createdAt: 0, updatedAt: 0, deAiMode: false }],
    messages: [], isStreaming: false, streamingContent: "",
  })
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  stream.mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken("旧单次调用路径")
    callbacks.onDone({ finishReason: "stop" })
  })
  runDeep.mockImplementation(async (input: DeepChapterGenerationInput, callbacks: DeepChapterGenerationCallbacks) => {
    callbacks.onFinalContent?.("# 第1章\n\n恢复后的真实正文。")
    return { finalContent: "恢复后的真实正文。", taskBrief: input.resumeCheckpoint?.taskBrief || "新任务书", draftContent: "正文", reviewResults: [], revised: false }
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useWikiStore.setState(wikiBefore)
  useChatStore.setState(chatBefore)
})

describe("继续未完成按钮的实际恢复入口", () => {
  it("无项目的兼容恢复也显式设置额度并保持 auto 档位，思考-only 后有限恢复", async () => {
    useWikiStore.setState({ project: null })
    const failure = appendContinueUnfinishedDeepChapterContext(
      "<think>未完成思考</think>\n出错：继续未完成失败：未返回正文",
      { originalRequest: "生成第1章", resumeContext: "未完成思考" },
    )
    useChatStore.setState({ messages: [
      { id: "user", role: "user", content: "生成第1章", conversationId: "resume-test", timestamp: 0 },
      { id: "assistant", role: "assistant", content: failure, conversationId: "resume-test", timestamp: 1 },
    ] })
    stream.mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onReasoningToken?.("只有思考，不能当正文")
      callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 15861, finishReason: "length", outputBudget: 16384 }))
    }).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken("兼容恢复后的真实正文")
      callbacks.onDone({ finishReason: "stop" })
    })
    await act(async () => root.render(<ChatPanel />))
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === "继续未完成")

    await act(async () => {
      button!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2))
    })

    expect(stream.mock.calls.map((call) => call[4]?.max_tokens)).toEqual([12000, 32768])
    expect(stream.mock.calls.every((call) => call[4]?.reasoning?.mode === "auto")).toBe(true)
    expect(runDeep).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(useChatStore.getState().getActiveMessages().slice(-1)[0]?.content).toContain("兼容恢复后的真实正文")
  })

  it("没有阶段快照时也使用分阶段恢复管线，而不是无输出额度的单次模型调用", async () => {
    const failure = appendContinueUnfinishedDeepChapterContext(
      "<think>只有失败思考，没有正文</think>\n已完成阶段：暂无可恢复的阶段产物。\n出错：继续未完成失败：未返回正文",
      { originalRequest: "生成第1章", resumeContext: "只有失败思考，没有正文" },
    )
    useChatStore.setState({ messages: [
      { id: "user", role: "user", content: "生成第1章", conversationId: "resume-test", timestamp: 0 },
      { id: "assistant", role: "assistant", content: failure, conversationId: "resume-test", timestamp: 1 },
    ] })
    await act(async () => root.render(<ChatPanel />))
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === "继续未完成")
    expect(button).toBeDefined()

    await act(async () => {
      button!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await vi.waitFor(() => expect(runDeep).toHaveBeenCalledOnce())
    })

    expect(runDeep.mock.calls[0]?.[0]).toMatchObject({ userRequest: "生成第1章", chapterNumber: 1, resumeCheckpoint: undefined })
    expect(stream).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(useChatStore.getState().getActiveMessages().slice(-1)[0]?.content).toContain("恢复后的真实正文")
  })
})
