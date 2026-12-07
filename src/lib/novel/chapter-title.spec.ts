import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import type { ContextPack } from "./context-engine"
import {
  buildChapterTitlePrompt,
  extractUserSpecifiedChapterTitle,
  generateChapterTitleCandidates,
  sanitizeChapterTitleCandidates,
} from "./chapter-title"

const contextPack = {
  soulDoc: "悬疑、克制、以证据推进。",
  writingStyle: "短句、冷峻、重视物件意象。",
  outline: "第一卷围绕敛骨房的交接秩序展开。",
} as ContextPack

const llmConfig: LlmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-writing-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
}

describe("chapter title helpers", () => {
  it("过滤纯章号、模板化标题、已有标题和候选内重复", () => {
    expect(sanitizeChapterTitleCandidates(
      "1. 第2章\n2. 暗流涌动\n3. 第八人\n4. 戌末报单\n5. 戌末报单\n6. 车底夹层",
      ["第八人"],
    )).toEqual(["戌末报单", "车底夹层"])
  })

  it("识别用户明确指定的标题并忽略纯章号", () => {
    expect(extractUserSpecifiedChapterTitle("生成第3章，章节标题：戌末报单")).toBe("戌末报单")
    expect(extractUserSpecifiedChapterTitle("生成第3章，章节标题：第3章")).toBeNull()
    expect(extractUserSpecifiedChapterTitle("生成第3章，章节标题：第3章 戌末报单")).toBe("戌末报单")
  })

  it("候选自带章号时剥离前缀，避免拼成双章号", () => {
    expect(sanitizeChapterTitleCandidates("1. 第2章 戌末报单\n2. #第2章 车底夹层"))
      .toEqual(["戌末报单", "车底夹层"])
  })

  it("命名提示包含正文、章纲、风格、卷幕与既有标题样本", () => {
    const prompt = buildChapterTitlePrompt({
      chapterNumber: 2,
      finalContent: "# 第2章\n\n巡役带着戌末报单前来。",
      taskBrief: "核心冲突：七签八人与提前报单。",
      contextPack,
      existingTitles: ["尸台醒来"],
    })

    expect(prompt).toContain("巡役带着戌末报单")
    expect(prompt).toContain("七签八人与提前报单")
    expect(prompt).toContain("悬疑、克制")
    expect(prompt).toContain("第一卷")
    expect(prompt).toContain("尸台醒来")
    expect(prompt).toContain("不要泄露后续章节")
  })

  it("短请求只生成候选，过滤后返回可用标题", async () => {
    const streamChat = vi.fn(async (_config: LlmConfig, _messages: ChatMessage[], callbacks: StreamCallbacks) => {
      callbacks.onToken("1. 第八人\n2. 戌末报单\n3. 暗流涌动")
      callbacks.onDone()
    })

    const result = await generateChapterTitleCandidates({
      llmConfig,
      chapterNumber: 2,
      finalContent: "巡役带着戌末报单前来。",
      taskBrief: "核心冲突：提前报单。",
      contextPack,
      existingTitles: ["第八人"],
      streamChat,
    })

    expect(result).toEqual(["戌末报单"])
    expect(streamChat).toHaveBeenCalledWith(
      llmConfig,
      expect.any(Array),
      expect.any(Object),
      expect.any(AbortSignal),
      { max_tokens: 512, temperature: 0.6, reasoning: { mode: "low" } },
    )
  })
})
