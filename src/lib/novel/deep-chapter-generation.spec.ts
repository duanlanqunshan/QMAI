import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { useWikiStore } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { ContextPack } from "./context-engine"
import type { NovelReviewResult } from "./review-adapter"
import type { ReviewChapterStatus } from "./review-adapter"
import { ReasoningOnlyResponseError } from "@/lib/llm-errors"
import {
  shouldUseDeepChapterGeneration,
  runDeepChapterGeneration,
  ThinkTagStripper,
  stripThinkTagsFinal,
  type DeepChapterGenerationDeps,
  type DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import {
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterRevisionPrompt,
  DEEP_CHAPTER_MIN_CHARS,
} from "./deep-chapter-prompts"

const llmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" },
} satisfies LlmConfig

const contextPack: ContextPack = {
  task: "生成第3章",
  chapterGoal: "第3章目标：主角进入雨夜旧屋，发现第一条线索。",
  outline: "第3章：雨夜旧屋，发现线索，结尾留下危险钩子。",
  recentSummaries: ["第1章：主角收到匿名信。", "第2章：主角抵达旧城区。"],
  previousChapterEnding: "门缝里传来金属拖拽声。",
  characterStates: "主角谨慎，但急于确认真相。",
  soulDoc: "",
  characterAuras: "",
  cognitionStates: "主角不知道旧屋主人真实身份。",
  foreshadowingStates: "匿名信、锈钥匙尚未回收。",
  timeline: "雨夜，当晚十点。",
  terminologyGuard: "术语守卫：\"锈钥匙\"保持原称呼，不得替换为旧钥匙。",
  relatedSettings: "旧屋位于停电后的城区边缘。",
  canonRules: "主角不能凭空知道旧屋主人身份。",
  characterBios: "",
  writingStyle: "悬疑、克制、画面感强。",
  searchResults: "旧屋相关记忆片段。",
  graphSearchResults: "匿名信 -> 旧屋 -> 锈钥匙。",
  mustDo: "承接上一章门缝声，推进锈钥匙线索。",
  mustAvoid: "不要提前揭露旧屋主人身份。",
  nextChapterAdvice: "结尾引出屋内第二个人影。",
  revisionDirectives: "",
}

function chapterText(prefix: string, count = 3000): string {
  const scenes = [
    "雨水沿着瓦檐落下，旧屋里的灯影忽明忽暗，主角先确认门缝后的动静。",
    "他没有急着开口，而是把锈钥匙压在掌心，听见墙后传来短促的摩擦声。",
    "小晴醒来时仍有些发冷，她的回答补上了上一章留下的疑点，却也带出新的矛盾。",
    "两人沿着走廊往里走，地板下的空响让他们意识到这间屋子被人提前动过手脚。",
    "主角试探着推开柜门，里面没有想象中的尸体，只有一封被雨气浸软的旧信。",
    "信纸上的字迹和匿名信相互呼应，但关键名字被刻意刮掉，线索因此变得更危险。",
    "屋外的脚步声突然停住，像有人贴着门听他们说话，空气一下子绷紧。",
    "主角把小晴挡到身后，决定先带走信纸，却在箱底摸到第二把完全陌生的钥匙。",
  ]
  let text = prefix
  let index = 0
  while (text.length < count) {
    text += `${scenes[index % scenes.length]}第${index + 1}个细节把人物选择继续往前推。`
    index += 1
  }
  return text.slice(0, count)
}

function createDeps(reviewResults: NovelReviewResult[] = []): DeepChapterGenerationDeps {
  const responses = [
    "写作任务书内容",
    chapterText("初稿正文内容"),
    chapterText("返修正文内容"),
    chapterText("最终去AI味正文"),
  ]
  return {
    buildContextPack: vi.fn(async () => contextPack),
    contextPackToPrompt: vi.fn(() => "上下文包内容"),
    contextPackToPromptWithReport: vi.fn(() => ({
      prompt: "上下文包内容",
      items: [{ title: "当前章节目标", status: "injected" as const, chars: 20 }],
      missing: [],
      taskGoalMissing: false,
    }) satisfies import("./context-engine").ContextPromptResult),
    reviewChapter: vi.fn(async () => reviewResults),
    streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messages.map((message) => String(message.content)).join("\n")
      if (prompt.includes("连接测试")) {
        // 通道健康探测：直接返回 OK
        callbacks.onToken("OK")
        callbacks.onDone()
        return
      }
      // 按角色前缀路由（而非关键词包含）：提示词正文含「返修/去AI味」等词的
      // 任务书/初稿请求不会被误判成对应阶段（2026-11-09 物理状态清单条款踩过这个坑）
      const content = prompt.startsWith("你是小说正文最终质检")
        ? responses[3]
        : prompt.startsWith("你是小说正文返修助手")
          ? responses[2]
          : prompt.startsWith("你是专业小说正文写作助手")
            ? responses[1]
            : responses[0]
      callbacks.onToken(content)
      callbacks.onDone()
    }),
  }
}

