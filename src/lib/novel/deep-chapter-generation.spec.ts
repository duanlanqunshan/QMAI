import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { ContextPack } from "./context-engine"
import type { NovelReviewResult } from "./review-adapter"
import type { ReviewChapterStatus } from "./review-adapter"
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
      const content = prompt.includes("简单审查") || prompt.includes("去AI味")
        ? responses[3]
        : prompt.includes("返修")
          ? responses[2]
          : prompt.includes("正文")
            ? responses[1]
            : responses[0]
      callbacks.onToken(content)
      callbacks.onDone()
    }),
  }
}

describe("runDeepChapterGeneration", () => {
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

  it("publishes stage results into thinking and returns the final simple review result when review passes", async () => {
    const deps = createDeps()
    const thinking: string[] = []

    const result = await runDeepChapterGeneration(
      { projectPath: "E:/Novel", userRequest: "生成第3章", chapterNumber: 3, llmConfig },
      { onThinking: (content) => thinking.push(content) },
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
    expect(reviewStage?.title).toContain("未完成")
    expect(reviewStage?.title).not.toContain("AI审稿 ✅")
    expect(reviewStage?.content).toContain("审稿接口超时")
    expect(result.finalContent).toContain("最终去AI味正文")
    expect(stages.find((stage) => stage.title.includes("终稿复核"))?.content).toContain("终稿复核超时")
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

    const finalStage = stages.find((stage) => stage.title.includes("终稿复核"))
    expect(finalStage?.content).toContain("终稿一致性复核")
    expect(finalStage?.content).toContain("通过")
    expect(finalStage?.title).toContain("终稿复核 ✅")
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
    expect(reviewStage?.title).toContain("未完成")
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
    expect(stages.find((stage) => stage.title.includes("AI审稿"))?.title).toContain("✅")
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
    expect(stages.find((stage) => stage.title.includes("AI审稿"))?.title).toContain("✅")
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
      { onThinking: (content) => thinking.push(content) },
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
      { onThinking: (content) => thinking.push(content) },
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
    expect(deps.streamChat).toHaveBeenCalledTimes(5)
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

    const overrides = vi.mocked(deps.streamChat).mock.calls
      .map((call) => call[4])
      .filter((override) => !String(override?.max_tokens ?? "").includes("256"))
      .filter((override) => override?.max_tokens !== 256)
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
    expect(thinking.join("\n")).not.toContain("阶段1：上下文分析")
    expect(thinking.join("\n")).toContain("阶段5：无需自动返修")
    expect(thinking.join("\n")).toContain("阶段7：完成")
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
