import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage, StreamCallbacks } from "@/lib/llm-client"
import {
  runDeepOutlineGeneration,
  type DeepOutlineGenerationDeps,
} from "./deep-outline-generation"

const llmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" },
} satisfies LlmConfig

function createDeps(): DeepOutlineGenerationDeps {
  return {
    streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
      const prompt = messages.map((message) => String(message.content)).join("\n")
      const content = prompt.includes("自检")
        ? "结论：通过\n大纲承接合理。"
        : prompt.includes("草稿")
          ? "## 第八章细纲\n主角根据上一章线索进入旧屋。"
          : "大纲任务书：承接第七章，生成第八章细纲。"
      callbacks.onToken(content)
      callbacks.onDone()
    }),
  }
}

describe("runDeepOutlineGeneration", () => {
  it("falls back safely when outline context is missing", async () => {
    const deps = createDeps()
    const thinking: string[] = []
    const final: string[] = []

    const result = await runDeepOutlineGeneration(
      {
        llmConfig,
        userRequest: "生成第八章细纲",
        context: undefined as unknown as string,
        historyMessages: undefined,
      },
      {
        onThinking: (content) => thinking.push(content),
        onFinalContent: (content) => final.push(content),
      },
      deps,
    )

    expect(result.finalContent).toContain("第八章细纲")
    expect(final.join("")).toContain("第八章细纲")
    expect(thinking.join("\n")).toContain("阶段1：大纲上下文分析")
    expect(thinking.join("\n")).toContain("未读取到现有大纲或章节上下文")
  })

  it("publishes staged outline thinking and returns the final outline", async () => {
    const deps = createDeps()
    const thinking: string[] = []
    const final: string[] = []

    const result = await runDeepOutlineGeneration(
      {
        llmConfig,
        userRequest: "生成第八章细纲",
        context: "已有大纲：第七章结尾，主角拿到锈钥匙。",
        historyMessages: [],
      },
      {
        onThinking: (content) => thinking.push(content),
        onFinalContent: (content) => final.push(content),
      },
      deps,
    )

    expect(result.finalContent).toContain("第八章细纲")
    expect(final.join("")).toContain("第八章细纲")
    expect(thinking.join("\n")).toContain("阶段1：大纲上下文分析")
    expect(thinking.join("\n")).toContain("阶段2：大纲任务书")
    expect(thinking.join("\n")).toContain("阶段3：大纲草稿")
    expect(thinking.join("\n")).toContain("阶段4：大纲自检")
  })

  it("streams outline stage content into thinking while each stage is generating", async () => {
    const deps: DeepOutlineGenerationDeps = {
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        const prompt = messages.map((message) => String(message.content)).join("\n")
        if (prompt.includes("自检")) {
          callbacks.onToken("结论")
          callbacks.onToken("：通过")
        } else if (prompt.includes("草稿")) {
          callbacks.onToken("草稿第一段")
          callbacks.onToken("草稿第二段")
        } else {
          callbacks.onToken("任务书第一段")
          callbacks.onToken("任务书第二段")
        }
        callbacks.onDone()
      }),
    }
    const thinking: string[] = []

    await runDeepOutlineGeneration(
      {
        llmConfig,
        userRequest: "生成第八章细纲",
        context: "已有大纲：第七章结尾，主角拿到锈钥匙。",
        historyMessages: [],
      },
      { onThinking: (content) => thinking.push(content) },
      deps,
    )

    expect(thinking).toContain("## 阶段2：大纲任务书\n任务书第一段")
    expect(thinking).toContain("## 阶段2：大纲任务书\n任务书第一段任务书第二段")
    expect(thinking).toContain("## 阶段3：大纲草稿\n草稿第一段")
    expect(thinking).toContain("## 阶段4：大纲自检\n结论")
  })

  it("reports the exact messages sent for the current deep-outline stage", async () => {
    const calls: ChatMessage[][] = []
    const deps: DeepOutlineGenerationDeps = {
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        calls.push(messages)
        const prompt = messages.map((message) => String(message.content)).join("\n")
        callbacks.onToken(prompt.includes("自检") ? "通过" : prompt.includes("草稿") ? "草稿" : "任务书")
        callbacks.onDone()
      }),
    }
    const reported: number[] = []
    const stageReports: Array<[string, number]> = []

    await runDeepOutlineGeneration(
      {
        llmConfig,
        userRequest: "生成细纲",
        context: "已有上下文",
        systemPrompt: "system prompt",
        historyMessages: [{ role: "user", content: "history not sent as a separate message" }],
      },
      {
        onPromptReport: (chars) => reported.push(chars),
        onStagePromptReport: (stage, chars) => stageReports.push([stage, chars]),
      },
      deps,
    )

    const messageChars = (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + message.content.length, 0)
    expect(reported).toEqual([messageChars(calls[1])])
    expect(reported).toHaveLength(1)
    expect(stageReports).toEqual([
      ["taskBrief", messageChars(calls[0])],
      ["draft", messageChars(calls[1])],
      ["selfCheck", messageChars(calls[2])],
    ])
  })

  it("fits every deep-outline stage within its character budget", async () => {
    const calls: ChatMessage[][] = []
    const deps: DeepOutlineGenerationDeps = {
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        calls.push(messages)
        callbacks.onToken("完成")
        callbacks.onDone()
      }),
    }

    await runDeepOutlineGeneration({
      llmConfig,
      userRequest: "用户要求：生成细纲",
      context: "重要项目上下文。".repeat(100),
      systemPrompt: "系统资料。".repeat(20),
      historyMessages: [{ role: "user", content: "历史消息。".repeat(100) }],
      contextBudgetChars: 500,
    }, {}, deps)

    expect(calls).toHaveLength(3)
    for (const messages of calls) {
      expect(messages.reduce((sum, message) => sum + message.content.length, 0)).toBeLessThanOrEqual(500)
    }
  })

  it("keeps the actual user request when the system prompt consumes most of the stage budget", async () => {
    const calls: ChatMessage[][] = []
    const deps: DeepOutlineGenerationDeps = {
      streamChat: vi.fn(async (_config: LlmConfig, messages: ChatMessage[], callbacks: StreamCallbacks) => {
        calls.push(messages)
        callbacks.onToken("ok")
        callbacks.onDone()
      }),
    }
    const systemPrompt = "系统规则。".repeat(15)
    const userRequest = "保留主角秘密并生成新章纲。"

    await runDeepOutlineGeneration({
      llmConfig,
      userRequest,
      context: "项目上下文。".repeat(40),
      systemPrompt,
      contextBudgetChars: 28,
    }, {}, deps)

    expect(calls).toHaveLength(3)
    for (const messages of calls) {
      expect(messages.reduce((sum, message) => sum + message.content.length, 0)).toBeLessThanOrEqual(28)
      const combined = messages.map((message) => message.content).join("\n")
      expect(combined).toContain("用户要求：保留主角")
    }
  })
})