describe("runDeepChapterGeneration", () => {
  it("探测条件与小说任务模型测试对齐：普通端点 4096+温度0.6，NIM GLM 32768（2026-11-19 修 NIM M3.1 误报）", async () => {
    const deps = createDeps()
    await runDeepChapterGeneration({ projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig }, {}, deps)
    const probes = vi.mocked(deps.streamChat).mock.calls.filter((call) => String(call[1][0]?.content).includes("连接测试"))
    // 探测额度 8192（2026-11-19 上调：上限非花费，收首字即中止；4096 曾对齐设置页测试
    // 并实测 M3.1 通过，再留一倍思考余量）+ temperature 0.6；
    // 旧 256 额度对始终思考的模型（NIM minimax-m3.1）必然 0 可见输出而误报不可达。
    expect(probes).toHaveLength(1)
    expect(probes[0]?.[4]).toMatchObject({ max_tokens: 8192, temperature: 0.6 })

    const nimDeps = createDeps()
    const nimConfig = { ...llmConfig, model: "z-ai/glm-5.3-flash", customEndpoint: "https://integrate.api.nvidia.com/v1" }
    await runDeepChapterGeneration({ projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig: nimConfig }, {}, nimDeps)
    const nimProbes = vi.mocked(nimDeps.streamChat).mock.calls.filter((call) => String(call[1][0]?.content).includes("连接测试"))
    // 2026-11-26 通用化：额度不再按模型名特判，NIM 与普通端点同为 8192（收首字即中止，length 无可见输出不算失败）
    expect(nimProbes[0]?.[4]?.max_tokens).toBe(8192)
  })

  it("小额度探测以 length 结束但没有可见思考时，不阻止正式预算下的生成", async () => {
    const deps = createDeps()
    const originalStream = deps.streamChat
    deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
      if (String(messages[0]?.content).includes("连接测试")) {
        callbacks.onDone({ finishReason: "length" })
        return
      }
      return originalStream(config, messages, callbacks, signal, overrides)
    })

    const result = await runDeepChapterGeneration({ projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig }, {}, deps)
    const probes = vi.mocked(deps.streamChat).mock.calls.filter((call) => String(call[1][0]?.content).includes("连接测试"))
    expect(probes).toHaveLength(1)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("停滞取消被底层作为正常结束回传时，不用未完成润色覆盖已有正文", async () => {
    vi.useFakeTimers()
    try {
      const deps = createDeps()
      const originalStream = deps.streamChat
      const updates: string[] = []
      let stageReady = () => {}
      const ready = new Promise<void>((resolve) => { stageReady = resolve })
      deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
        if (!String(messages[0]?.content).startsWith("你是小说正文最终质检")) {
          return originalStream(config, messages, callbacks, signal, overrides)
        }
        callbacks.onToken(chapterText("未完成润色片段"))
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => { callbacks.onDone(); resolve() }, { once: true })
          stageReady()
        })
      })
      const pending = runDeepChapterGeneration({ projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig }, {
        onThinking: (value) => updates.push(value),
      }, deps)
      await ready
      const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }))

      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      const result = await outcome
      expect("value" in result && result.value.finalContent.includes("初稿正文内容")).toBe(true)
      expect("value" in result && result.value.finalContent.includes("未完成润色片段")).toBe(false)
      expect(updates.some((value) => value.includes("连续无新输出"))).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("阶段6润色被额度截断且续写未补全时回退润色前正文，终稿结尾不缺（2026-11-19 实测回归）", async () => {
    const deps = createDeps()
    const originalStream = deps.streamChat
    deps.streamChat = vi.fn(async (config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, signal, overrides) => {
      const prompt = messages.map((m) => String(m.content)).join("\n")
      const lastMessage = String(messages[messages.length - 1]?.content ?? "")
      // 续写轮判定必须在质检前缀之前：续写请求的 messages[0] 仍是质检 prompt
      if (lastMessage.includes("上一次输出因额度停止")) {
        // 续写轮：空响应（未补全）→ 保留 partial
        callbacks.onDone()
        return
      }
      if (prompt.startsWith("你是小说正文最终质检")) {
        // 主段：润色输出被输出额度截断（结尾丢失）
        callbacks.onToken(chapterText("润色正文内容"))
        callbacks.onDone({ finishReason: "length" })
        return
      }
      return originalStream(config, messages, callbacks, signal, overrides)
    })
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 回退采用润色前正文（初稿），不用断尾的润色稿
    expect(result.finalContent).toContain("初稿正文内容")
    expect(result.finalContent).not.toContain("润色正文内容")
    expect(thinking.join("\n")).toContain("已回退采用润色前正文")
    // 探测 + 任务书 + 初稿 + 润色主段 + 润色续写轮 = 5 次（续写轮失败后不空转）
    expect(deps.streamChat).toHaveBeenCalledTimes(5)
  })

  it("润色输出重复章节标题时终稿只保留一个标题（2026-11-19 双标题回归）", async () => {
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("章节名称：旧屋夜")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          // 润色输出把章节标题重复了两次（2026-11-19 实测形态）
          callbacks.onToken("# 第1章 旧屋夜\n\n# 第1章 旧屋夜\n\n")
          callbacks.onToken(chapterText("旧屋夜润色正文"))
          callbacks.onDone({ finishReason: "stop" })
          return
        }
        callbacks.onToken(chapterText("初稿正文内容"))
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent.startsWith("# 第1章 旧屋夜\n")).toBe(true)
    expect(result.finalContent.match(/^# 第1章 旧屋夜$/gm) ?? []).toHaveLength(1)
    expect(result.finalContent).toContain("旧屋夜润色正文")
  })

  it("联通性探测收到思考即确认可达，不要求关闭思考或等待探测正文", async () => {
    const deps = createDeps()
    const originalStream = deps.streamChat
    deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
      if (String(messages[0]?.content).includes("连接测试")) {
        callbacks.onReasoningToken?.("正在思考联通性测试")
        callbacks.onError(new ReasoningOnlyResponseError({ reasoningChars: 500, finishReason: "length", outputBudget: 256 }))
        return
      }
      return originalStream(config, messages, callbacks, signal, overrides)
    })
    const result = await runDeepChapterGeneration({ projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig }, {}, deps)
    const probes = vi.mocked(deps.streamChat).mock.calls.filter((call) => String(call[1][0]?.content).includes("连接测试"))

    expect(probes).toHaveLength(1)
    expect(probes[0]?.[4]?.reasoning).toEqual(llmConfig.reasoning)
    expect(probes[0]?.[3]?.aborted).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.taskBrief).not.toContain("联通性测试")
  })

  it("最终润色持续思考超过旧五分钟时限仍接收结果，不提前丢弃已完成润色", async () => {
    vi.useFakeTimers()
    try {
      const deps = createDeps()
      const originalStream = deps.streamChat
      let stageReady = () => {}
      const ready = new Promise<void>((resolve) => { stageReady = resolve })
      deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
        if (!String(messages[0]?.content).startsWith("你是小说正文最终质检")) {
          return originalStream(config, messages, callbacks, signal, overrides)
        }
        await new Promise<void>((resolve, reject) => {
          const started = Date.now()
          const timer = setInterval(() => {
            callbacks.onReasoningToken?.("仍在进行最后检查")
            if (Date.now() - started >= 6 * 60 * 1000) {
              clearInterval(timer)
              callbacks.onToken(chapterText("慢思考后完成的润色正文"))
              callbacks.onDone({ finishReason: "stop" })
              resolve()
            }
          }, 20_000)
          signal?.addEventListener("abort", () => {
            clearInterval(timer)
            reject(new Error("Aborted"))
          }, { once: true })
          stageReady()
        })
      })
      const pending = runDeepChapterGeneration({
        projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig,
      }, {}, deps)
      await ready
      const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }))

      await vi.advanceTimersByTimeAsync(7 * 60 * 1000)
      const result = await outcome
      expect("value" in result && result.value.finalContent).toContain("慢思考后完成的润色正文")
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("任务书持续思考超过旧三分钟时限仍正常完成，不因思考字符数或活跃时长降级", async () => {
    vi.useFakeTimers()
    try {
      const deps = createDeps()
      const originalStream = deps.streamChat
      const updates: string[] = []
      let stageReady = () => {}
      const ready = new Promise<void>((resolve) => { stageReady = resolve })
      deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
        if (!String(messages[0]?.content).startsWith("你是小说写作任务规划助手")) {
          return originalStream(config, messages, callbacks, signal, overrides)
        }
        await new Promise<void>((resolve, reject) => {
          const started = Date.now()
          const timer = setInterval(() => {
            callbacks.onReasoningToken?.("持续思考中".repeat(1000))
            if (Date.now() - started >= 4 * 60 * 1000) {
              clearInterval(timer)
              callbacks.onToken("长思考后输出的完整任务书")
              callbacks.onDone({ finishReason: "stop" })
              resolve()
            }
          }, 15_000)
          signal?.addEventListener("abort", () => {
            clearInterval(timer)
            reject(new Error("Aborted"))
          }, { once: true })
          stageReady()
        })
      })
      const pending = runDeepChapterGeneration({
        projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig,
      }, { onThinking: (value) => updates.push(value) }, deps)
      await ready
      const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }))

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(await outcome).toMatchObject({ value: { taskBrief: "长思考后输出的完整任务书" } })
      expect(updates.some((value) => value.includes("模型仍在思考"))).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["回调", "抛错", "内联"])("恢复正文阶段的思考-only 响应增加余量且保留任务书，不降档或重跑规划（%s）", async (delivery) => {
    const deps = createDeps()
    const originalStream = deps.streamChat
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第1章",
      chapterNumber: 1,
      stage: "after_task_brief",
      taskBrief: "已经确认的任务书，保持主角不知道真相。",
    }
    let draftCalls = 0
    deps.streamChat = vi.fn(async (config, messages, callbacks, signal, overrides) => {
      if (String(messages[0]?.content).startsWith("你是专业小说正文写作助手") && ++draftCalls === 1) {
        if (delivery === "内联") {
          callbacks.onToken("<th")
          callbacks.onToken("ink>内联思考不是正文</think>")
          callbacks.onDone({ finishReason: "stop" })
          return
        }
        const error = new ReasoningOnlyResponseError({
          reasoningChars: 15861, finishReason: "length", outputBudget: 12000,
        })
        if (delivery === "抛错") throw error
        callbacks.onError(error)
        return
      }
      await originalStream(config, messages, callbacks, signal, overrides)
    })
    const saved: DeepChapterGenerationResumeCheckpoint[] = []

    const result = await runDeepChapterGeneration({
      projectPath: "E:/Novel", userRequest: checkpoint.originalRequest, chapterNumber: 1, llmConfig,
      resumeCheckpoint: checkpoint,
    }, { onCheckpoint: (value) => saved.push(value) }, deps)

    const requests = vi.mocked(deps.streamChat).mock.calls.filter((call) =>
      String(call[1][0]?.content).startsWith("你是专业小说正文写作助手"),
    )
    expect(requests).toHaveLength(2)
    expect(requests.map((call) => call[4]?.max_tokens)).toEqual([12000, 32768])
    expect(requests[1]?.[4]?.reasoning).toEqual(requests[0]?.[4]?.reasoning)
    expect(requests[1]?.[1]).toEqual(requests[0]?.[1])
    expect(saved.every((value) => value.taskBrief === checkpoint.taskBrief)).toBe(true)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("reports the exact context prompt used by generation", async () => {
    const deps = createDeps()
    const reports: import("./context-engine").ContextPromptResult[] = []

    await runDeepChapterGeneration(
      {
        projectPath: "D:/novel",
        userRequest: "写第三章",
        chapterNumber: 3,
        llmConfig,
      },
      { onContextReport: (report) => reports.push(report) },
      deps,
    )

    expect(reports).toHaveLength(1)
    expect(reports[0]?.prompt).toBe("上下文包内容")
    expect(deps.contextPackToPromptWithReport).toHaveBeenCalledOnce()
  })

  it("keeps the word-count target in planning and draft prompts without forcing later review stages", () => {
    const reviewResults: NovelReviewResult[] = [{
      severity: "error",
      type: "plot",
      message: "测试问题",
      evidence: "",
      relatedMemory: "",
      suggestion: "",
    }]

    const planningPrompt = buildDeepChapterBriefPrompt("上下文包内容", "生成第3章", 3)
    const draftPrompt = buildDeepChapterDraftPrompt("上下文包内容", "写作任务书内容", "生成第3章", 3)
    const revisionPrompt = buildDeepChapterRevisionPrompt("上下文包内容", "写作任务书内容", "初稿正文内容", reviewResults, "生成第3章", 3)
    const finalPolishPrompt = buildDeepChapterFinalPolishPrompt("上下文包内容", "写作任务书内容", "返修正文内容", "生成第3章", 3)

    for (const prompt of [planningPrompt, draftPrompt]) {
      expect(prompt).toContain(`低于 ${DEEP_CHAPTER_MIN_CHARS} 字`)
      expect(prompt).toContain("目标约 3000 字")
      expect(prompt).not.toContain("2200-3200 字")
      expect(prompt).not.toContain("阶段4优化")
    }
    expect(draftPrompt).toContain("阶段3正文草稿控制在 3000 字左右即可")
    for (const prompt of [revisionPrompt, finalPolishPrompt]) {
      expect(prompt).not.toContain(`低于 ${DEEP_CHAPTER_MIN_CHARS} 字`)
      expect(prompt).not.toContain("目标约 3000 字")
      expect(prompt).not.toContain("全文安全上限")
      expect(prompt).not.toContain("2200-3200 字")
    }
    expect(finalPolishPrompt).toContain("Human Writing")
    expect(finalPolishPrompt).toContain("角色声线")
    expect(finalPolishPrompt).toContain("不机械禁词")
  })

  it("only enables deep generation for write-chapter routes when the switch is on", () => {
    expect(shouldUseDeepChapterGeneration({ intent: "write_chapter", confidence: 1, extractedParams: {} }, true)).toBe(true)
    expect(shouldUseDeepChapterGeneration({ intent: "continue_chapter", confidence: 1, extractedParams: {} }, true)).toBe(true)
    expect(shouldUseDeepChapterGeneration({ intent: "write_chapter", confidence: 1, extractedParams: {} }, false)).toBe(false)
    expect(shouldUseDeepChapterGeneration({ intent: "general_chat", confidence: 1, extractedParams: {} }, true)).toBe(true)
    expect(shouldUseDeepChapterGeneration(null, true)).toBe(true)
  })

  it("入口未传章号时从用户请求补齐，并报告前情分析实际状态", async () => {
    const deps = createDeps()
    const statuses: Array<{ injected: boolean; detail: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", llmConfig },
      { onPreviousChaptersAnalysisStatus: (status) => statuses.push(status) },
      deps,
    )

    expect(deps.buildContextPack).toHaveBeenCalledWith("E:/Novel", "生成第3章", 3)
    expect(statuses).toHaveLength(1)
    expect(statuses[0]?.injected).toBe(false)
    expect(statuses[0]?.detail).toContain("未找到可读取的前章")
  })

  it("publishes stage results into thinking and returns the final simple review result when review passes", async () => {
    const deps = createDeps()
    deps.reviewChapterWithStatus = vi.fn(async (): Promise<ReviewChapterStatus> => ({ status: "completed", issues: [] }))
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {
        // 与 chat-panel 渲染一致：onThinking 流式块 + onStageOutput 完成块都进思考区
        onThinking: (content) => thinking.push(content),
        onStageOutput: (_stage, title, content) => thinking.push(`## ${title}\n${content}`),
      },
      deps,
    )

    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.revised).toBe(false)
    expect(thinking.join("\n")).toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).toContain("阶段2：写作任务书")
    expect(thinking.join("\n")).toContain("阶段3：正文初稿")
    expect(thinking.join("\n")).toContain("阶段4：AI审稿")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).toContain("未发现阻断问题")
    expect(thinking.join("\n")).toContain("前置 AI 初审：完整审稿完成")
    expect(result.qualityStatus.polishCompleted).toBe(true)
  })

  it("shows review failure as not completed while preserving generated chapter content", async () => {
    const deps = createDeps()
    deps.reviewChapterWithStatus = vi.fn()
      .mockResolvedValueOnce({ status: "failed", reason: "审稿接口超时" })
      .mockResolvedValueOnce({ status: "failed", reason: "终稿复核超时" })
    const stages: Array<{ title: string; content: string }> = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    const reviewStage = stages.find((stage) => stage.title.includes("AI审稿"))
    // 2026-11-19 去重后状态移入内容：标题统一为「阶段4：AI审稿」，未完成标记在正文首行
    expect(reviewStage?.title).toBe("阶段4：AI审稿")
    expect(reviewStage?.content).toContain("⚠️ 审稿未完成")
    expect(reviewStage?.content).toContain("审稿接口超时")
    expect(reviewStage?.content).toContain("未获得有效审稿结论")
    expect(reviewStage?.content).not.toContain("未发现阻断问题")
    expect(reviewStage?.content).not.toContain("## 阶段4：AI审稿")
    expect(result.qualityStatus).toMatchObject({
      initialReview: "failed",
      finalReview: "failed",
      requiresManualReview: true,
    })
    expect(result.finalContent).toContain("最终去AI味正文")
    const finalStage = stages.find((stage) => stage.title.includes("简单审查与去AI味"))
    expect(finalStage?.content).toContain("终稿复核超时")
    expect(finalStage?.content).toContain("⚠️ 终稿复核未完成")
  })

  it("模型复制标题规则到正文时自动清洗并仍生成真实章名", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({ ...contextPack, outline: "第一卷：未给本章命名。" }))
    deps.generateChapterTitles = vi.fn(async () => ["戌末报单"])
    const ruleLeak = "第2章（章纲仅有纯章号，无真实章名；正文标题严格使用 # 第2章，不另拟名、不重复章号，标题只出现一次。）\n\n"
    deps.streamChat = vi.fn(async (_config, _messages, callbacks) => {
      callbacks.onToken(`${ruleLeak}${chapterText("正文内容", 3000)}`)
      callbacks.onDone()
    })

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第2章", chapterNumber: 2, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent).not.toContain("章纲仅有纯章号")
    expect(result.finalContent).not.toContain("不另拟名")
    expect(result.finalContent).toContain("# 第2章 戌末报单")
  })

  it("用户明确指定标题时锁定标题且不调用自动命名", async () => {
    const deps = createDeps()
    const generateChapterTitles = vi.fn(async () => ["不应使用的标题"])
    deps.generateChapterTitles = generateChapterTitles

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章，章节标题：戌末报单", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(generateChapterTitles).not.toHaveBeenCalled()
    expect(result.finalContent).toContain("# 第3章 戌末报单")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: "戌末报单", source: "user" })
  })

  it("用户标题自带章号且旧标题无空格时不产生双章号或双标题", async () => {
    const deps = createDeps()
    const generateChapterTitles = vi.fn(async () => ["不应使用的标题"])
    deps.generateChapterTitles = generateChapterTitles
    deps.streamChat = vi.fn(async (_config, _messages, callbacks) => {
      callbacks.onToken(`#第3章 旧标题\n\n${chapterText("正文内容", 3000)}`)
      callbacks.onDone()
    })

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章，章节标题：第3章 戌末报单", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(generateChapterTitles).not.toHaveBeenCalled()
    expect(result.finalContent).toContain("# 第3章 戌末报单")
    expect(result.finalContent).not.toContain("第3章 第3章")
    expect(result.finalContent).not.toContain("旧标题")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: "戌末报单", source: "user" })
  })

  it("章纲已有名称时沿用名称且不调用自动命名", async () => {
    const deps = createDeps()
    const generateChapterTitles = vi.fn(async () => ["不应使用的标题"])
    deps.generateChapterTitles = generateChapterTitles
    const originalStream = deps.streamChat
    deps.streamChat = vi.fn(async (config, messages: ChatMessage[], callbacks, signal, overrides) => {
      const prompt = messages.map((message) => String(message.content)).join("\n")
      if (prompt.startsWith("你是小说写作任务规划助手")) {
        callbacks.onToken("章节名称：雨夜旧屋\n其余任务书")
        callbacks.onDone()
        return
      }
      return originalStream(config, messages, callbacks, signal, overrides)
    })

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(generateChapterTitles).not.toHaveBeenCalled()
    expect(result.finalContent).toContain("# 第3章 雨夜旧屋")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: "雨夜旧屋", source: "outline" })
  })

  it("不带章号的已有自定义标题同样锁定，不被自动命名覆盖", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({ ...contextPack, outline: "第一卷：未给本章命名。" }))
    const generateChapterTitles = vi.fn(async () => ["不应使用的标题"])
    deps.generateChapterTitles = generateChapterTitles
    deps.streamChat = vi.fn(async (_config, _messages, callbacks) => {
      callbacks.onToken(`# 雨夜旧屋\n\n${chapterText("最终正文保持不变", 3000)}`)
      callbacks.onDone()
    })

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "生成第3章",
          chapterNumber: 3,
          stage: "after_review",
          taskBrief: "写作任务书内容",
          draftContent: `# 雨夜旧屋\n\n${chapterText("原章节正文", 3000)}`,
          reviewResults: [],
          reviewStatus: "completed",
        },
      },
      {},
      deps,
    )

    expect(generateChapterTitles).not.toHaveBeenCalled()
    expect(result.finalContent).toContain("# 雨夜旧屋")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: "雨夜旧屋", source: "existing" })
  })

  it("章纲无名时任务书预拟标题不冒充章纲标题，仍执行终稿候选命名", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({ ...contextPack, outline: "第一卷：敛骨房交接秩序，未给本章命名。" }))
    deps.generateChapterTitles = vi.fn(async () => ["戌末报单", "第八人"])
    const originalStream = deps.streamChat
    deps.streamChat = vi.fn(async (config, messages: ChatMessage[], callbacks, signal, overrides) => {
      const prompt = messages.map((message) => String(message.content)).join("\n")
      if (prompt.startsWith("你是小说写作任务规划助手")) {
        callbacks.onToken("章节名称：预拟标题\n其余任务书")
        callbacks.onDone()
        return
      }
      return originalStream(config, messages, callbacks, signal, overrides)
    })

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(deps.generateChapterTitles).toHaveBeenCalledOnce()
    expect(result.finalContent).toContain("# 第3章 戌末报单")
    expect(result.finalContent).not.toContain("预拟标题")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: "戌末报单", source: "generated" })
  })

  it("纯章号占位时生成并应用当前章节名称", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({ ...contextPack, outline: "第一卷：未给本章命名。" }))
    deps.generateChapterTitles = vi.fn(async () => ["戌末报单", "第八人"])

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(deps.generateChapterTitles).toHaveBeenCalledOnce()
    expect(result.finalContent).toContain("# 第3章 戌末报单")
    expect(result.qualityStatus.chapterTitle).toMatchObject({
      title: "戌末报单",
      source: "generated",
      candidates: ["戌末报单", "第八人"],
    })
  })

  it("自动命名失败时保留正文与裸章号回退", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({ ...contextPack, outline: "第一卷：未给本章命名。" }))
    deps.generateChapterTitles = vi.fn(async () => [])

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.finalContent).not.toContain("undefined")
    expect(result.qualityStatus.chapterTitle).toMatchObject({ title: null, source: "fallback" })
  })

  it("reports post-polish continuity review in the final stage", async () => {
    const deps = createDeps()
    const reviewWithStatus = vi.fn().mockResolvedValue({ status: "completed", issues: [] })
    deps.reviewChapterWithStatus = reviewWithStatus
    const stages: Array<{ title: string; content: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    const finalStage = stages.find((stage) => stage.title.includes("简单审查与去AI味"))
    expect(finalStage?.content).toContain("终稿一致性复核")
    expect(finalStage?.content).toContain("通过")
    expect(finalStage?.content).toContain("✅ 终稿复核已通过")
    expect(finalStage?.title).toBe("阶段6：简单审查与去AI味")
    expect(reviewWithStatus).toHaveBeenCalledTimes(2)
    expect(reviewWithStatus.mock.calls[0]?.[5]).toMatchObject({ contextPack })
    expect(reviewWithStatus.mock.calls[1]?.[5]).toMatchObject({
      contextPack,
      scope: "polish-diff",
      previousContent: expect.any(String),
    })
  })

  it("润色前后正文相同则跳过重复终审并继承已完成的初审", async () => {
    const draft = chapterText("润色没有改动的正文", 3000)
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "写作任务书内容",
      draftContent: draft,
      reviewResults: [],
      reviewStatus: "completed",
      reviewMode: "compact",
    }
    const reviewWithStatus = vi.fn(async (): Promise<ReviewChapterStatus> => ({ status: "completed", issues: [] }))
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      reviewChapterWithStatus: reviewWithStatus,
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        callbacks.onToken(prompt.includes("连接测试") ? "OK" : draft)
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "继续", chapterNumber: 3, llmConfig, resumeCheckpoint: checkpoint },
      {},
      deps,
    )

    expect(result.finalContent).toBe(draft)
    expect(reviewWithStatus).not.toHaveBeenCalled()
    expect(result.qualityStatus).toMatchObject({
      initialReview: "completed",
      initialReviewMode: "compact",
      finalReview: "skipped",
      finalReviewMode: "not-run",
      requiresManualReview: false,
    })
  })

  it("终审问题与阻断计数使用终审结果，并向聊天消息提供完整详情", async () => {
    const initialIssue: NovelReviewResult = {
      severity: "error", type: "timeline", message: "初审问题", evidence: "初审证据", relatedMemory: "", suggestion: "初审建议",
    }
    const finalIssues: NovelReviewResult[] = [
      { severity: "warning", type: "style", message: "终审警告", evidence: "终审警告证据", relatedMemory: "", suggestion: "终审警告建议" },
      { severity: "error", type: "setting", message: "终审阻断", evidence: "终审阻断证据", relatedMemory: "", suggestion: "终审阻断建议" },
    ]
    const deps = createDeps([initialIssue])
    deps.reviewChapterWithStatus = vi.fn()
      .mockResolvedValueOnce({ status: "completed", issues: [initialIssue] })
      .mockResolvedValueOnce({ status: "completed", issues: finalIssues })

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.qualityStatus.reviewIssueSource).toBe("final")
    expect(result.qualityStatus.reviewIssues).toEqual(finalIssues)
    expect(result.qualityStatus.blockingIssueCount).toBe(1)
    expect(result.qualityStatus.requiresManualReview).toBe(true)
  })

  it("does not claim a clean pass when legacy review adapter returns an ambiguous empty list", async () => {
    const deps = createDeps()
    delete deps.reviewChapterWithStatus
    deps.reviewChapter = vi.fn(async () => [])
    const stages: Array<{ title: string; content: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    const reviewStage = stages.find((stage) => stage.title.includes("AI审稿"))
    expect(reviewStage?.title).toBe("阶段4：AI审稿")
    expect(reviewStage?.content).toContain("⚠️ 审稿未完成")
    expect(reviewStage?.content).toContain("无法判定审稿已完成且通过")
  })

  it("retries review for legacy after_review checkpoints with an ambiguous empty result", async () => {
    const deps = createDeps()
    const reviewWithStatus = vi.fn().mockResolvedValue({ status: "completed", issues: [] })
    deps.reviewChapterWithStatus = reviewWithStatus
    const stages: Array<{ title: string; content: string }> = []
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "旧任务书",
      draftContent: chapterText("旧 checkpoint 正文"),
      reviewResults: [],
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "继续", chapterNumber: 3, llmConfig, resumeCheckpoint: checkpoint },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    expect(reviewWithStatus).toHaveBeenCalledTimes(2)
    expect(reviewWithStatus.mock.calls[0]?.[1]).toBe(checkpoint.draftContent)
    expect(stages.find((stage) => stage.title.includes("AI审稿"))?.content).toContain("✅ 审稿完成")
    expect(stages.find((stage) => stage.title.includes("AI审稿"))?.title).not.toContain("恢复")
  })

  it("restores an explicit failed review state as incomplete and retries it", async () => {
    const deps = createDeps()
    const reviewWithStatus = vi.fn().mockResolvedValue({ status: "completed", issues: [] })
    deps.reviewChapterWithStatus = reviewWithStatus
    const stages: Array<{ title: string; content: string }> = []
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "新任务书",
      draftContent: chapterText("失败后待复核正文"),
      reviewResults: [],
      reviewStatus: "failed",
      reviewFailureReason: "之前审稿超时",
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "继续", chapterNumber: 3, llmConfig, resumeCheckpoint: checkpoint },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    expect(reviewWithStatus).toHaveBeenCalledTimes(2)
    expect(reviewWithStatus.mock.calls[0]?.[1]).toBe(checkpoint.draftContent)
    expect(stages.find((stage) => stage.title.includes("AI审稿"))?.content).toContain("✅ 审稿完成")
  })

  it("restores an explicit completed empty review as a passed review without rerunning it", async () => {
    const deps = createDeps()
    const reviewWithStatus = vi.fn()
    deps.reviewChapterWithStatus = reviewWithStatus
    const stages: Array<{ title: string; content: string }> = []
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "新任务书",
      draftContent: chapterText("已通过复核正文"),
      reviewResults: [],
      reviewStatus: "completed",
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "继续", chapterNumber: 3, llmConfig, resumeCheckpoint: checkpoint },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    expect(reviewWithStatus).toHaveBeenCalledTimes(1) // 仅阶段6终稿复核
    const reviewStage = stages.find((stage) => stage.title.includes("AI审稿"))
    expect(reviewStage?.title).toContain("恢复")
    expect(reviewStage?.title).toContain("已通过")
  })

  it("exposes context-loading failure before continuing with the fallback pack", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => { throw new Error("wiki index unavailable") })
    const stages: Array<{ title: string; content: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    const contextStage = stages.find((stage) => stage.title.includes("上下文分析"))
    expect(contextStage?.title).toContain("资料需检查")
    expect(contextStage?.content).toContain("wiki index unavailable")
    expect(contextStage?.content).toContain("暂停并检查资料")
  })

  it("warns when required novel continuity context is missing", async () => {
    const deps = createDeps()
    deps.buildContextPack = vi.fn(async () => ({
      ...contextPack,
      chapterGoal: "",
      outline: "",
      characterStates: "",
      timeline: "",
    }))
    const stages: Array<{ title: string; content: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onStageOutput: (_stage, title, content) => stages.push({ title, content }) },
      deps,
    )

    const contextStage = stages.find((stage) => stage.title.includes("上下文分析"))
    expect(contextStage?.title).toContain("资料需检查")
    expect(contextStage?.content).toContain("章节目标/大纲")
    expect(contextStage?.content).toContain("当前人物状态")
    expect(contextStage?.content).toContain("时间线")
  })

  it("preserves the outline-derived chapter title when final polish omits it", async () => {
    const titledDraft = chapterText("# 第3章 雨夜旧屋\n\n初稿正文内容")
    const titlelessPolished = chapterText("最终去AI味正文")
    const responses = ["写作任务书内容", titledDraft, titlelessPolished]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "章纲：第3章 雨夜旧屋"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent).toMatch(/^# 第3章 雨夜旧屋\n\n/)
    expect(result.finalContent).toContain("最终去AI味正文")
  })

  it("uses the task-brief title when draft and final polish omit the chapter name", async () => {
    const bareDraft = chapterText("# 第3章\n\n初稿正文内容")
    const titlelessPolished = chapterText("最终去AI味正文")
    const responses = ["章节名称：雨夜旧屋", bareDraft, titlelessPolished]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.draftContent).toMatch(/^# 第3章 雨夜旧屋\n\n初稿正文内容/)
    expect(result.finalContent).toMatch(/^# 第3章 雨夜旧屋\n\n最终去AI味正文/)
  })

  it("shows a visible golden-three hint in thinking when generating the first chapter", async () => {
    const deps = createDeps()
    const thinking: string[] = []

    await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "给我生成第1章内容",
        chapterNumber: 1,
        llmConfig,
        goldenThreeChapter: {
          enabled: true,
          targetChapter: 1,
          outputMode: "first_chapter_with_directions",
          requestedFirstThree: false,
        },
      },
      {
        onThinking: (content) => thinking.push(content),
        onStageOutput: (_stage, title, content) => thinking.push(`## ${title}\n${content}`),
      },
      deps,
    )

    expect(thinking.join("\n")).toContain("黄金三章：已启用")
    expect(thinking.join("\n")).toContain("当前按黄金三章规则生成第1章正文")
  })

  it("uses safe defaults when a context pack is missing optional array fields", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockResolvedValueOnce({
      ...contextPack,
      recentSummaries: undefined as unknown as string[],
      chapterGoal: undefined as unknown as string,
      characterStates: undefined as unknown as string,
    })
    const thinking: string[] = []

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {
        onThinking: (content) => thinking.push(content),
        onStageOutput: (_stage, title, content) => thinking.push(`## ${title}\n${content}`),
      },
      deps,
    )).resolves.toMatchObject({ finalContent: expect.any(String) })

    expect(thinking.join("\n")).toContain("近期剧情")
  })

  it("falls back to an empty context pack when context building throws", async () => {
    const deps = createDeps()
    vi.mocked(deps.buildContextPack).mockRejectedValueOnce(new Error("context failed"))
    const thinking: string[] = []

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "???3?", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )).resolves.toMatchObject({ finalContent: expect.any(String) })

    expect(thinking.length).toBeGreaterThan(0)
  })

  it("revises once when review returns blocking errors", async () => {
    const deps = createDeps([
      {
        severity: "error",
        type: "plot",
        message: "没有承接上一章门缝声。",
        evidence: "初稿正文内容",
        relatedMemory: "上一章结尾",
        suggestion: "补上门缝声的承接。",
      },
    ])
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toContain("最终去AI味正文")
    expect(result.revised).toBe(true)
    expect(deps.streamChat).toHaveBeenCalledTimes(5)
    expect(thinking.join("\n")).toContain("阶段5：自动返修")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).toContain("没有承接上一章门缝声")
  })

  it("automatically expands a too-short draft before review and final output", async () => {
    const shortDraft = chapterText("短稿", 800)
    const expandedDraft = chapterText("扩写后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        const content = prompt.includes("简单审查") || prompt.includes("去AI味")
          ? finalPolished
          : prompt.includes("扩写补足")
          ? expandedDraft
          : prompt.startsWith("你是小说正文断点续写助手")
          // 断点续写（2026-11-10 扩大触发面：短稿先续写）返回无有效增量 → 引擎按无进展
          // 中断续写循环，回退到扩写路径
          ? "写作任务书内容"
          : prompt.includes("章节正文")
            ? shortDraft
            : "写作任务书内容"
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    // 探测 + 任务书 + 初稿 + 断点续写（无进展中断）+ 扩写 + 润色 = 6
    expect(deps.streamChat).toHaveBeenCalledTimes(6)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", expandedDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).toContain("阶段3：正文扩写补足")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
  })

  it("rolls back to the pre-polish content when final polish shrinks below the soft minimum", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const shortFinal = chapterText("最终润色后过短", 1800)
    const responses = [
      "写作任务书内容",
      draft,
      shortFinal,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      reviewChapterWithStatus: vi.fn(async (): Promise<ReviewChapterStatus> => ({ status: "completed", issues: [] })),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        const content = responses.shift()
        callbacks.onToken(content ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成首章", chapterNumber: 1, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(draft)
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).toContain("润色后字数回退保护触发")
  })

  it("trims runaway repeated chapter output before review and final polish", async () => {
    const repeatUnit = "屋外雨声小了些，风还从门缝挤进来。旧木箱的盖子松松地合上，那东西还在。小晴在床上动了动，掌心湿热，像两股不同的水在交汇。\n"
    const runawayDraft = repeatUnit.repeat(900)
    const optimizedDraft = chapterText("阶段4优化后正文", 3000)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      runawayDraft,
      optimizedDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.draftContent).toBe(optimizedDraft)
    expect(result.finalContent).toBe(finalPolished)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", optimizedDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).toContain("检测到模型重复输出")
  })

  it("does not stop the AI chat stream at the old chapter hard max", async () => {
    const longDraft = chapterText("超过旧硬上限但不是重复输出的正文", 6500)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      longDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.draftContent).toBe(longDraft)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", longDraft, 3, expect.objectContaining({}))
    expect(thinking.join("\n")).not.toContain("已达到本章字数上限")
    expect(thinking.join("\n")).not.toContain("内容已达到安全上限")
  })

  it("sends long drafts directly to review without a stage 4 length rewrite", async () => {
    const overlongDraft = chapterText("过长初稿正文", 5200)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      overlongDraft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", overlongDraft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("字数优化")
  })

  it("does not optimize the stage 3 draft in stage 4 before review", async () => {
    const draft = chapterText("阶段3较长初稿", 5500)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      draft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", draft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).not.toContain("2200-3200")
  })

  it("does not retry stage 4 length optimization when the draft stays long", async () => {
    const draft = chapterText("阶段3超长初稿", 5500)
    const finalPolished = chapterText("最终去AI味正文", 3000)
    const responses = [
      "写作任务书内容",
      draft,
      finalPolished,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 润色把 5500 字压到 3000 字（损失>15%），触发回退保护：保留润色前的初稿，但不新增任何 LLM 调用
    expect(result.finalContent).toBe(draft)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", draft, 3, expect.objectContaining({}))
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("连续尝试")
    expect(thinking.join("\n")).toContain("润色后字数回退保护触发")
  })

  it("does not force a length rewrite after final polish", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const overlongFinal = chapterText("简单审查后过长正文", 5200)
    const responses = [
      "写作任务书内容",
      draft,
      overlongFinal,
    ]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        if (messages.map((m) => String(m.content)).join("\n").includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(overlongFinal)
    expect(deps.streamChat).toHaveBeenCalledTimes(4)
    expect(thinking.join("\n")).toContain("阶段6：简单审查与去AI味")
    expect(thinking.join("\n")).not.toContain("2200-3200")
    expect(thinking.join("\n")).not.toContain("字数检查与正文优化")
  })

  it("resumes from a saved review checkpoint instead of regenerating earlier stages", async () => {
    const finalPolished = chapterText("恢复后的最终正文", 3000)
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "写作任务书内容",
      draftContent: chapterText("阶段4完成后的正文草稿", 3000),
      reviewResults: [],
    }
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => {
        throw new Error("resume should not rerun review")
      }),
      reviewChapterWithStatus: vi.fn(async (): Promise<ReviewChapterStatus> => ({ status: "completed", issues: [] })),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callbacks.onToken(finalPolished)
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        resumeCheckpoint: checkpoint,
      },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    expect(result.revised).toBe(false)
    expect(deps.streamChat).toHaveBeenCalledTimes(2)
    expect(deps.reviewChapter).not.toHaveBeenCalled()
    expect(thinking.join("\n")).not.toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).not.toContain("阶段2：写作任务书")
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段7：完成")
  })

  it("keeps a partial draft when the provider cancels after returning content", async () => {
    const longDraft = chapterText("供应商取消前已返回的长正文", 4700)
    let callIndex = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        callIndex += 1
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (callIndex === 3) {
          // 探测(1) + 任务书(2) 之后：初稿返回长正文后模拟供应商取消
          callbacks.onToken(longDraft)
          callbacks.onError(new Error("Request cancelled"))
          return
        }
        if (prompt.startsWith("你是小说正文断点续写助手")) {
          // 断流自动续写（2026-11-09 多段引擎）：供应商持续取消，续写重试同样失败
          // → 重试耗尽后回退到「保留部分初稿」的旧行为
          callbacks.onError(new Error("Request cancelled"))
          return
        }
        callbacks.onToken("写作任务书内容")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.draftContent).toBe(longDraft)
    expect(deps.reviewChapter).toHaveBeenCalledWith("E:/Novel", longDraft, 3, expect.objectContaining({}))
  })

  it("uses a simplified task brief when stage 2 fails without content", async () => {
    const draft = chapterText("兜底任务书生成的初稿", 3000)
    const finalPolished = chapterText("最终正文", 3000)
    const prompts: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "章纲：第3章 雨夜旧屋"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        prompts.push(prompt)
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          // 首次任务书调用失败（无内容），触发简化兜底任务书
          callbacks.onError(new Error("brief unavailable"))
          return
        }
        callbacks.onToken(prompt.startsWith("你是小说正文最终质检") ? finalPolished : draft)
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.taskBrief).toContain("简化写作任务书")
    expect(result.taskBrief).toContain("生成第3章")
    expect(result.taskBrief).toContain(contextPack.outline)
    expect(result.taskBrief).toContain("章节名称：雨夜旧屋")
    expect(result.finalContent).toMatch(/^# 第3章 雨夜旧屋\n\n最终正文/)
    // prompts[0]=探测、[1]=任务书（失败）、[2]=初稿——初稿 prompt 应携带简化兜底任务书
    expect(prompts[2]).toContain("简化写作任务书")
  })

  it("uses stage-specific reasoning levels and publishes complete stage outputs", async () => {
    const deps = createDeps()
    const stageOutputs: Array<{ stage: string; title: string; content: string }> = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第1章", chapterNumber: 1, llmConfig },
      { onStageOutput: (stage, title, content) => stageOutputs.push({ stage, title, content }) },
      deps,
    )

    // 探测调用（连接测试）不属于阶段序列，按提示词过滤而非额度值——
    // 探测预算已与任务模型测试对齐（4096/32768），再用 256 过滤会漏。
    const overrides = vi.mocked(deps.streamChat).mock.calls
      .filter((call) => !call[1].some((message) => String(message.content).includes("连接测试")))
      .map((call) => call[4])
    // 任务书 low 思考（规划任务，思考理清结构；预算已给到 maxOutputTokens，思考挤不干
    // 输出）；初稿/扩写/返修等执行阶段仍 off：思考 token 与正文共享预算，开思考会把正文
    // 挤成 0 字（GLM flash 实测）；阶段6润色本就 off。
    expect(overrides[0]?.reasoning?.mode).toBe("low")
    expect(overrides[1]?.reasoning?.mode).toBe("off")
    expect(overrides[overrides.length - 1]?.reasoning?.mode).toBe("off")
    expect(overrides[0]?.max_tokens).toBe(12000)
    expect(stageOutputs.map((output) => output.stage)).toEqual([
      "context",
      "task_brief",
      "draft",
      "review",
      "final_polish",
    ])
    expect(stageOutputs.find((output) => output.stage === "draft")?.content).toContain("初稿正文内容")
    expect(stageOutputs.find((output) => output.stage === "final_polish")?.content).toContain("最终去AI味正文")
  })

  it("流异常中断时自动断点续写并拼接（2026-11-09 多段引擎）", async () => {
    const partial = chapterText("初稿正文内容", 1500)
    const continuation = chapterText("续写补全内容", 1600)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是专业小说正文写作助手")) {
          // 模拟通道断流：吐出部分正文后流错误中断
          callbacks.onToken(partial)
          callbacks.onError(new Error("网络中断"))
          return
        }
        if (prompt.startsWith("你是小说正文断点续写助手")) {
          callbacks.onToken(continuation)
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken("最终去AI味正文")
          callbacks.onDone()
          return
        }
        callbacks.onToken("其他阶段输出")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.draftContent).toContain("初稿正文内容")
    expect(result.draftContent).toContain("续写补全内容")
    const calls = vi.mocked(deps.streamChat).mock.calls
    const contCall = calls.find((call) => String(call[1][0]?.content ?? "").startsWith("你是小说正文断点续写助手"))
    expect(contCall).toBeDefined()
    // 续写发生在通道脆弱时刻：思考关闭
    expect(contCall?.[4]?.reasoning?.mode).toBe("off")
  })

  it("续写返回 COMPLETE 哨兵时不追加内容（前文已完整收章）", async () => {
    const partial = chapterText("初稿正文内容", 2800)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是专业小说正文写作助手")) {
          callbacks.onToken(partial)
          callbacks.onError(new Error("网络中断"))
          return
        }
        if (prompt.startsWith("你是小说正文断点续写助手")) {
          callbacks.onToken("〔COMPLETE〕")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken("最终去AI味正文")
          callbacks.onDone()
          return
        }
        callbacks.onToken("其他阶段输出")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.draftContent).toContain("初稿正文内容")
    expect(result.draftContent).not.toContain("COMPLETE")
  })

  it("两段式开关开启：任务书分段规划、拆前后两段、每段 low 思考（2026-11-09 A 实验）", async () => {
    const originalNovelConfig = useWikiStore.getState().novelConfig
    useWikiStore.setState({ novelConfig: { ...originalNovelConfig, deepTwoSegmentMode: true } })
    try {
      const seg1 = chapterText("前半段正文", 1500)
      const seg2 = chapterText("后半段正文", 1600)
      const deps: DeepChapterGenerationDeps = {
        buildContextPack: vi.fn(async () => contextPack),
        contextPackToPrompt: vi.fn(() => "上下文包内容"),
        reviewChapter: vi.fn(async () => []),
        streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
          const prompt = messages.map((message) => String(message.content)).join("\n")
          if (prompt.includes("连接测试")) {
            callbacks.onToken("OK")
            callbacks.onDone()
            return
          }
          if (prompt.startsWith("你是小说写作任务规划助手")) {
            callbacks.onToken("写作任务书内容")
            callbacks.onDone()
            return
          }
          if (prompt.startsWith("你是专业小说正文写作助手")) {
            callbacks.onToken(seg1)
            callbacks.onDone()
            return
          }
          if (prompt.startsWith("你是小说正文断点续写助手")) {
            callbacks.onToken(seg2)
            callbacks.onDone()
            return
          }
          if (prompt.startsWith("你是小说正文最终质检")) {
            callbacks.onToken("最终去AI味正文")
            callbacks.onDone()
            return
          }
          callbacks.onToken("其他阶段输出")
          callbacks.onDone()
        }),
      }

      const result = await runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
        {},
        deps,
      )

      const calls = vi.mocked(deps.streamChat).mock.calls
      const briefCall = calls.find((call) => String(call[1][0]?.content ?? "").startsWith("你是小说写作任务规划助手"))
      const draftCall = calls.find((call) => String(call[1][0]?.content ?? "").startsWith("你是专业小说正文写作助手"))
      const seg2Call = calls.find((call) => String(call[1][0]?.content ?? "").startsWith("你是小说正文断点续写助手"))
      expect(String(briefCall?.[1][0]?.content ?? "")).toContain("【分段规划】")
      expect(String(draftCall?.[1][0]?.content ?? "")).toContain("只写前半段")
      expect(String(seg2Call?.[1][0]?.content ?? "")).toContain("两段式生成的后半段")
      expect(draftCall?.[4]?.reasoning?.mode).toBe("low")
      expect(seg2Call?.[4]?.reasoning?.mode).toBe("low")
      expect(result.draftContent).toContain("前半段正文")
      expect(result.draftContent).toContain("后半段正文")
    } finally {
      useWikiStore.setState({ novelConfig: originalNovelConfig })
    }
  })

  it("自动续写重试耗尽后回退到扩写路径（2026-11-09 多段引擎）", async () => {
    const partial = chapterText("初稿正文内容", 1500)
    const expansion = chapterText("扩写补足后正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是专业小说正文写作助手")) {
          callbacks.onToken(partial)
          callbacks.onError(new Error("网络中断"))
          return
        }
        if (prompt.startsWith("你是小说正文断点续写助手")) {
          // 续写也持续失败：两次重试全部中断
          callbacks.onError(new Error("网络中断"))
          return
        }
        if (prompt.startsWith("你是小说正文扩写补足助手")) {
          callbacks.onToken(expansion)
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken("最终去AI味正文")
          callbacks.onDone()
          return
        }
        callbacks.onToken("其他阶段输出")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    const contCalls = vi.mocked(deps.streamChat).mock.calls.filter((call) =>
      String(call[1][0]?.content ?? "").startsWith("你是小说正文断点续写助手"),
    )
    expect(contCalls).toHaveLength(2)
    expect(result.draftContent).toContain("扩写补足后正文")
  })

  it("正文正常结束但未达字数也触发续写，哨兵退出后走扩写兜底（2026-11-10 扩大触发面）", async () => {
    const shortDraft = chapterText("提前收笔的正文", 2600)
    const expansion = chapterText("扩写补足后正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是专业小说正文写作助手")) {
          // 无异常中断：模型「干净地」提前收笔（finishReason 正常结束但未达软下限）
          callbacks.onToken(shortDraft)
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文断点续写助手")) {
          // 模型自认已完整 → 哨兵退出
          callbacks.onToken("〔COMPLETE〕")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文扩写补足助手")) {
          callbacks.onToken(expansion)
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken("最终去AI味正文")
          callbacks.onDone()
          return
        }
        callbacks.onToken("其他阶段输出")
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    // 触发面扩大：无异常中断，但 2600 < 2700 软下限 → 续写被触发一次
    const contCalls = vi.mocked(deps.streamChat).mock.calls.filter((call) =>
      String(call[1][0]?.content ?? "").startsWith("你是小说正文断点续写助手"),
    )
    expect(contCalls).toHaveLength(1)
    // 模型自认已完整（哨兵）→ 跳过拼接 → 字数仍不足 → 扩写兜底
    expect(result.draftContent).toContain("扩写补足后正文")
    expect(result.draftContent).not.toContain("COMPLETE")
  })

  it("stops before review when the user cancels during draft streaming", async () => {
    const controller = new AbortController()
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        callbacks.onToken(prompt.includes("章节正文") ? chapterText("被停止的正文", 3000) : "写作任务书内容")
        if (prompt.includes("章节正文")) controller.abort()
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
      controller.signal,
    )).rejects.toThrow("已停止生成")

    expect(deps.reviewChapter).not.toHaveBeenCalled()
  })
  it("forwards the stop signal into the review stage", async () => {
    const deps = createDeps()
    const controller = new AbortController()

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
      controller.signal,
    )

    expect(deps.reviewChapter).toHaveBeenCalledWith(
      "E:/Novel",
      expect.any(String),
      3,
      expect.objectContaining({}),
      controller.signal,
    )
  })

  it("retries once after empty streams and aborts with a channel-focused error (zero visible prose)", async () => {
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken(chapterText("最终去AI味正文", 3000))
        }
        // 任务书/初稿/扩写阶段：模拟写作通道返回 200 空流——流正常结束、无报错、零可见 token；
        // 每个阶段（含自动重试）都返回空，最终报"两次返回空响应"
        callbacks.onDone()
      }),
    }

    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
        {},
        deps,
      ),
    ).rejects.toThrow(/阶段3初稿模型服务两次返回空响应/)
    // 初稿两次空响应后应立即终止：不再等注定同样为空的扩写，审稿/润色也不启动
    expect(deps.reviewChapter).not.toHaveBeenCalled()
  })

  it("recovers via the empty-stream retry: first call empty, retry succeeds", async () => {
    let briefCalls = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          briefCalls += 1
          if (briefCalls === 1) {
            // 第一次：模拟写作通道返回 200 空流（服务端故障）
            callbacks.onDone()
            return
          }
          // 自动重试：返回正常任务书
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        const content = prompt.includes("去AI味") || prompt.includes("简单审查")
          ? chapterText("最终去AI味正文")
          : prompt.includes("返修")
            ? chapterText("返修正文内容")
            : chapterText("初稿正文内容")
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )
    // 任务书被调用两次（首次空响应 + 自动重试成功），流程未中断，审稿正常启动
    expect(briefCalls).toBe(2)
    expect(deps.reviewChapter).toHaveBeenCalledTimes(1)
  })

  it("treats the reasoning-only diagnostic error as an empty response and retries", async () => {
    let briefCalls = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          briefCalls += 1
          if (briefCalls === 1) {
            // 第一次：模拟 llm-client 的「有思考无正文」诊断错误（NIM GLM 思考关不掉）
            callbacks.onError(new Error(
              "Model produced 11,931 characters of reasoning / chain-of-thought, but no actual response content. "
              + "This usually means the endpoint hit a thinking-token limit.",
            ))
            return
          }
          // 自动重试：返回正常任务书
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        const content = prompt.includes("去AI味") || prompt.includes("简单审查")
          ? chapterText("最终去AI味正文")
          : prompt.includes("返修")
            ? chapterText("返修正文内容")
            : chapterText("初稿正文内容")
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )
    // reasoning-only 错误被归入空响应并自动重试，流程未中断
    expect(briefCalls).toBe(2)
    expect(deps.reviewChapter).toHaveBeenCalledTimes(1)
  })

  it("aborts before stage 2 after the channel probe fails all retries", async () => {
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
        // 通道探测持续返回空（服务端故障期）：连续 3 次失败后在阶段2之前中止
        callbacks.onDone()
      }),
    }

    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
        {},
        deps,
      ),
    ).rejects.toThrow(/写作通道探测失败（已连续重试 3 次）/)
    // 探测全败即中止：审稿不启动，探测共尝试 3 次（不进入任何生成阶段）
    expect(deps.reviewChapter).not.toHaveBeenCalled()
    expect(deps.streamChat).toHaveBeenCalledTimes(3)
  })

  it("recovers when the first probe attempt is a transient failure", async () => {
    let probeAttempts = 0
    const thinking: string[] = []
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          probeAttempts += 1
          if (probeAttempts === 1) {
            // 第一次探测遭遇瞬时波动（空流），重试后恢复
            callbacks.onDone()
            return
          }
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        callbacks.onToken(chapterText("初稿正文内容"))
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )
    // 首次探测失败但重试通过：流程正常继续，并在思考流里提示瞬时波动
    expect(probeAttempts).toBe(2)
    expect(thinking.join("\n")).toContain("次探测通过")
    expect(deps.reviewChapter).toHaveBeenCalled()
  })

  it("rolls back to the draft when the revision output shrinks below 90% of it", async () => {
    const draft = chapterText("初稿正文内容", 3000)
    const shrunkenRevision = chapterText("被截断的返修输出", 1000)
    const responses = ["写作任务书内容", draft, shrunkenRevision, chapterText("最终去AI味正文")]
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => [
        { severity: "error", type: "length", message: "正文字数严重短缺，必须返修补足。", suggestion: "补足字数", original: "", revised: "" } as never,
      ]),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        callbacks.onToken(responses.shift() ?? "")
        callbacks.onDone()
      }),
    }

    const thinking: string[] = []
    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 返修输出 1000 字 < 初稿 3000 字 × 90%：回退采用初稿，避免字数倒退
    expect(thinking.join("\n")).toContain("疑似返修输出被截断")
    expect(result.finalContent).not.toContain("被截断的返修输出")
    expect(result.revised).toBe(true)
  })

  it("downgrades the output budget on the empty-stream retry", async () => {
    let briefAttempts = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          briefAttempts += 1
          if (briefAttempts === 1) {
            callbacks.onDone()
            return
          }
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        const content = prompt.includes("去AI味") || prompt.includes("简单审查")
          ? chapterText("最终去AI味正文")
          : prompt.includes("返修")
            ? chapterText("返修正文内容")
            : chapterText("初稿正文内容")
        callbacks.onToken(content)
        callbacks.onDone()
      }),
    }

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )
    // 首次任务书用默认档 12000（3000 字档 × 4），空响应重试降档到 8192
    const briefOverrides = vi.mocked(deps.streamChat).mock.calls
      .filter(([, msgs]) => String((msgs?.[0] as { content?: string })?.content ?? "").startsWith("你是小说写作任务规划助手"))
      .map((call) => (call[4] as { max_tokens?: number })?.max_tokens)
    expect(briefOverrides).toEqual([12000, 8192])
  })

  it("aborts with a clear error when draft+expansion both return only a chapter title (empty prose)", async () => {
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken(chapterText("最终去AI味正文", 3000))
        } else if (prompt.includes("章节正文")) {
          // 模拟推理模型只返回章节标题的行为：初稿与扩写两轮都只有标题、没有正文
          callbacks.onToken("# 第3章 归档晨光")
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await expect(
      runDeepChapterGeneration(
        { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
        { onThinking: (content) => thinking.push(content) },
        deps,
      ),
    ).rejects.toThrow(/阶段3正文过短/)
    // 空正文应尽早终止：审稿/润色不应再启动（避免白耗十几分钟超时后交付空章节）
    expect(deps.reviewChapter).not.toHaveBeenCalled()
  })

  it("stage6 forwards reasoning:off override to the provider", async () => {
    const finalPolished = chapterText("最终去AI味正文", 3000)
    let stage6Override: unknown = undefined
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, _signal?: AbortSignal, requestOverrides?: unknown) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          stage6Override = requestOverrides
          callbacks.onToken(finalPolished)
        } else if (prompt.includes("章节正文")) {
          // 初稿/扩写阶段需要返回超过空正文硬门（150 字）的正文，否则深度链路会终止
          callbacks.onToken(chapterText("初稿正文", 3000))
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent).toBe(finalPolished)
    expect(stage6Override).toBeDefined()
    expect((stage6Override as { reasoning?: { mode?: string } })?.reasoning?.mode).toBe("off")
    expect((stage6Override as { max_tokens?: number })?.max_tokens).toBeGreaterThan(0)
  })

  it("stage6 degrades gracefully to currentContent on reasoning-only error", async () => {
    let callIndex = 0
    const stage5Content = chapterText("返修后正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        callIndex += 1
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onError(new Error(
            "Model produced 2,400 characters of reasoning / chain-of-thought, but no actual response content.",
          ))
          return
        }
        if (prompt.includes("章节正文")) {
          callbacks.onToken(stage5Content)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(result.finalContent).toBe(stage5Content)
    expect(callIndex).toBeGreaterThanOrEqual(1)
    expect(thinking.join("\n")).toContain("阶段6")
    expect(thinking.join("\n")).toContain("阶段7：完成")
  })

  it("stage6 degrades gracefully on connection-lost during streaming", async () => {
    const stage5Content = chapterText("返修后正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onError(new Error("Connection lost during streaming. Try again."))
          return
        }
        if (prompt.includes("章节正文")) {
          callbacks.onToken(stage5Content)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
    )

    expect(result.finalContent).toBe(stage5Content)
  })

  it("stage6 user abort is NOT swallowed by fallback", async () => {
    const controller = new AbortController()
    const stage5Content = chapterText("返修后正文", 3000)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks, signal?: AbortSignal) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          controller.abort()
          await new Promise((resolve) => setTimeout(resolve, 0))
          expect(signal?.aborted).toBe(true)
          callbacks.onError(new Error("Request cancelled"))
          return
        }
        if (prompt.includes("章节正文")) {
          callbacks.onToken(stage5Content)
        } else {
          callbacks.onToken("写作任务书内容")
        }
        callbacks.onDone()
      }),
    }

    await expect(runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      {},
      deps,
      controller.signal,
    )).rejects.toThrow("已停止生成")
  })

  it("resumes from after_review and stage6 error degrades instead of failing", async () => {
    const draft = chapterText("阶段4完成后的正文草稿", 3000)
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "写作任务书内容",
      draftContent: draft,
      reviewResults: [],
      reviewStatus: "completed",
    }
    let stage6CallCount = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => {
        throw new Error("resume should not rerun review")
      }),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((m) => String(m.content)).join("\n")
        if (prompt.startsWith("你是小说正文最终质检")) {
          stage6CallCount += 1
          callbacks.onError(new Error("Model produced 1,800 characters of reasoning but no actual response content."))
          return
        }
        callbacks.onToken("unreachable-calls")
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      {
        projectPath: "E:/Novel",
        userRequest: "生成第3章",
        chapterNumber: 3,
        llmConfig,
        resumeCheckpoint: checkpoint,
      },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(stage6CallCount).toBe(1)
    expect(result.finalContent).toBe(draft)
    expect(result.revised).toBe(false)
    expect(result.qualityStatus.polishCompleted).toBe(false)
    expect(thinking.join("\n")).not.toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段7：完成")
    expect(thinking.join("\n")).toContain("正文生成已完成；最终润色未完成")
  })
})

