import { fetchEmbedding, getLastEmbeddingError } from "@/lib/embedding"
import { streamChat } from "@/lib/llm-client"
import { isDirectRerankEndpoint, requestDirectRerank } from "@/lib/rerank-api"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import type { EmbeddingConfig, LlmConfig, RerankConfig } from "@/stores/wiki-store"

// 连通性测试超时。NVIDIA NIM 等免费通道排队/冷启动常需 30~90 秒（2026-11-05 实测），
// 旧值 30 秒会把"慢但可用"误判为不可用。放宽到 95 秒，略长于 llm-client 的 90 秒
// 首 token 超时，让更明确的"首字响应超时"错误优先上报。
const TEST_TIMEOUT_MS = 95_000
const TEST_TIMEOUT_SECONDS = Math.round(TEST_TIMEOUT_MS / 1000)

export interface LlmModelTestResult {
  model: string
  content: string
}

export interface EmbeddingModelTestResult {
  model: string
  dimensions: number
  /** 本地 ONNX 模式下实际使用的推理设备；API 模式无此字段。 */
  device?: "webgpu" | "wasm"
}

export interface RerankModelTestResult {
  model: string
  content: string
  usedMainLlm: boolean
}

function ensureModel(model: string, emptyMessage: string): string {
  const trimmed = model.trim()
  if (!trimmed) {
    throw new Error(emptyMessage)
  }
  return trimmed
}

export function normalizeModelTestError(error: Error): Error {
  const message = error.message

  if (/insufficient account balance/i.test(message)) {
    return new Error("当前中转站账户余额不足，或该模型没有可用额度，请先充值或切换可用模型。")
  }

  if (/client not allowed/i.test(message)) {
    return new Error("当前中转站限制了客户端来源，拒绝了桌面端、浏览器或常见 SDK 请求。请联系中转站放开通用 OpenAI 兼容 API，或切换可直连的中转站。")
  }

  const unavailableFunction = extractUnavailableFunction(message)
  if (unavailableFunction) {
    return new Error(
      `当前账号无权使用这个 NVIDIA 模型，或填写的模型 ID 不存在。服务端返回的 function id 为 ${unavailableFunction}。请先从“拉取模型列表”里重新选择可用模型，或到 NVIDIA 控制台确认该账号已开通这个 embedding 模型。`,
    )
  }

  const unsupportedModel = extractUnsupportedModel(message)
  if (unsupportedModel || (/HTTP 404/i.test(message) && /模型|model/i.test(message))) {
    return new Error(
      `当前接口不支持所选模型${unsupportedModel ? ` ${unsupportedModel}` : ""}。请从模型下拉框选择已拉取到的模型，或向中转站确认正确模型 ID。`,
    )
  }

  return error
}

function extractUnsupportedModel(message: string): string | null {
  const patterns = [
    /不支持所选模型\s*["“]?([^"”\s，,]+)/i,
    /unsupported(?: selected)? model\s*["']?([^"'\s,}]+)/i,
    /model\s+["']?([^"'\s,}]+)["']?\s+(?:is\s+)?(?:not found|not supported)/i,
  ]

  for (const pattern of patterns) {
    const matched = message.match(pattern)?.[1]?.trim()
    if (matched) return matched
  }
  return null
}

function extractUnavailableFunction(message: string): string | null {
  const matched = message.match(/Function\s+'([^']+)'\s*:\s*Not found for account/i)?.[1]?.trim()
  return matched || null
}

async function resolveChatModelConfig(config: LlmConfig): Promise<{ config: LlmConfig; model: string }> {
  const explicitModel = config.model.trim()
  if (explicitModel) {
    return { config, model: explicitModel }
  }

  if (config.provider === "claude-code" || config.provider === "codex-cli") {
    const result = await fetchLlmModelList(config)
    const model = ensureModel(
      result.models[0] ?? "",
      "请先在本地 CLI 中设置默认模型，或在软件里手动填写模型后再测试。",
    )
    return {
      config: { ...config, model },
      model,
    }
  }

  return {
    config,
    model: ensureModel(explicitModel, "请先填写模型名称后再测试。"),
  }
}

