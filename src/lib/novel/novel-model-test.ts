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

/**
 * 连通性测试超时。NVIDIA NIM 等免费通道排队/冷启动常需 30~90 秒，
 * 旧值 30 秒会把"慢但可用"误判为不可用（2026-11-05 用户实测：NIM 上同一模型
 * OpenCode 能用、本应用 30 秒超时失败）。这里放宽到 95 秒，略长于 llm-client 的
 * 90 秒首 token 超时，让更明确的"首字响应超时"错误优先上报。
 */
const TEST_TIMEOUT_MS = 95_000
const TIMEOUT_SECONDS = Math.round(TEST_TIMEOUT_MS / 1000)

export async function testNovelModel(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  taskType: TestableNovelModelTask,
): Promise<NovelModelTestResult> {
  const resolved = resolveNovelModelConfig(llmConfig, novelConfig, taskType)
  const effectiveConfig = resolved.config
  const model = resolved.model.trim()
  if (!model) {
    throw new Error("请先配置主模型或当前小说专用模型后再测试。")
  }

  const testOverrides = { temperature: 0.6 }
  const testMessages = [{ role: "user" as const, content: TEST_PROMPTS[taskType] }]

  let content = ""
  let streamError: Error | null = null
  let streamTimedOut = false

  const streamController = new AbortController()
  const streamTimerId = setTimeout(() => {
    streamTimedOut = true
    streamController.abort()
  }, TEST_TIMEOUT_MS)

  try {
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
      streamController.signal,
      testOverrides,
    )
  } finally {
    clearTimeout(streamTimerId)
  }

  if (streamError) {
    throw streamError
  }

  // 调用方自身超时（llm-client 首 token 超时未能先报出的兜底）：明确报超时，
  // 不再走"空内容→非流式回退"路径产生"用户中止"这类难懂文案。
  if (streamTimedOut && !content.trim()) {
    throw new Error(
      `模型 ${model} 在 ${TIMEOUT_SECONDS} 秒内没有返回任何内容（响应超时）。`
      + "常见原因是该服务排队/负载高，或该模型在服务端暂不可用；可稍后重试或更换模型。",
    )
  }

  let trimmed = content.trim()

  if (!trimmed) {
    const fallbackController = new AbortController()
    let fallbackTimedOut = false
    const fallbackTimerId = setTimeout(() => {
      fallbackTimedOut = true
      fallbackController.abort()
    }, TEST_TIMEOUT_MS)
    try {
      trimmed = await fetchChatCompletion(
        effectiveConfig,
        testMessages,
        fallbackController.signal,
        testOverrides,
      )
    } catch (fallbackErr) {
      const detail = fallbackTimedOut
        ? `在 ${TIMEOUT_SECONDS} 秒内没有返回任何内容（响应超时）`
        : fallbackErr instanceof Error
          ? fallbackErr.message
          : String(fallbackErr)
      throw new Error(
        `流式和非流式请求均未返回内容。非流式回退错误：${detail}。`
        + "常见原因是该服务排队/负载高，或该模型在服务端暂不可用；可稍后重试或更换模型。",
      )
    } finally {
      clearTimeout(fallbackTimerId)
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
