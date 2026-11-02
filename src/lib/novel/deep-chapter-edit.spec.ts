import { describe, expect, it, vi } from "vitest"
import { runDeepChapterEdit } from "./deep-chapter-edit"

const llmConfig = {
  provider: "openai" as const,
  apiKey: "test",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

/**
 * 创建一个永不主动 settle 的 promise，但会监听 AbortSignal；
 * 一旦 signal 被中止，就抛出 AbortError，模拟真实 collectText/streamChat 的 abort 行为。
 * 用于测试超时 + 用户取消场景，避免 mock 永远 pending 导致测试挂死。
 *
 * message 与 http-stream-client.ts 抛出的 DOMException("The user aborted a request.", "AbortError")
 * 保持一致，确保任何依赖 message 的代码也走真实路径。
 */
function pendingUntilAborted<T = string>(signal?: AbortSignal): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    if (!signal) return // 无 signal 时保持 pending，由测试逻辑控制时序
    if (signal.aborted) {
      reject(new Error("The user aborted a request."))
      return
    }
    signal.addEventListener("abort", () => {
      reject(new Error("The user aborted a request."))
    }, { once: true })
  })
}

describe("runDeepChapterEdit", () => {
  it("analyzes the request, applies exact patches, and returns changed chapters", async () => {
    const responses = [
      "只修改第1章的对白，不触碰其他内容。",
      "【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE",
    ]
    const collectText = vi.fn(async () => responses.shift() ?? "")

    const result = await runDeepChapterEdit({
      userRequest: "把旧对白改得有力",
      chapters: [{ chapterNumber: 1, content: "开头\n旧对白\n结尾" }],
      llmConfig,
    }, undefined, { collectText })

    expect(collectText).toHaveBeenCalledTimes(2)
    expect(result.analysis).toContain("只修改第1章")
    expect(result.chapters).toEqual([{
      chapterNumber: 1,
      content: "开头\n新对白\n结尾",
    }])
  })

  it("degrades to rewriteMode when no valid patches but model outputs full content", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce("# 第1章 全新版本\n\n".padEnd(120, "这是重写后的完整章节正文内容。"))

    const result = await runDeepChapterEdit({
      userRequest: "整章优化",
      chapters: [{ chapterNumber: 1, content: "原文" }],
      llmConfig,
    }, undefined, { collectText })

    expect(result.rewriteMode).toBe(true)
    expect(result.chapters).toHaveLength(1)
    expect(result.chapters[0].content).toContain("重写后的完整章节正文内容")
  })

  it("adds the chapter outline title when a full rewrite omits its heading", async () => {
    const rewrittenBody = "这是模型输出的完整章节正文。".repeat(20)
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce(`【整章重写】\n${rewrittenBody}`)

    const result = await runDeepChapterEdit({
      userRequest: "整章重写",
      chapters: [{ chapterNumber: 3, title: "第3章 风雪夜归人", content: "原文".repeat(100) }],
      llmConfig,
    }, undefined, { collectText })

    expect(result.rewriteMode).toBe(true)
    expect(result.chapters[0].content).toMatch(/^# 第3章 风雪夜归人\n\n/)
    expect(collectText.mock.calls[1]?.[1]?.[0]?.content).toContain("第3章标题：第3章 风雪夜归人")
  })

  it("rejects when model output is too short to be a valid patch or rewrite", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce("?")

    await expect(runDeepChapterEdit({
      userRequest: "润色",
      chapters: [{ chapterNumber: 1, content: "原文" }],
      llmConfig,
    }, undefined, { collectText })).rejects.toThrow("深度编辑没有返回有效的局部修改或整章重写内容")
  })

  it("returns only chapters that received patches in a multi-chapter edit", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("只修改第1章，第2章保持不变。")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")

    const result = await runDeepChapterEdit({
      userRequest: "只增强第一章对白",
      chapters: [
        { chapterNumber: 1, content: "旧对白" },
        { chapterNumber: 2, content: "无需修改" },
      ],
      llmConfig,
    }, undefined, { collectText })

    expect(result.chapters).toEqual([{ chapterNumber: 1, content: "新对白" }])
  })

  it("rejects patches that do not target any requested chapter", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改第1章对白。")
      .mockResolvedValueOnce("【第2章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")

    await expect(runDeepChapterEdit({
      userRequest: "修改第1章对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, { collectText })).rejects.toThrow("没有命中本次待修改章节")
  })

  it("uses low reasoning for analysis and disables reasoning for patch generation", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改第1章对白。")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")

    await runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, { collectText })

    expect(collectText.mock.calls[0]?.[3]).toEqual({ reasoning: { mode: "low" }, max_tokens: 16384 })
    expect(collectText.mock.calls[1]?.[3]).toEqual({ reasoning: { mode: "off" }, max_tokens: 16384 })
  })

  it("retries a reasoning-only analysis response once with reasoning disabled", async () => {
    const collectText = vi.fn()
      .mockRejectedValueOnce(new Error("Model produced 6,299 characters of reasoning / chain-of-thought, but no actual response content."))
      .mockResolvedValueOnce("修改第1章对白。")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")

    const result = await runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, { collectText })

    expect(result.chapters[0]?.content).toBe("新对白")
    expect(collectText).toHaveBeenCalledTimes(3)
    expect(collectText.mock.calls[1]?.[3]).toEqual({ reasoning: { mode: "off" }, max_tokens: 16384 })
  })

  it("stops before patch generation when analysis times out", async () => {
    vi.useFakeTimers()
    try {
      const collectText = vi.fn((_c: any, _m: any, signal?: AbortSignal) => pendingUntilAborted(signal))
      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, { collectText })

      const assertion = expect(pending).rejects.toThrow("分析阶段")
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      await assertion
      expect(collectText).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("does not write back when patch generation times out", async () => {
    vi.useFakeTimers()
    try {
      const collectText = vi.fn()
        .mockResolvedValueOnce("修改第1章对白。")
        .mockImplementationOnce((_c: any, _m: any, signal?: AbortSignal) => pendingUntilAborted(signal))
      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, { collectText })

      const assertion = expect(pending).rejects.toThrow("补丁阶段")
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      await assertion
      expect(collectText).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("does not retry after the user aborts the request", async () => {
    const controller = new AbortController()
    controller.abort()
    const collectText = vi.fn().mockRejectedValue(new Error("用户已取消"))

    await expect(runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, controller.signal, { collectText })).rejects.toThrow()
    expect(collectText).not.toHaveBeenCalled()
  })

  it("returns a Chinese error when the reasoning-only retry also fails", async () => {
    const reasoningOnlyError = new Error("Model produced 6,299 characters of reasoning / chain-of-thought, but no actual response content.")
    const collectText = vi.fn().mockRejectedValue(reasoningOnlyError)

    await expect(runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, { collectText })).rejects.toThrow("只返回了思考过程")
    expect(collectText).toHaveBeenCalledTimes(2)
  })

  it("stops promptly when the user aborts an in-flight request", async () => {
    const controller = new AbortController()
    const collectText = vi.fn((_c: any, _m: any, signal?: AbortSignal) => pendingUntilAborted(signal))
    const pending = runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, controller.signal, { collectText })

    controller.abort()

    await expect(pending).rejects.toThrow("已取消")
    expect(collectText).toHaveBeenCalledTimes(1)
  })

  // —— 透明化：阶段进度回传 ——
  it("emits stage-start and stage-end status callbacks for each stage", async () => {
    const events: { stage: string; event: string; detail?: string }[] = []
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改第1章对白。")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")

    await runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, {
      collectText,
      onStage: (status) => events.push(status),
    })

    expect(events.find((e) => e.stage === "analysis" && e.event === "start")).toBeDefined()
    expect(events.find((e) => e.stage === "analysis" && e.event === "end")).toBeDefined()
    expect(events.find((e) => e.stage === "patch" && e.event === "start")).toBeDefined()
    expect(events.find((e) => e.stage === "patch" && e.event === "end")).toBeDefined()
  })

  // —— 透明化：推理 token 透出（仅 streamChat 依赖时）——
  it("forwards reasoning tokens via onReasoningToken when streamChat dep is provided", async () => {
    const reasoningTokens: string[] = []
    const contentTokens: string[] = []
    let callCount = 0
    const streamChatDep = vi.fn(async (_config, _messages, callbacks) => {
      callCount += 1
      if (callCount === 1) {
        // 分析阶段
        callbacks.onReasoningToken?.("正在分析第1章…")
        callbacks.onReasoningToken?.("锁定对白段落…")
        callbacks.onToken("修改第1章对白。")
      } else {
        // 补丁阶段
        callbacks.onToken("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")
      }
      callbacks.onDone()
    })

    const collectText = vi.fn()

    await runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, {
      collectText,
      streamChat: streamChatDep,
      onReasoningToken: (token) => reasoningTokens.push(token),
      onToken: (token) => contentTokens.push(token),
    })

    expect(streamChatDep).toHaveBeenCalled()
    expect(collectText).not.toHaveBeenCalled()
    expect(reasoningTokens).toContain("正在分析第1章…")
    expect(reasoningTokens).toContain("锁定对白段落…")
    expect(contentTokens).toContain("修改第1章对白。")
  })

  // —— 透明化：超时分类（连接但无响应 vs 思考超时 vs 未完成）——
  it("classifies timeout as no-response when zero tokens received", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      const collectText = vi.fn((_c: any, _m: any, signal?: AbortSignal) => pendingUntilAborted(signal))
      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        collectText,
        onStage: (status) => events.push(status),
      })

      const assertion = expect(pending).rejects.toThrow("已连接")
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("未收到任何响应")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("classifies timeout as reasoning-stuck when reasoning tokens received but no content", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, signal?: AbortSignal) => {
        callbacks.onReasoningToken?.("思考中…".repeat(300))
        // 不再 call onToken / onDone；signal abort 时通过 reject 结束，模拟真实 streamChat 行为
        return pendingUntilAborted<void>(signal)
      })

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        streamChat: streamChatDep,
        onStage: (status) => events.push(status),
      })

      const assertion = expect(pending).rejects.toThrow("思考")
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("思考阶段耗时过长")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("classifies timeout as partial-content when some content arrived but stage did not finish", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, signal?: AbortSignal) => {
        callbacks.onToken("部分内容…")
        return pendingUntilAborted<void>(signal)
      })

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        streamChat: streamChatDep,
        onStage: (status) => events.push(status),
      })

      const assertion = expect(pending).rejects.toThrow("未在时限内完成")
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("已开始输出但未在")
      expect(timeoutEvent?.detail).toContain("分钟时限内完成")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("classifies connection failure distinctly from timeout", async () => {
    const events: { stage: string; event: string; detail?: string }[] = []
    const collectText = vi.fn().mockRejectedValue(new Error("Connection lost during streaming. Try again."))

    await expect(runDeepChapterEdit({
      userRequest: "修改对白",
      chapters: [{ chapterNumber: 1, content: "旧对白" }],
      llmConfig,
    }, undefined, {
      collectText,
      onStage: (status) => events.push(status),
    })).rejects.toThrow("无法连接")

    const errorEvent = events.find((e) => e.event === "error")
    expect(errorEvent?.detail).toContain("无法连接到模型服务")
  })

  // —— 超时常量调整：分析阶段 6 分钟，补丁阶段 5 分钟 ——
  it("uses 6-minute analysis timeout and 5-minute patch timeout", async () => {
    vi.useFakeTimers()
    try {
      const collectText = vi.fn((_c: any, _m: any, signal?: AbortSignal) => pendingUntilAborted(signal))
      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, { collectText })

      // 跑 5 分 50 秒 —— 小于 6 分钟，应该还在等待
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 50 * 1000)
      // 不应该 reject
      expect(collectText).toHaveBeenCalledTimes(1)

      // 先挂 expect handler，再 advance time，避免 promise reject 时 handler 未挂导致
      // Node 检测到 unhandledRejection / PromiseRejectionHandledWarning 噪声。
      const assertion = expect(pending).rejects.toThrow("6分钟")
      await vi.advanceTimersByTimeAsync(20 * 1000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  }, 30000)
})