describe("思考标签剥离（流式状态机）", () => {
  it("ThinkTagStripper 跨 token 拆分标签也能剥离思考块", () => {
    const stripper = new ThinkTagStripper()
    const chunks = [
      "# 第3章\n\n",
      "<thi",
      "nking>",
      "用户想要一段很长很长的思考，占满 token 预算。",
      "</think",
      "ing>",
      "\n正文从这里开始，逐步推进冲突。",
    ]
    let out = ""
    for (const chunk of chunks) out += stripper.push(chunk)
    out += stripper.flush()
    expect(out).toBe("# 第3章\n\n\n正文从这里开始，逐步推进冲突。")
    expect(out).not.toContain("thinking")
  })

  it("stripThinkTagsFinal 清理整段残留标签", () => {
    const dirty = "# 标题\n\n<thinking>一堆CoT</thinking>\n\n正文内容。\n\n</thinking>未完成闭合"
    const cleaned = stripThinkTagsFinal(dirty)
    expect(cleaned).not.toContain("<thinking")
    expect(cleaned).not.toContain("</thinking")
    expect(cleaned).toContain("正文内容。")
  })
})

/** 取 mock.streamChat 某次调用的末条消息内容（续写请求的判定与断言用）。 */
function lastMockMessageContent(call: readonly unknown[] | undefined): string {
  const msgs = (call?.[1] ?? []) as ChatMessage[]
  const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined
  return String((last as { content?: string } | undefined)?.content ?? "")
}

