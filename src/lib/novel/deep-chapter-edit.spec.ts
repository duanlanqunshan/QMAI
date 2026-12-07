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
    // 标准格式补丁走原有的确认写回流程，不受 loose 容错方向影响
    expect(result.rewriteMode).toBe(false)
  })

  it("畸形格式补丁合成完整章节，走整章确认而非自动写回", async () => {
    const originalChapter = "开头\n\n　　“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”\n\n　　“城西有的是白石粉。”他说，“风刮上去的。”\n\n结尾"
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce(`【第2章】

<<<<<<< SEARCH

　　“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”

=======

　　“不知道？七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？”

REPLACE

【第2章】

<<<<<<< SEARCH

　　“城西有的是白石粉。”他说，“风刮上去的。”

=======

　　“城西有的是白石粉。”她说，“风刮上去的。”

REPLACE`)

    const result = await runDeepChapterEdit({
      userRequest: "按审稿建议改第2章",
      chapters: [{ chapterNumber: 2, content: originalChapter }],
      llmConfig,
    }, undefined, { collectText })

    // 合成完整章节：这 2 处已精确应用，其余原样保留
    expect(result.chapters).toHaveLength(1)
    expect(result.chapters[0].content).toContain("七张回签，八具尸")
    expect(result.chapters[0].content).toContain("她说，“风刮上去的。”")
    expect(result.chapters[0].content).toContain("开头")
    expect(result.chapters[0].content).toContain("结尾")
    // 走「展示全文 + 保存为章节」确认，不自动写回
    expect(result.rewriteMode).toBe(true)
  })

  it("目标章节与补丁章号不一致时报错适合暴露而非静默失败", () => {
    // 用户实测：请求无明确章号，目标解析成第1章；模型补丁却是【第2章】。
    // 当前行为：chapters.length===0 抛「没有命中本次待修改章节」。
    // 该错误文案本身即可定位问题，这里锁定它，便于后续把章号差异透出给用户。
    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce("【第2章】\n<<<<<<< SEARCH\n旧\n=======\n新\n>>>>>>> REPLACE")

    const pending = runDeepChapterEdit({
      userRequest: "按照建议修改开篇",
      chapters: [{ chapterNumber: 1, content: "旧" }],
      llmConfig,
    }, undefined, { collectText })

    // 说人话：明确告诉用户内容指向第2章、但选中的是第1章
    void expect(pending).rejects.toThrow(/指向第2章.*选中的是第1章/)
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
    }, undefined, { collectText })).rejects.toThrow(/指向第2章.*选中的是第1章/)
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

  it("retries a reasoning-only analysis response once with unchanged reasoning and more output room", async () => {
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
    expect(collectText.mock.calls[1]?.[3]).toEqual({ reasoning: { mode: "low" }, max_tokens: 32768 })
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
      // collectText 路径无法观测 token 活动，只能用阶段总时长上限（20 分钟）兜底
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000)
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
      // 补丁阶段总时长上限 25 分钟（停滞检测只对 streamChat 路径生效）
      await vi.advanceTimersByTimeAsync(25 * 60 * 1000)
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
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000)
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
      // 分析阶段停滞阈值 150 秒：思考停住（不再有新 token）才中止
      await vi.advanceTimersByTimeAsync(200 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("没有新输出")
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

      const assertion = expect(pending).rejects.toThrow("挂起")
      // 正文输出后停滞 150 秒 → 判定挂起
      await vi.advanceTimersByTimeAsync(200 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("已输出")
      expect(timeoutEvent?.detail).toContain("没有新内容")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("模型输出畸形 SEARCH/REPLACE 时仍能命中章节并写回（用户实测格式）", async () => {
    const collectText = vi.fn()
      .mockResolvedValueOnce("按建议改第2章两处。")
      .mockResolvedValueOnce(`【第2章】
<<<<<<< SEARCH“白灰墙后是个废料场”他说，“天亮我带你们看。”
“白灰墙后是个废料场”她说，“天亮我带你们看。”
REPLACE`)

    const result = await runDeepChapterEdit({
      userRequest: "统一阿苇人称",
      chapters: [{ chapterNumber: 2, content: "开头\n“白灰墙后是个废料场”他说，“天亮我带你们看。”\n结尾" }],
      llmConfig,
    }, undefined, { collectText })

    expect(result.chapters).toEqual([{
      chapterNumber: 2,
      content: "开头\n“白灰墙后是个废料场”她说，“天亮我带你们看。”\n结尾",
    }])
  })

  it("补丁阶段遇到 Connection lost 会自动退避重试，成功则照常应用补丁", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      let call = 0
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, _signal?: AbortSignal) => {
        call += 1
        if (call === 1) {
          // 分析阶段：输出用户截图中那段「仅改第2章两处…」修改计划
          callbacks.onToken("仅改第2章两处、其余不动：①开篇阿苇质问段改为七张回签八具尸；②统一阿苇人称为她。")
          callbacks.onDone()
          return
        }
        if (call === 2) {
          // 补丁阶段第一次：传输层断连（用户实测错误）
          callbacks.onError(new Error("Connection lost during streaming. Try again."))
          return
        }
        // 重试成功：输出合法 SEARCH/REPLACE 补丁
        callbacks.onToken("【第2章】\n<<<<<<< SEARCH\n不知道？七具尸里有你一个会喘气的，你跟我说不知道？\n=======\n七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？\n>>>>>>> REPLACE")
        callbacks.onDone()
      })

      const pending = runDeepChapterEdit({
        userRequest: "按审稿建议改第2章两处口径与人称",
        chapters: [{ chapterNumber: 2, content: "开头\n不知道？七具尸里有你一个会喘气的，你跟我说不知道？\n结尾" }],
        llmConfig,
      }, undefined, {
        streamChat: streamChatDep,
        onStage: (status) => events.push(status),
      })

      await vi.advanceTimersByTimeAsync(2100)
      const result = await pending

      expect(call).toBe(3)
      expect(result.chapters[0].content).toContain("七张回签，八具尸")
      const retry = events.find((e) => e.stage === "patch" && e.event === "retry")
      expect(retry?.detail).toContain("连接中断")
      expect(retry?.detail).toContain("自动重试")
    } finally {
      vi.useRealTimers()
    }
  })

  it("重试结束后移除外部 signal 上的 abort 监听，避免逐次残留", async () => {
    const controller = new AbortController()
    let removed = 0
    const originalAdd = controller.signal.addEventListener.bind(controller.signal)
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal)
    const addSpy = vi.spyOn(controller.signal, "addEventListener").mockImplementation((...args) => {
      originalAdd(...(args as Parameters<typeof originalAdd>))
    })
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener").mockImplementation((...args) => {
      removed += 1
      originalRemove(...(args as Parameters<typeof originalRemove>))
    })

    const collectText = vi.fn()
      .mockResolvedValueOnce("修改计划")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧\n=======\n新\n>>>>>>> REPLACE")

    await runDeepChapterEdit({
      userRequest: "改对白",
      chapters: [{ chapterNumber: 1, content: "旧" }],
      llmConfig,
    }, controller.signal, { collectText })

    // 合并 signal 时挂在外部 signal 上的监听必须随阶段 cleanup 移除
    expect(addSpy).toHaveBeenCalled()
    expect(removeSpy).toHaveBeenCalled()
    expect(removed).toBeGreaterThanOrEqual(1)
    addSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it("classifies connection failure distinctly from timeout", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      const collectText = vi.fn().mockRejectedValue(new Error("Connection lost during streaming. Try again."))

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        collectText,
        onStage: (status) => events.push(status),
      })
      const assertion = expect(pending).rejects.toThrow("无法连接")
      await vi.advanceTimersByTimeAsync(7000)
      await assertion

      // 断连最多 3 次尝试，最终仍失败时保留中文诊断
      expect(collectText).toHaveBeenCalledTimes(3)
      const errorEvent = events.find((e) => e.event === "error")
      expect(errorEvent?.detail).toContain("无法连接到模型服务")
      expect(events.some((e) => e.event === "retry" && e.detail?.includes("自动重试"))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  // —— 2026-11-19：超时语义从「总时长硬切」改为「停滞检测 + 宽松总上限」——
  it("keeps waiting while the model is still thinking (no 5-minute hard cutoff)", async () => {
    vi.useFakeTimers()
    try {
      let callIndex = 0
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, signal?: AbortSignal) => {
        callIndex += 1
        if (callIndex === 1) {
          // 分析阶段：直接给出修改计划
          callbacks.onToken("修改第1章对白。")
          callbacks.onDone()
          return
        }
        // 补丁阶段：先持续思考 8 分钟（旧实现 5 分钟就会被砍），再一次性输出补丁
        await new Promise<void>((resolve, reject) => {
          const startedAt = Date.now()
          const timer = setInterval(() => {
            callbacks.onReasoningToken("继续思考中…")
            if (Date.now() - startedAt >= 8 * 60 * 1000) {
              clearInterval(timer)
              callbacks.onToken("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")
              callbacks.onDone()
              resolve()
            }
          }, 20_000)
          signal?.addEventListener("abort", () => {
            clearInterval(timer)
            reject(new Error("The user aborted a request."))
          }, { once: true })
        })
      })

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, { streamChat: streamChatDep, collectText: vi.fn() })

      // 推进 9 分钟：超过旧 5 分钟硬上限，但因为一直有思考 token，不应被中止
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
      const result = await pending
      expect(result.chapters[0]?.content).toContain("新对白")
    } finally {
      vi.useRealTimers()
    }
  }, 60000)

  it("aborts a stage whose thinking stops producing tokens (stall, not long-think)", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      let callIndex = 0
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, signal?: AbortSignal) => {
        callIndex += 1
        if (callIndex === 1) {
          callbacks.onToken("修改第1章对白。")
          callbacks.onDone()
          return
        }
        // 补丁阶段：思考一段后彻底静默（真挂起）
        callbacks.onReasoningToken("思考中…".repeat(200))
        return pendingUntilAborted<void>(signal)
      })

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        streamChat: streamChatDep,
        collectText: vi.fn(),
        onStage: (status) => events.push(status),
      })

      const assertion = expect(pending).rejects.toThrow("停住")
      // 补丁阶段停滞阈值 180 秒
      await vi.advanceTimersByTimeAsync(200 * 1000)
      await assertion
      const timeoutEvent = events.find((e) => e.stage === "patch" && e.event === "timeout")
      expect(timeoutEvent?.detail).toContain("思考到")
      expect(timeoutEvent?.detail).toContain("没有新输出")
      // 明确区分「思考停住」与「思考过久」，避免误导用户
      expect(timeoutEvent?.detail).toContain("非思考过久")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

  it("broadcasts progress while the model keeps thinking in a long wait", async () => {
    vi.useFakeTimers()
    try {
      const events: { stage: string; event: string; detail?: string }[] = []
      let callIndex = 0
      const streamChatDep = vi.fn(async (_config, _messages, callbacks, signal?: AbortSignal) => {
        callIndex += 1
        if (callIndex === 1) {
          callbacks.onToken("修改第1章对白。")
          callbacks.onDone()
          return
        }
        await new Promise<void>((resolve, reject) => {
          const startedAt = Date.now()
          const timer = setInterval(() => {
            callbacks.onReasoningToken("思考…")
            if (Date.now() - startedAt >= 2 * 60 * 1000) {
              clearInterval(timer)
              callbacks.onToken("【第1章】\n<<<<<<< SEARCH\n旧对白\n=======\n新对白\n>>>>>>> REPLACE")
              callbacks.onDone()
              resolve()
            }
          }, 15_000)
          signal?.addEventListener("abort", () => {
            clearInterval(timer)
            reject(new Error("The user aborted a request."))
          }, { once: true })
        })
      })

      const pending = runDeepChapterEdit({
        userRequest: "修改对白",
        chapters: [{ chapterNumber: 1, content: "旧对白" }],
        llmConfig,
      }, undefined, {
        streamChat: streamChatDep,
        collectText: vi.fn(),
        onStage: (status) => events.push(status),
      })

      await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
      await pending
      const progress = events.find((e) => e.stage === "patch" && e.event === "progress")
      expect(progress).toBeDefined()
      expect(progress?.detail).toContain("仍在思考")
    } finally {
      vi.useRealTimers()
    }
  }, 30000)
})
