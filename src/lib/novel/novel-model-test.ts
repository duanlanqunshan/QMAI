import { streamChat, fetchChatCompletion } from "@/lib/llm-client"
import { resolveNovelModelConfig } from "@/lib/novel/model-resolver"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

export type TestableNovelModelTask = "writing" | "review" | "summary" | "extract" | "materialImport"

export interface NovelModelTestResult {
  model: string
  content: string
  usedFallbackModel: boolean
  inheritedProvider: LlmConfig["provider"]
  usedDedicatedLlm: boolean
}

const TEST_PROMPTS: Record<TestableNovelModelTask, string> = {
  writing: "你正在执行小说写作模型测试。请只回复\u201C写作模型测试成功\u201D。",
  review: "你正在执行小说审稿模型测试。请只回复\u201C审稿模型测试成功\u201D。",
  summary: "你正在执行小说摘要模型测试。请只回复\u201C摘要模型测试成功\u201D。",
  extract: "你正在执行小说资料提取模型测试。请只回复\u201C提取模型测试成功\u201D。",
  materialImport: "你正在执行小说原始材料批量导入模型测试。请只回复\u201C原始材料导入模型测试成功\u201D。",
}

export async function testNovelModel(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  taskType: TestableNovelModelTask,
): Promise<NovelModelTestResult> {
  const resolved = resolveNovelModelConfig(llmConfig, novelConfig, taskType)
  const effectiveConfig = resolved.config
  const model = resolved.model.trim()
  if (!model) {
    throw new Error("\u8BF7\u5148\u914D\u7F6E\u4E3B\u6A21\u578B\u6216\u5F53\u524D\u5C0F\u8BF4\u4E13\u7528\u6A21\u578B\u540E\u518D\u6D4B\u8BD5\u3002")
  }

  const testOverrides = { temperature: 0.6 }

  let content = ""
  let streamError: Error | null = null

  const testMessages = [{ role: "user" as const, content: TEST_PROMPTS[taskType] }]

  await streamChat(
    effectiveConfig,
    testMessages,
    {
      onToken: (token) => {
        content += token
      },
      onDone: () => undefined,
      onError: (error) => {
        streamError = error
      },
    },
    AbortSignal.timeout(30000),
    testOverrides,
  )

  if (streamError) {
    throw streamError
  }

  let trimmed = content.trim()

  if (!trimmed) {
    try {
      trimmed = await fetchChatCompletion(
        effectiveConfig,
        testMessages,
        AbortSignal.timeout(30000),
        testOverrides,
      )
    } catch (fallbackErr) {
      throw new Error(
        "\u6D41\u5F0F\u548C\u975E\u6D41\u5F0F\u8BF7\u6C42\u5747\u672A\u8FD4\u56DE\u5185\u5BB9\u3002" +
        (fallbackErr instanceof Error ? `\u975E\u6D41\u5F0F\u56DE\u9000\u9519\u8BEF\uFF1A${fallbackErr.message}` : "") +
        "\u3002\u90E8\u5206\u6A21\u578B\u4E0D\u652F\u6301\u6D41\u5F0F\u8F93\u51FA\uFF08\u5982 NVIDIA NIM \u67D0\u4E9B\u6A21\u578B\uFF09\uFF0C\u8BF7\u5C1D\u8BD5\u5207\u6362\u6A21\u578B\u6216\u68C0\u67E5\u7AEF\u70B9\u914D\u7F6E\u3002",
      )
    }
  }

  return {
    model,
    content: trimmed,
    usedFallbackModel: resolved.usedFallbackModel,
    inheritedProvider: effectiveConfig.provider,
    usedDedicatedLlm: resolved.usedDedicatedLlm,
  }
}
