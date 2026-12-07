import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import { buildContextPack, type ContextPack } from "./context-engine"
import { buildReviewPrompt, reviewChapter, reviewChapterWithStatus, type ReviewLoadedContext } from "./review-adapter"
import { ReasoningOnlyResponseError } from "@/lib/llm-errors"

const mocks = vi.hoisted(() => ({
  streamChatMock: vi.fn(),
  searchWikiMock: vi.fn(),
  buildRetrievalGraphMock: vi.fn(),
  getRelatedNodesMock: vi.fn(),
  readFileMock: vi.fn(),
  llmConfig: {
    provider: "custom" as const,
    apiKey: "test-key",
    model: "test-review-model",
    ollamaUrl: "",
    customEndpoint: "https://example.test/v1",
    maxContextSize: 120000,
    reasoning: { mode: "auto" as const },
  },
  contextPack: {
    task: "审稿第8章",
    chapterGoal: "第8章目标：主角按照章纲进入祠堂，发现族谱被改动。",
    outline: "总大纲：主线围绕族谱秘密推进。\n第8章章纲：进入祠堂，发现族谱异常。",
    recentSummaries: ["第6章：主角得到旧钥匙。", "第7章：主角抵达村口。"],
    previousChapterEnding: "祠堂门缝里透出一线冷光。",
    characterStates: "主角谨慎，小晴仍然隐瞒她知道族谱。",
    soulDoc: "项目灵魂：悬疑、克制、现实压力。",
    characterAuras: "主角表达克制，不会突然热血喊口号。",
    cognitionStates: "主角不知道族谱已经被人换过。",
    foreshadowingStates: "旧钥匙、族谱缺页、门缝冷光都未回收。",
    timeline: "雨夜，进入祠堂前后不超过一小时。",
    terminologyGuard: "术语守卫：\"青铜钥\"必须保持原称呼，不得改写为铜钥匙。",
    relatedSettings: "祠堂位于村东，只有一扇正门。",
    canonRules: "不能提前揭露小晴真实身份。",
    characterBios: "主角：当地人，年纪不详；小晴：神秘身份，对族谱知道更多。",
    writingStyle: "短句、悬疑、画面感。",
    searchResults: "相关记忆：旧钥匙来自第6章。",
    graphSearchResults: "旧钥匙 -> 祠堂 -> 族谱缺页。",
    mustDo: "必须承接门缝冷光并推进族谱异常。",
    mustAvoid: "不能让主角凭空知道族谱被换。",
    nextChapterAdvice: "下一章继续追查族谱缺页。",
    revisionDirectives: "上一轮反馈：避免重复解释。",
  },
}))

const streamChatMock = mocks.streamChatMock
const searchWikiMock = mocks.searchWikiMock
const readFileMock = mocks.readFileMock
const llmConfig = mocks.llmConfig as LlmConfig
const contextPack = mocks.contextPack satisfies ContextPack

vi.mock("@/lib/llm-client", () => ({
  streamChat: mocks.streamChatMock,
}))

vi.mock("@/lib/search", () => ({
  searchWiki: mocks.searchWikiMock,
}))

vi.mock("@/lib/graph-relevance", () => ({
  buildRetrievalGraph: mocks.buildRetrievalGraphMock,
  getRelatedNodes: mocks.getRelatedNodesMock,
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFileMock,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => ({
      llmConfig,
      novelConfig: { reviewModel: "" },
      novelMode: true,
      dataVersion: "test",
    }),
  },
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: () => true,
}))

vi.mock("./model-resolver", () => ({
  resolveNovelModel: (config: LlmConfig) => config,
}))