async function runChatModelTest(config: LlmConfig, prompt: string): Promise<LlmModelTestResult> {
  const resolved = await resolveChatModelConfig(config)
  let content = ""
  let streamError: Error | null = null
  let timedOut = false

  const controller = new AbortController()
  const timerId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, TEST_TIMEOUT_MS)

  try {
    await streamChat(
      resolved.config,
      [{ role: "user", content: prompt }],
      {
        onToken: (token) => {
          content += token
        },
        onDone: () => undefined,
        onError: (error) => {
          streamError = error
        },
      },
      controller.signal,
      {
        temperature: 0,
        max_tokens: 80,
      },
    )
  } finally {
    clearTimeout(timerId)
  }

  if (streamError) {
    throw normalizeModelTestError(streamError)
  }

  const trimmed = content.trim()
  if (!trimmed) {
    // 明确区分"超时"与"空内容"：超时不要报成"已连接但没有内容"。
    if (timedOut) {
      throw new Error(
        `模型 ${resolved.model} 在 ${TEST_TIMEOUT_SECONDS} 秒内没有返回任何内容（响应超时）。`
        + "常见原因是该服务排队/负载高，或该模型在服务端暂不可用；可稍后重试或更换模型。",
      )
    }
    throw new Error("模型已连接，但没有返回可用内容。")
  }

  return {
    model: resolved.model,
    content: trimmed,
  }
}

function extractJsonObject(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const candidate = fenced?.match(/\{[\s\S]*\}/)?.[0] ?? raw.match(/\{[\s\S]*\}/)?.[0]
  if (!candidate) {
    throw new Error("模型返回了内容，但不是可用的 JSON 结果。")
  }
  return candidate
}

function resolveRerankTestConfig(llmConfig: LlmConfig, rerankConfig: RerankConfig): {
  config: LlmConfig
  model: string
  usedMainLlm: boolean
} {
  if (rerankConfig.useMainLlm) {
    const model = ensureModel(llmConfig.model, "请先配置主模型后再测试重排模型。")
    return {
      config: { ...llmConfig, reasoning: { mode: "off" } },
      model,
      usedMainLlm: true,
    }
  }

  const model = ensureModel(rerankConfig.model, "请先填写重排模型名称后再测试。")
  if (/embedding/i.test(model)) {
    throw new Error("当前填写的更像是嵌入模型。重排模型需要可生成 JSON 的聊天模型，不能使用嵌入模型。")
  }
  return {
    config: {
      provider: rerankConfig.provider,
      apiKey: rerankConfig.apiKey,
      model,
      ollamaUrl: rerankConfig.ollamaUrl,
      customEndpoint: rerankConfig.customEndpoint,
      apiMode: rerankConfig.provider === "custom" ? rerankConfig.apiMode : undefined,
      maxContextSize: Math.min(llmConfig.maxContextSize ?? 65_536, 65_536),
      reasoning: { mode: "off" },
    },
    model,
    usedMainLlm: false,
  }
}

export async function testSettingsLlmModel(config: LlmConfig): Promise<LlmModelTestResult> {
  return runChatModelTest(
    config,
    "你正在执行模型连通性测试。请只回答“模型测试成功”。",
  )
}

