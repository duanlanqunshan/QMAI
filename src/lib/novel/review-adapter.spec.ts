import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { StreamCallbacks } from "@/lib/llm-client"
import type { ContextPack } from "./context-engine"
import { buildReviewPrompt, reviewChapter, reviewChapterWithStatus, type ReviewLoadedContext } from "./review-adapter"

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
    // 第 1 次分析阶段：reasoning high
    expect(streamChatMock.mock.calls[0][4]?.reasoning?.mode).toBe("high")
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