vi.mock("./context-engine", () => ({
  buildContextPack: vi.fn(async () => mocks.contextPack),
  contextPackToPrompt: (pack: ContextPack) => [
    `当前任务：${pack.task}`,
    `当前章节目标：${pack.chapterGoal}`,
    `大纲要求：${pack.outline}`,
    `最近剧情摘要：${pack.recentSummaries.join(" / ")}`,
    `上一章结尾：${pack.previousChapterEnding}`,
    `当前人物状态：${pack.characterStates}`,
    `角色认知状态：${pack.cognitionStates}`,
    `当前伏笔状态：${pack.foreshadowingStates}`,
    `时间线：${pack.timeline}`,
    `术语守卫：${pack.terminologyGuard}`,
    `相关记忆检索：${pack.searchResults}`,
    `图谱检索：${pack.graphSearchResults}`,
    `修改反馈：${pack.revisionDirectives}`,
  ].join("\n"),
}))

function setupWikiSourceMocks(): void {
  searchWikiMock.mockResolvedValue([
    { path: "E:/Novel/wiki/characters/lin-du.md", title: "林渡·A-7审计官", snippet: "", titleMatch: true, score: 10, images: [] },
    { path: "E:/Novel/wiki/settings/audit-center.md", title: "审计中心·世界设定", snippet: "", titleMatch: false, score: 5, images: [] },
  ])
  mocks.getRelatedNodesMock.mockReturnValue([])
  mocks.buildRetrievalGraphMock.mockResolvedValue(new Map())
  readFileMock.mockResolvedValue("页面内容")
}