export async function testSettingsEmbeddingModel(config: EmbeddingConfig): Promise<EmbeddingModelTestResult> {
  // 本地 ONNX 模式：不需要 endpoint/model 名称，直接加载目录并跑一条测试向量。
  if (config.provider === "local-onnx") {
    const dir = config.localModelDir?.trim()
    if (!dir) {
      throw new Error("请先选择本地模型目录后再测试。")
    }
    const vector = await fetchEmbedding(
      "这是一段用于测试嵌入模型可用性的短文本。",
      config,
      1,
      "query",
    )
    if (!vector || vector.length === 0) {
      throw new Error(
        getLastEmbeddingError()
        ?? "本地模型没有返回有效向量，请检查模型目录是否完整。",
      )
    }
    const { getLocalPipelineDevice } = await import("./embedding/local-onnx")
    return {
      model: config.localModelDir ?? "本地 ONNX 模型",
      dimensions: vector.length,
      device: getLocalPipelineDevice() ?? undefined,
    }
  }

  const model = ensureModel(config.model, "请先填写嵌入模型名称后再测试。")
  if (!config.endpoint.trim()) {
    throw new Error("请先填写嵌入接口地址后再测试。")
  }

  const vector = await fetchEmbedding(
    "这是一段用于测试嵌入模型可用性的短文本。",
    config,
    1,
    "query",
  )

  if (!vector || vector.length === 0) {
    throw normalizeModelTestError(
      new Error(
        getLastEmbeddingError()
        ?? "嵌入模型没有返回有效向量，请检查接口、密钥和模型名称。",
      ),
    )
  }

  return {
    model,
    dimensions: vector.length,
  }
}

export async function testSettingsRerankModel(
  llmConfig: LlmConfig,
  rerankConfig: RerankConfig,
): Promise<RerankModelTestResult> {
  const { config, model, usedMainLlm } = resolveRerankTestConfig(llmConfig, rerankConfig)
  if (isDirectRerankEndpoint(config)) {
    const directResults = await requestDirectRerank(
      config,
      "主角寻找关键线索",
      [
        "主角在旧仓库翻到了旧地图，并确认线索来源。",
        "配角讨论午饭吃什么，与寻找线索无关。",
      ],
      AbortSignal.timeout(TEST_TIMEOUT_MS),
    )
    if (!Array.isArray(directResults) || directResults.length === 0 || directResults[0]?.index === undefined) {
      throw new Error("重排模型已返回内容，但结果格式不正确。")
    }
    return {
      model,
      content: JSON.stringify(directResults),
      usedMainLlm,
    }
  }

  let result: LlmModelTestResult
  try {
    result = await runChatModelTest(
      config,
      [
        "你正在执行重排模型测试。",
        "请根据查询将候选结果按相关性排序，只返回 JSON。",
        '返回格式必须是：{"order":[{"id":"a","score":1},{"id":"b","score":0.5}]}',
        "查询：主角寻找关键线索",
        "候选：",
        JSON.stringify([
          { id: "a", title: "主角在旧仓库找到线索", snippet: "主角在旧仓库翻到了旧地图，并确认线索来源。" },
          { id: "b", title: "配角午饭安排", snippet: "配角讨论午饭吃什么，与查找线索无关。" },
        ], null, 2),
      ].join("\n"),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/reasoning \/ chain-of-thought/i.test(message)) {
      return {
        model,
        content:
          "模型已连通，但它只输出了思考过程，没有输出最终 JSON 结果。" +
          "这类模型不适合作为重排模型，建议换成更稳定遵循指令的非推理模型。",
        usedMainLlm,
      }
    }
    throw error
  }

  try {
    const jsonText = extractJsonObject(result.content)
    const parsed = JSON.parse(jsonText) as { order?: Array<{ id?: string }> }
    if (!Array.isArray(parsed.order) || parsed.order.length === 0 || !parsed.order[0]?.id) {
      throw new Error("重排模型返回了内容，但结果格式不正确。")
    }
  } catch {
    const connectivityResult = await runChatModelTest(
      config,
      "你正在执行重排模型连通性测试。请只回答“重排模型测试成功”。",
    )
    return {
      model,
      content:
        `${connectivityResult.content}\n\n` +
        "注意：模型已连通，但没有严格按 JSON 返回重排结果。实际重排时可能退回原始顺序，建议换一个更遵循指令的模型。",
      usedMainLlm,
    }
  }

  return {
    model,
    content: result.content,
    usedMainLlm,
  }
}
