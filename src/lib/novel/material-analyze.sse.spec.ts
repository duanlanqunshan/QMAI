import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import { analyzeSingleMaterial } from "./material-analyze"
import { buildPlanJson, buildStructuredSettingsDoc } from "./material-analyze.fixtures"

/**
 * 复现测试（Block B）：真实 streamChat + 真实 provider 解析，
 * 仅把 HTTP 层（tauri-fetch）替换为 SSE 流模拟，验证结构计划管线在
 * 真实流式读取管线（getReader + TextDecoder + 逐行 parseStream）下正常工作，
 * 且跨块多字节字符正确解码。
 *
 * 2026-11-07 适配：设定路径改为「结构计划」后，模型响应从含全文的巨型 JSON
 * 缩为纯 id→分类的小计划——本文件验证：
 *   1. 计划 JSON 经任意 8KB 字节切块（会切在 UTF-8 多字节字符中间）+
 *      每事件 24 字符增量的真实流式管线后，逐字提取出的内容仍与原文一致；
 *   2. reasoning_content 前置（思考型模型）不影响计划解析；
 *   3. 计划响应被截断时，括号扫描抢救出前面的完整对象 + 启发式兜底补全覆盖，
 *      内容不丢（旧路径此处整块报废）。
 *
 * 2026-11-07 分批修订：30×1500 文档（45000 字符）→ 多批计划请求。httpFetch 因此必须
 * 用 mockImplementation 每次返回全新 Response——Response body 流只能读一次，
 * mockResolvedValue 复用同一 Response 会在第二批锁死（bodyUsed=true）。
 */

const { httpFetch } = vi.hoisted(() => ({ httpFetch: vi.fn() }))

vi.mock("../tauri-fetch", () => ({
  getHttpFetch: async () => httpFetch,
  isFetchNetworkError: () => false,
}))
vi.mock("../local-cli-config", () => ({
  resolveRuntimeLocalCliConfig: async (config: unknown) => config,
}))
vi.mock("./model-resolver", () => ({
  resolveNovelModelConfig: () => ({
    config: { provider: "openai", apiKey: "test", model: "test-model", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 },
    model: "test-model",
    usedFallbackModel: true,
    usedDedicatedLlm: false,
  }),
}))

const llmConfig = { provider: "openai", apiKey: "test", model: "test-model", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 } as LlmConfig
const novelConfig = {} as unknown as NovelConfig
const sourcePath = "D:\\小说项目\\敛骨人世界观设定.md"

function sseResponseFor(content: string, opts: { reasoningChars?: number } = {}): Response {
  const events: string[] = []
  if (opts.reasoningChars && opts.reasoningChars > 0) {
    const reasoning = "模型正在推演设定条目的组织方式与归属类型。"
    const reasoningText = reasoning.repeat(Math.ceil(opts.reasoningChars / reasoning.length))
    for (let i = 0; i < reasoningText.length; i += 400) {
      events.push(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoningText.slice(i, i + 400) } }] })}\n\n`)
    }
  }
  for (let i = 0; i < content.length; i += 24) {
    events.push(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(i, i + 24) } }] })}\n\n`)
  }
  events.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`)
  events.push("data: [DONE]\n\n")
  const bytes = new TextEncoder().encode(events.join(""))
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 8192) {
        controller.enqueue(bytes.slice(i, i + 8192))
      }
      controller.close()
    },
  })
  return new Response(stream)
}

describe("material-analyze 结构计划 SSE 流复现（真实 streamChat）", () => {
  const { doc, sections } = buildStructuredSettingsDoc(30, 1500)

  beforeEach(() => {
    httpFetch.mockReset()
  })

  it("结构计划经真实流式管线解析，30 节逐字保真，分批请求", async () => {
    httpFetch.mockImplementation(() => sseResponseFor(buildPlanJson(sections)))
    const items = await analyzeSingleMaterial(llmConfig, novelConfig, sourcePath, doc, "force-settings")
    // 45000 字符 → 多批装填：每批一个全新 SSE Response，逐批独立解析后合并
    expect(httpFetch.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(items).toHaveLength(30)
    for (let i = 0; i < sections.length; i++) {
      const item = items.find((candidate) => candidate.title === sections[i]?.title)
      expect(item, `第 ${i + 1} 节应产出条目`).toBeDefined()
      expect(item?.content).toBe(sections[i]?.body)
    }
  }, 20000)

  it("reasoning_content 前置 + 结构计划仍正常解析", async () => {
    httpFetch.mockImplementation(() => sseResponseFor(buildPlanJson(sections), { reasoningChars: 8000 }))
    const items = await analyzeSingleMaterial(llmConfig, novelConfig, sourcePath, doc, "force-settings")
    expect(items).toHaveLength(30)
    // 首个非空单元 u2 拿到计划里的轮转分类 power_system
    expect(items.find((item) => item.title === sections[0]?.title)?.targetType).toBe("power_system")
  }, 20000)

  it("计划响应被截断 → 括号扫描抢救完整对象 + 启发式兜底，内容不丢", async () => {
    const planJson = buildPlanJson(sections)
    httpFetch.mockImplementation(() => sseResponseFor(planJson.slice(0, Math.floor(planJson.length / 2))))
    const items = await analyzeSingleMaterial(llmConfig, novelConfig, sourcePath, doc, "force-settings")

    // 旧路径：响应截断 → JSON 解析失败 → 整块报废。新路径：抢救 + 兜底，30 节全产出。
    expect(items).toHaveLength(30)
    const planned = items.filter((item) => item.targetType !== "unknown")
    const fallback = items.filter((item) => item.targetType === "unknown")
    expect(planned.length).toBeGreaterThan(0)
    expect(fallback.length).toBeGreaterThan(0)
    for (const section of sections) {
      const item = items.find((candidate) => candidate.title === section.title)
      expect(item, `第 ${section.title} 内容必须保留`).toBeDefined()
      expect(item?.content).toBe(section.body)
    }
  }, 20000)
})