describe("review-adapter two-stage review", () => {
  beforeEach(() => {
    streamChatMock.mockReset()
    searchWikiMock.mockReset()
    readFileMock.mockReset()
    mocks.getRelatedNodesMock.mockReset()
    mocks.buildRetrievalGraphMock.mockReset()
    llmConfig.reasoning = { mode: "auto" }
    setupWikiSourceMocks()
  })

  it("builds a two-stage review prompt with all 22 dimensions (17 base + 5 aligned with six-dimension review) and context checks", () => {
    const prompt = buildReviewPrompt(contextPack, "主角直接说出族谱被换。")

    // 7阶段结构已废除
    expect(prompt).not.toContain("阶段1：审查任务识别")
    expect(prompt).not.toContain("阶段7：二次复核")
    // 17 维度全部保留
    expect(prompt).toContain("是否违背总大纲")
    expect(prompt).toContain("是否人设崩坏")
    expect(prompt).toContain("是否伏笔遗忘")
    expect(prompt).toContain("是否缺少章节钩子")
    // 与六维审查对齐的新增维度
    expect(prompt).toContain("是否爽点缺失或爽点被旁人代打/作者硬送削弱")
    expect(prompt).toContain("是否新增规则/设定缺少边界代价与触发条件")
    expect(prompt).toContain("是否节奏拖沓或场景缺目标阻力结果")
    expect(prompt).toContain("是否结尾未在高张力或强情绪点收束")
    expect(prompt).toContain("是否未留下新危机/新目标/新反转使读者失去追读动力")
    // 上下文核对项仍在
    expect(prompt).toContain("角色认知状态：主角不知道族谱已经被人换过。")
    expect(prompt).toContain("当前伏笔状态：旧钥匙、族谱缺页、门缝冷光都未回收。")
  })

  it("审稿维度包含物理连续性、数字一致性与钩子回收（2026-11-09/10）", () => {
    const prompt = buildReviewPrompt(contextPack, "主角直接说出族谱被换。")

    expect(prompt).toContain("是否人物物理状态前后矛盾")
    expect(prompt).toContain("是否数字前后不一致")
    expect(prompt).toContain("未再回应的悬念")
  })

  it("runs two-stage review (analysis high reasoning then JSON off reasoning) and returns structured results", async () => {
    llmConfig.reasoning = { mode: "off" }
    // 第 1 段：分析阶段（reasoning high）输出一段分析文本；
    // 第 2 段：JSON 阶段（reasoning off, max_tokens 8192）输出 JSON 数组。
    streamChatMock
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken("分析：主角直接说出族谱被换，与认知状态不符。")
        callbacks.onDone()
      })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken(JSON.stringify([{
          severity: "error",
          type: "cognition",
          message: "主角知道了不该知道的信息。",
          evidence: "主角直接说出族谱被换。",
          relatedMemory: "角色认知状态：主角不知道族谱已经被人换过。",
          suggestion: "改为通过族谱缺页和行为细节推断异常。",
        }]))
        callbacks.onDone()
      })

    const thinking: string[] = []
    const loadedCtxs: ReviewLoadedContext[] = []
    const results = await reviewChapter(
      "E:/Novel",
      "主角直接说出族谱被换。",
      8,
      {
        onThinking: (content) => thinking.push(content),
        onContextLoaded: (ctx) => loadedCtxs.push(ctx),
      },
    )

    // 两段式：共 2 次 streamChat 调用
    expect(streamChatMock).toHaveBeenCalledTimes(2)
    // 第 1 次分析阶段：reasoning high + 显式输出预算（防回退到协议默认 4096）
    expect(streamChatMock.mock.calls[0][4]?.reasoning?.mode).toBe("high")
    expect(streamChatMock.mock.calls[0][4]?.max_tokens).toBe(16384)
    // 第 2 次 JSON 阶段：reasoning off + max_tokens 8192
    expect(streamChatMock.mock.calls[1][4]?.reasoning?.mode).toBe("off")
    expect(streamChatMock.mock.calls[1][4]?.max_tokens).toBe(8192)
    // 无 7 阶段思考流
    expect(thinking.join("\n")).not.toContain("阶段1：审查任务识别")
    expect(thinking.join("\n")).not.toContain("阶段7：二次复核")
    // 分析阶段会把分析文本通过 onThinking 流式回写给 UI
    expect(thinking.some((s) => s.includes("分析：主角直接说出族谱被换"))).toBe(true)
    // onContextLoaded 回传 emoji 清单数据（只在分析阶段前回传一次）
    expect(loadedCtxs).toHaveLength(1)
    expect(loadedCtxs[0].chapter).toBe("审稿第8章")
    expect(loadedCtxs[0].outlineGoal).toContain("进入祠堂")
    expect(loadedCtxs[0].characters).toEqual(["主角谨慎，小晴仍然隐瞒她知道族谱。"])
    expect(loadedCtxs[0].memories).toEqual(["旧钥匙、族谱缺页、门缝冷光都未回收。"])
    // wikiSources 来自 searchWiki 返回的中文 title
    expect(loadedCtxs[0].wikiSources).toEqual(
      expect.arrayContaining(["林渡·A-7审计官", "审计中心·世界设定"]),
    )
    // 结构化审稿结果（来自第 2 段 JSON）
    expect(results).toEqual([{
      severity: "error",
      type: "cognition",
      message: "主角知道了不该知道的信息。",
      evidence: "主角直接说出族谱被换。",
      relatedMemory: "角色认知状态：主角不知道族谱已经被人换过。",
      suggestion: "改为通过族谱缺页和行为细节推断异常。",
    }])
  })

  it("审稿诊断记录模型、提示词规模、首 token 与 finishReason", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
    try {
      streamChatMock.mockImplementation(async (_config, _messages, callbacks) => {
        callbacks.onToken("[]")
        callbacks.onDone({ finishReason: "stop" })
      })

      await reviewChapterWithStatus("E:/Novel", "测试正文", 8)

      const diagnostics = debug.mock.calls.map((args) => args.join(" ")).join("\n")
      expect(diagnostics).toContain("model=%s")
      expect(diagnostics).toContain("test-review-model")
      expect(diagnostics).toContain("prompt_chars=")
      expect(diagnostics).toContain("first_token_ms=")
      expect(diagnostics).toContain("reasoning_chars=")
      expect(diagnostics).toContain("content_chars=")
      expect(diagnostics).toContain("finish_reason=%s")
      expect(diagnostics).toContain(" stop")
    } finally {
      debug.mockRestore()
    }
  })

  it("审稿 JSON 阶段思考-only 保持原设置并增加结果余量重试（2026-11-19 终稿复核超时回归）", async () => {
    streamChatMock
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        // 分析阶段：正常完成
        callbacks.onToken("分析：本章无阻断问题。")
        callbacks.onDone()
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        // JSON 阶段第 1 次：始终思考模型只返回思考（reasoning off 不被执行）
        callbacks.onReasoningToken?.("只有思考，没有 JSON")
        callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 9000, finishReason: "length", outputBudget: 8192 }))
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        // JSON 阶段重试：输出 JSON
        callbacks.onToken(JSON.stringify([{
          severity: "info", type: "style", message: "称谓建议", evidence: "正文片段", relatedMemory: "", suggestion: "统一称谓",
        }]))
        callbacks.onDone()
      })

    const thinking: string[] = []
    const status = await reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {
      onThinking: (content) => thinking.push(content),
    })

    expect(status.status).toBe("completed")
    // 分析 1 次 + JSON 2 次（首次 + 增额重试）
    expect(streamChatMock).toHaveBeenCalledTimes(3)
    expect(streamChatMock.mock.calls[1][4]?.max_tokens).toBe(8192)
    expect(streamChatMock.mock.calls[2][4]?.max_tokens).toBe(32768)
    expect(thinking.some((s) => s.includes("审稿结果生成") && s.includes("8192 → 32768"))).toBe(true)
  })

  it("审稿 JSON 阶段连续无新输出超过 3 分钟判定停滞并给出中文原因", async () => {
    vi.useFakeTimers()
    try {
      streamChatMock
        .mockImplementationOnce(async (_config, _messages, callbacks) => {
          callbacks.onToken("分析：本章无阻断问题。")
          callbacks.onDone()
        })
        .mockImplementationOnce(async (_config, _messages, _callbacks, requestSignal?: AbortSignal) => {
          // JSON 阶段：彻底静默（真挂起）
          await new Promise<void>((resolve) => {
            requestSignal?.addEventListener("abort", () => resolve(), { once: true })
          })
        })

      const pending = reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {})
      const assertion = expect(pending).resolves.toMatchObject({
        status: "failed",
        reason: expect.stringContaining("连续无新输出"),
      })
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      await assertion
      // 停滞中止：JSON 只发 1 次请求
      expect(streamChatMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("审稿 JSON 阶段持续思考超过旧 180 秒硬切仍正常完成（活动重置计时）", async () => {
    vi.useFakeTimers()
    try {
      streamChatMock.mockImplementation(async (_config, messages: Array<{ role: string; content: string }>, callbacks, requestSignal?: AbortSignal) => {
        const isJsonStage = messages.some((message) => message.content.includes("=== 阶段分析结果"))
        if (!isJsonStage) {
          callbacks.onToken("分析：本章无阻断问题。")
          callbacks.onDone()
          return
        }
        await new Promise<void>((resolve) => {
          let elapsed = 0
          const timer = setInterval(() => {
            elapsed += 60_000
            callbacks.onReasoningToken?.("持续思考 JSON 结构")
            if (elapsed >= 4 * 60_000) {
              clearInterval(timer)
              callbacks.onToken(JSON.stringify([]))
              callbacks.onDone()
              resolve()
            }
          }, 60_000)
          requestSignal?.addEventListener("abort", () => {
            clearInterval(timer)
            resolve()
          }, { once: true })
        })
      })

      const pending = reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {})
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      await expect(pending).resolves.toMatchObject({ status: "completed", issues: [] })
    } finally {
      vi.useRealTimers()
    }
  })

  it("分析阶段思考-only 保持 high 档位并增加结果余量重试（2026-11-19 MiniMax 4096 额度场景）", async () => {
    streamChatMock
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onReasoningToken?.("只有思考，没有正文")
        callbacks.onError(new ReasoningOnlyResponseError({
          reasoningChars: 11719, finishReason: "length", outputBudget: 4096,
        }))
      })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken("分析：重试后产出审稿分析。")
        callbacks.onDone()
      })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken(JSON.stringify([]))
        callbacks.onDone()
      })

    const thinking: string[] = []
    const status = await reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {
      onThinking: (content) => thinking.push(content),
    })

    expect(status.status).toBe("completed")
    // 分析阶段共 2 次请求 + JSON 阶段 1 次
    expect(streamChatMock).toHaveBeenCalledTimes(3)
    // 首次：显式预算 16384（而非默认 4096）；重试：保持 high 档位、额度增至 32768
    expect(streamChatMock.mock.calls[0][4]?.max_tokens).toBe(16384)
    expect(streamChatMock.mock.calls[1][4]?.max_tokens).toBe(32768)
    expect(streamChatMock.mock.calls[1][4]?.reasoning?.mode).toBe("high")
    expect(thinking.some((s) => s.includes("输出额度 16384 → 32768"))).toBe(true)
    expect(thinking.some((s) => s.includes("保持 high 思考档位"))).toBe(true)
  })

  it("审稿分析阶段思考持续输出超过 5 分钟不被砍（活动重置停滞计时）", async () => {
    vi.useFakeTimers()
    try {
      streamChatMock.mockImplementation(async (
        _config: LlmConfig,
        messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
        requestSignal?: AbortSignal,
      ) => {
        const isJsonStage = messages.some((message) => message.content.includes("=== 阶段分析结果"))
        if (isJsonStage) {
          callbacks.onToken(JSON.stringify([]))
          callbacks.onDone()
          return
        }
        await new Promise<void>((resolve) => {
          let elapsed = 0
          const timer = setInterval(() => {
            elapsed += 60_000
            callbacks.onReasoningToken?.("持续思考片段")
            if (elapsed >= 6 * 60_000) {
              clearInterval(timer)
              callbacks.onToken("分析：长思考后完成审稿分析。")
              callbacks.onDone()
              resolve()
            }
          }, 60_000)
          requestSignal?.addEventListener("abort", () => {
            clearInterval(timer)
            resolve()
          }, { once: true })
        })
      })

      const pending = reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {})
      await vi.advanceTimersByTimeAsync(7 * 60_000)
      const status = await pending

      expect(status.status).toBe("completed")
      expect(streamChatMock.mock.calls[0][4]?.max_tokens).toBe(16384)
    } finally {
      vi.useRealTimers()
    }
  })

  it("审稿分析遇到 Connection lost 时带退避自动重试", async () => {
    vi.useFakeTimers()
    try {
      const notes: string[] = []
      streamChatMock
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onError(new Error("Connection lost during streaming. Try again."))
        })
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onToken("[]")
          callbacks.onDone()
        })
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onToken("[]")
          callbacks.onDone()
        })

      const pending = reviewChapterWithStatus("E:/Novel", "审稿正文", 8, {
        onThinking: (note) => notes.push(note),
      })
      await vi.advanceTimersByTimeAsync(2100)
      await expect(pending).resolves.toMatchObject({ status: "completed", issues: [] })
      expect(streamChatMock).toHaveBeenCalledTimes(3)
      expect(notes.join("\n")).toContain("连接中断")
      expect(notes.join("\n")).toContain("自动重试")
    } finally {
      vi.useRealTimers()
    }
  })

  it("精简审稿遇到 Connection lost 时同样自动重试", async () => {
    vi.useFakeTimers()
    try {
      streamChatMock
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onError(new Error("完整分析中断"))
        })
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onError(new Error("Connection lost during streaming. Try again."))
        })
        .mockImplementationOnce(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
          callbacks.onToken("[]")
          callbacks.onDone()
        })

      const pending = reviewChapterWithStatus("E:/Novel", "审稿正文", 8)
      await vi.advanceTimersByTimeAsync(2100)
      await expect(pending).resolves.toMatchObject({ status: "completed", issues: [] })
      expect(streamChatMock).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("完整审稿分析停滞后降级为精简硬约束审稿，不再原样等待或直接放弃", async () => {
    vi.useFakeTimers()
    try {
      streamChatMock
        .mockImplementationOnce(async (_config, _messages, _callbacks, requestSignal?: AbortSignal) => {
          await new Promise<void>((resolve) => {
            requestSignal?.addEventListener("abort", () => resolve(), { once: true })
          })
        })
        .mockImplementationOnce(async (_config, _messages, callbacks) => {
          callbacks.onToken(JSON.stringify([]))
          callbacks.onDone()
        })

      const pending = reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {})
      await vi.advanceTimersByTimeAsync(6 * 60_000)
      await expect(pending).resolves.toMatchObject({ status: "completed", mode: "compact", issues: [] })

      expect(streamChatMock).toHaveBeenCalledTimes(2)
      expect(streamChatMock.mock.calls[0][4]?.reasoning?.mode).toBe("high")
      expect(streamChatMock.mock.calls[1][4]?.reasoning?.mode).toBe("auto")
      const compactPrompt = String(streamChatMock.mock.calls[1][1][1]?.content)
      expect(compactPrompt).toContain("精简硬约束审稿")
      expect(compactPrompt).toContain("是否人物物理状态前后矛盾")
      expect(compactPrompt).not.toContain("是否爽点缺失")
    } finally {
      vi.useRealTimers()
    }
  })

  it("精简硬约束降级最多一次请求，不再叠加思考-only 增额重试", async () => {
    streamChatMock
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onError(new Error("完整分析连接中断"))
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onReasoningToken?.("精简审稿仍只有思考")
        callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 5000, finishReason: "length", outputBudget: 8192 }))
      })

    const status = await reviewChapterWithStatus("E:/Novel", "主角直接说出族谱被换。", 8, {})

    expect(status.status).toBe("failed")
    if (status.status === "failed") {
      expect(status.reason).toContain("完整分析连接中断")
      expect(status.reason).toContain("精简")
    }
    expect(streamChatMock).toHaveBeenCalledTimes(2)
  })

  it("终稿复核使用润色差异与硬约束上下文，而不是重复完整 25 维审稿", async () => {
    vi.mocked(buildContextPack).mockClear()
    streamChatMock
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken("润色差异未发现新增设定冲突。")
        callbacks.onDone()
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken(JSON.stringify([]))
        callbacks.onDone()
      })

    const status = await reviewChapterWithStatus(
      "E:/Novel",
      "共同段落\n润色后的新表述",
      8,
      {},
      undefined,
      {
        scope: "polish-diff",
        previousContent: "共同段落\n润色前的旧表述",
        contextPack,
      },
    )

    expect(status.status).toBe("completed")
    expect(buildContextPack).not.toHaveBeenCalled()
    const analysisPrompt = String(streamChatMock.mock.calls[0][1][1]?.content)
    expect(analysisPrompt).toContain("润色前后差异")
    expect(analysisPrompt).toContain("润色前的旧表述")
    expect(analysisPrompt).toContain("润色后的新表述")
    expect(analysisPrompt).toContain("是否人物物理状态前后矛盾")
    expect(analysisPrompt).not.toContain("是否爽点缺失")
  })

  it("returns empty array when JSON stage produces no JSON bracket", async () => {
    streamChatMock
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken("分析：本章无问题。")
        callbacks.onDone()
      })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => {
        callbacks.onToken("审稿通过，无问题。")
        callbacks.onDone()
      })

    const results = await reviewChapter("E:/Novel", "测试正文", 8)

    expect(streamChatMock).toHaveBeenCalledTimes(2)
    expect(results).toEqual([])
  })

  it("distinguishes a completed clean review from an unavailable review", async () => {
    streamChatMock.mockImplementation(async (
      _config: LlmConfig,
      _messages: Array<{ role: string; content: string }>,
      callbacks: StreamCallbacks,
    ) => {
      callbacks.onToken("[]")
      callbacks.onDone()
    })

    const completed = await reviewChapterWithStatus("E:/Novel", "测试正文", 8)
    expect(completed).toEqual({ status: "completed", issues: [] })

    streamChatMock.mockReset()
    streamChatMock.mockImplementationOnce(async () => {
      throw new Error("review endpoint unavailable")
    })
    const failed = await reviewChapterWithStatus("E:/Novel", "测试正文", 8)
    expect(failed.status).toBe("failed")
    if (failed.status === "failed") expect(failed.reason).toContain("review endpoint unavailable")
  })

  it("marks malformed review output as failed instead of a clean pass", async () => {
    streamChatMock
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => { callbacks.onToken("分析完成"); callbacks.onDone() })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => { callbacks.onToken("不是 JSON"); callbacks.onDone() })

    const result = await reviewChapterWithStatus("E:/Novel", "测试正文", 8)
    expect(result.status).toBe("failed")
  })

  it("marks callback-reported stream errors as failed even when the stream promise resolves", async () => {
    streamChatMock.mockImplementationOnce(async (
      _config: LlmConfig,
      _messages: Array<{ role: string; content: string }>,
      callbacks: StreamCallbacks,
    ) => {
      callbacks.onError(new Error("stream disconnected"))
      callbacks.onDone()
    })

    const result = await reviewChapterWithStatus("E:/Novel", "测试正文", 8)
    expect(result.status).toBe("failed")
    if (result.status === "failed") expect(result.reason).toContain("stream disconnected")
  })

  it("marks JSON-stage callback errors as failed despite partial JSON output", async () => {
    streamChatMock
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => { callbacks.onToken("分析完成"); callbacks.onDone() })
      .mockImplementationOnce(async (
        _config: LlmConfig,
        _messages: Array<{ role: string; content: string }>,
        callbacks: StreamCallbacks,
      ) => { callbacks.onToken("[]"); callbacks.onError(new Error("json stream interrupted")); callbacks.onDone() })

    const result = await reviewChapterWithStatus("E:/Novel", "测试正文", 8)
    expect(result.status).toBe("failed")
    if (result.status === "failed") expect(result.reason).toContain("json stream interrupted")
  })

  it("passes the provided abort signal into both review stages", async () => {
    const controller = new AbortController()
    const receivedSignals: Array<AbortSignal | undefined> = []
    streamChatMock.mockImplementation(async (
      _config: LlmConfig,
      _messages: Array<{ role: string; content: string }>,
      callbacks: StreamCallbacks,
      signal?: AbortSignal,
    ) => {
      receivedSignals.push(signal)
      callbacks.onToken("[]")
      callbacks.onDone()
    })

    await reviewChapter(
      "E:/Novel",
      "测试正文",
      8,
      undefined,
      controller.signal,
    )

    expect(streamChatMock).toHaveBeenCalledTimes(2)
    for (const signal of receivedSignals) {
      expect(signal).toBeDefined()
      expect(signal?.aborted).toBe(false)
    }
    controller.abort()
    for (const signal of receivedSignals) {
      expect(signal?.aborted).toBe(true)
    }
  })

  it("starts the review already aborted when the stop signal fired beforehand", async () => {
    const controller = new AbortController()
    controller.abort()
    const receivedSignals: Array<AbortSignal | undefined> = []
    streamChatMock.mockImplementation(async (
      _config: LlmConfig,
      _messages: Array<{ role: string; content: string }>,
      callbacks: StreamCallbacks,
      signal?: AbortSignal,
    ) => {
      receivedSignals.push(signal)
      callbacks.onToken("[]")
      callbacks.onDone()
    })

    await reviewChapter(
      "E:/Novel",
      "测试正文",
      8,
      undefined,
      controller.signal,
    ).catch(() => undefined)

    // 信号已中止时不会发起任何 streamChat 调用
    expect(streamChatMock).not.toHaveBeenCalled()
    for (const signal of receivedSignals) {
      expect(signal?.aborted).toBe(true)
    }
  })
})