// 拼接多段正文用的全局唯一句子生成器：计数器跨用例累加，保证任意 120 字窗口
// 不会重复 3 次，避免误触发 REPEAT_HIT_LIMIT=3 的「重复输出自动停止」检测。
// chapterText 的固定场景仅适合单段返回的用例；多次拼接必须换用本助手。
let uniqueSegmentCounter = 0
function uniqueSegment(prefix: string, chars: number): string {
  let text = prefix
  while (text.length < chars) {
    uniqueSegmentCounter += 1
    text += `盐雾巷${uniqueSegmentCounter}号细节推动人物做出无法回头的选择。`
  }
  return text.slice(0, chars)
}

describe("阶段输出截断续写与 NIM GLM 空响应预算", () => {
  it("draft 输出因额度截断时自动续写并拼接完整正文", async () => {
    const part1 = uniqueSegment("初稿第一段", 2800)
    const part2 = uniqueSegment("续写第二段", 800)
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        const lastMessage = String(messages[messages.length - 1]?.content ?? "")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (lastMessage.includes("上一次输出因额度停止")) {
          // 续写轮：正常收尾
          callbacks.onToken(part2)
          callbacks.onDone({ finishReason: "stop" })
          return
        }
        if (prompt.includes("章节正文")) {
          // 初稿轮：2800 字后被输出额度截断（finishReason=length）
          callbacks.onToken(part1)
          callbacks.onDone({ finishReason: "length" })
          return
        }
        callbacks.onToken(chapterText("最终去AI味正文"))
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 探测 + 任务书 + 初稿 + 续写 + 润色 = 5 次
    expect(deps.streamChat).toHaveBeenCalledTimes(5)
    const continuationCalls = vi.mocked(deps.streamChat).mock.calls.filter((call) =>
      lastMockMessageContent(call).includes("上一次输出因额度停止"),
    )
    expect(continuationCalls).toHaveLength(1)
    // 续写请求携带已输出末尾上下文
    expect(lastMockMessageContent(continuationCalls[0])).toContain(part1.slice(-80))
    // 续写沿用当前预算（默认非 NIM 通道首档 12000）
    expect((continuationCalls[0]?.[4] as { max_tokens?: number } | undefined)?.max_tokens).toBe(12000)
    const joinedThinking = thinking.join("\n")
    // 两段正文都进入阶段3输出（初稿整段 + 续写拼接段）
    expect(joinedThinking).toContain(part1.slice(-80))
    expect(joinedThinking).toContain(part2)
    expect(joinedThinking).toContain("自动续写第 1 轮")
  })

  it("draft 连续截断时最多续写 3 轮，之后保留内容走完流程", async () => {
    const part1 = uniqueSegment("初稿第一段", 2800)
    const cuts = [
      uniqueSegment("续写第一轮", 1500),
      uniqueSegment("续写第二轮", 1500),
      uniqueSegment("续写第三轮", 1500),
    ]
    let continuationRound = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        const lastMessage = String(messages[messages.length - 1]?.content ?? "")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (lastMessage.includes("上一次输出因额度停止")) {
          continuationRound += 1
          // 每轮续写都仍然被截断，验证续写轮数上限
          callbacks.onToken(cuts[continuationRound - 1] ?? "")
          callbacks.onDone({ finishReason: "length" })
          return
        }
        if (prompt.includes("章节正文")) {
          callbacks.onToken(part1)
          callbacks.onDone({ finishReason: "length" })
          return
        }
        callbacks.onToken(chapterText("最终去AI味正文"))
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 探测 + 任务书 + 初稿 + 3 轮续写 + 润色 = 7 次，不发起第 4 轮
    expect(deps.streamChat).toHaveBeenCalledTimes(7)
    expect(continuationRound).toBe(3)
    const continuationCalls = vi.mocked(deps.streamChat).mock.calls.filter((call) =>
      lastMockMessageContent(call).includes("上一次输出因额度停止"),
    )
    expect(continuationCalls).toHaveLength(3)
    // 第 3 轮续写请求携带此前已输出内容的末尾（含第 2 轮内容）
    expect(lastMockMessageContent(continuationCalls[2])).toContain(cuts[1].slice(-80))
    const joinedThinking = thinking.join("\n")
    // 三轮续写内容全部拼接进阶段3输出
    expect(joinedThinking).toContain("续写第三轮")
    expect(joinedThinking).toContain(cuts[2].slice(-80))
    expect(joinedThinking).toContain("自动续写第 3 轮")
  })

  it("NIM 空响应按通用规则重试（不再按模型名保持 32768）", async () => {
    const nimLlmConfig = {
      provider: "custom",
      apiKey: "test-key",
      model: "z-ai/glm-5.3-flash",
      ollamaUrl: "",
      customEndpoint: "https://integrate.api.nvidia.com/v1",
      maxContextSize: 120000,
      reasoning: { mode: "high" },
    } satisfies LlmConfig
    let draftAttempts = 0
    const deps: DeepChapterGenerationDeps = {
      buildContextPack: vi.fn(async () => contextPack),
      contextPackToPrompt: vi.fn(() => "上下文包内容"),
      reviewChapter: vi.fn(async () => []),
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("连接测试")) {
          callbacks.onToken("OK")
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说正文最终质检")) {
          callbacks.onToken(chapterText("最终去AI味正文"))
          callbacks.onDone()
          return
        }
        if (prompt.startsWith("你是小说写作任务规划助手")) {
          callbacks.onToken("写作任务书内容")
          callbacks.onDone()
          return
        }
        if (prompt.includes("章节正文")) {
          draftAttempts += 1
          if (draftAttempts === 1) {
            // 首次：NIM 空响应（流正常结束但正文 0 字）
            callbacks.onDone()
            return
          }
          callbacks.onToken(chapterText("初稿正文内容"))
          callbacks.onDone()
          return
        }
        callbacks.onToken(chapterText("最终去AI味正文"))
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig: nimLlmConfig },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    // 探测 + 任务书 + 初稿×2（空响应重试） + 润色 = 5 次
    expect(deps.streamChat).toHaveBeenCalledTimes(5)
    // 2026-11-26 通用化：额度不再按模型名特判。NIM 首档按任务性质取 12000，
    // 真空响应按通用规则降档重试（不再保持 32768）。
    const draftOverrides = vi.mocked(deps.streamChat).mock.calls
      .filter(([, msgs]) => (msgs?.length ?? 0) === 1 && String((msgs?.[0] as { content?: string })?.content ?? "").includes("章节正文"))
      .map((call) => (call[4] as { max_tokens?: number } | undefined)?.max_tokens)
    expect(draftOverrides).toEqual([12000, 8192])
    const joinedThinking = thinking.join("\n")
    expect(joinedThinking).toContain("自动重试一次")
    expect(joinedThinking).toContain("输出预算降档")
  })
})
