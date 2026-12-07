import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import { analyzeMaterials, consolidateItems, type MaterialAnalysisItem } from "./material-analyze"
import {
  buildHugeSettingsDoc,
  buildPlanJson,
  buildStructuredSettingsDoc,
  type StructuredFixtureSection,
} from "./material-analyze.fixtures"
import { getUnitBody, parseStructureUnits, PLAN_BATCH_CHAR_BUDGET } from "./material-structure"

/**
 * 设定资料导入（force-settings 模式）合约测试：只 mock LLM 出口（streamChat）与模型解析器，
 * 结构解析 / 计划解析 / 逐字提取 / 合并去重全部走真实代码。
 *
 * 2026-11-07 重写：设定路径已从「分块 + 模型返回含全文的巨型 JSON」切换为
 * 「结构计划管线」（material-structure.ts）——模型只输出 id→分类的小计划，
 * 正文由程序按单元 id 从原文逐字提取。本文件钉死新合约：
 *   1. 计划阶段分批多次 LLM 调用（2026-11-07 分批修订：每批 ≤ 28000 字符、批内单元
 *      带完整正文，零预览零盲猜；小文档单批仅 1 次调用），显式 { temperature: 0.2,
 *      max_tokens（按批内单元数缩放 8192~16384，不借深度写作级 32768）,
 *      reasoning: { mode: "off" } }——NIM GLM 下映射为原生 reasoning_effort=low
 *      （与「测试模型」按钮实测成功档位一致）；
 *   2. 条目内容与原文逐字一致（保真，不经过模型改写）；
 *   3. 计划缺漏 / 完全不可解析 → 启发式分类兜底补全覆盖，内容不丢；
 *   4. 计划请求失败不再报废文件（2026-11-07 修订）：空响应重试用尽 / 401 → 全量
 *      启发式兜底仍产出完整条目，「0 项结果」从根上消除；
 *   5. auto 模式 44K 复合设定文档回归（旧 chunkContentGeneric 死循环的复现场景）；
 *   6. consolidateItems 的 story_outline 按标题去重修复直测；
 *   7. 分批故障隔离（2026-11-07 修订）：某批失败仅该批启发式兜底，其余批的模型
 *      分类照常生效；批进度经 onProgress 第 5 参透传到界面。
 */

const { streamChatMock, resolveNovelModelConfigMock } = vi.hoisted(() => ({
  streamChatMock: vi.fn(),
  resolveNovelModelConfigMock: vi.fn(),
}))

vi.mock("../llm-client", () => ({ streamChat: streamChatMock }))
vi.mock("./model-resolver", () => ({ resolveNovelModelConfig: resolveNovelModelConfigMock }))

const llmConfig = { provider: "openai", apiKey: "test", model: "mock-model", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 } as LlmConfig
const novelConfig = {} as unknown as NovelConfig
const sourcePath = "D:\\小说项目\\敛骨人世界观设定.md"

/** 默认解析结果：非 NIM 的普通 openai 配置（NIM 用例内覆写）。 */
const defaultResolverResult = {
  config: { provider: "openai", apiKey: "test", model: "mock-model", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 },
  model: "mock-model",
  usedFallbackModel: true,
  usedDedicatedLlm: false,
}

/** 正常流：一次性吐出计划 JSON 后 onDone。 */
function mockStreamSuccess(responseText: string): void {
  streamChatMock.mockImplementation(
    async (_config: unknown, _messages: unknown, callbacks: { onToken: (token: string) => void; onDone: () => void }) => {
      callbacks.onToken(responseText)
      callbacks.onDone()
    },
  )
}

/** 用真实结构解析为文档构造计划 JSON（可选跳过若干单元，模拟模型漏项）。 */
function planForSections(sections: StructuredFixtureSection[], skipIds: string[] = []): string {
  return buildPlanJson(sections, skipIds)
}

describe("material-analyze 设定路径 · 结构计划管线（mock LLM）", () => {
  beforeEach(() => {
    streamChatMock.mockReset()
    resolveNovelModelConfigMock.mockReset()
    resolveNovelModelConfigMock.mockReturnValue(defaultResolverResult)
  })

  it("计划阶段仅 1 次调用，显式 temperature 0.2 + 缩放预算 + reasoning off", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(6, 200)
    mockStreamSuccess(planForSections(sections))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(streamChatMock).toHaveBeenCalledTimes(1)
    const callArgs = streamChatMock.mock.calls[0] as unknown as [
      unknown,
      { content: string }[],
      unknown,
      unknown,
      { temperature: number; max_tokens: number },
    ]
    expect(callArgs[4]).toMatchObject({ temperature: 0.2, max_tokens: 8192, reasoning: { mode: "off" } })
    // 小文档（6×200）单批装填：计划提示词包含全部单元 id 与完整正文（零预览零盲猜）
    for (const section of sections) {
      expect(callArgs[1][0]?.content).toContain(section.id)
      expect(callArgs[1][0]?.content).toContain(section.body)
    }
    expect(callArgs[1][0]?.content.length).toBeLessThanOrEqual(PLAN_BATCH_CHAR_BUDGET)
    expect(result.items).toHaveLength(6)
  })

  it("内容逐字保真：30 节 × 1500 字与原文逐字一致", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(30, 1500)
    mockStreamSuccess(planForSections(sections))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(30)
    for (let i = 0; i < sections.length; i++) {
      const item = result.items.find((candidate) => candidate.title === sections[i]?.title)
      expect(item, `第 ${i + 1} 节应产出条目`).toBeDefined()
      expect(item?.content).toBe(sections[i]?.body)
      expect(item?.content).toContain(`【节${i + 1}唯一标记】`)
      expect(item?.sources).toEqual(["敛骨人世界观设定.md"])
    }
    // 45000 字符 → 多批装填：每批提示词 ≤ 28000，批间参数一致（temperature/reasoning 不漂移）
    expect(streamChatMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of streamChatMock.mock.calls as unknown as Array<
      [unknown, { content: string }[], unknown, unknown, { temperature: number; reasoning: { mode: string } }]
    >) {
      expect(call[1][0]?.content.length).toBeLessThanOrEqual(PLAN_BATCH_CHAR_BUDGET)
      expect(call[4]).toMatchObject({ temperature: 0.2, reasoning: { mode: "off" } })
    }
  })

  it("计划漏掉部分单元 → 启发式兜底补全覆盖，内容不丢", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(12, 300)
    const skipIds = sections.slice(0, 4).map((section) => section.id)
    mockStreamSuccess(planForSections(sections, skipIds))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(12)
    for (let i = 0; i < sections.length; i++) {
      const item = result.items.find((candidate) => candidate.title === sections[i]?.title)
      expect(item, `第 ${i + 1} 节内容必须保留`).toBeDefined()
      expect(item?.content).toBe(sections[i]?.body)
    }
    // 被跳过的前 4 节走启发式兜底：无关键词 → unknown（仍完整保留内容）
    for (const section of sections.slice(0, 4)) {
      const item = result.items.find((candidate) => candidate.title === section.title)
      expect(item?.targetType).toBe("unknown")
    }
  })

  it("纯文本计划完全不可解析 → 全量启发式兜底，内容全保留", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(8, 300)
    mockStreamSuccess("抱歉，我无法按要求输出 JSON 数组。")

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(8)
    for (const section of sections) {
      const item = result.items.find((candidate) => candidate.title === section.title)
      expect(item).toBeDefined()
      expect(item?.content).toBe(section.body)
    }
  })

  it("空响应重试用尽 → 不再 0 项报废：全量启发式兜底，内容完整保留（3 次调用）", { timeout: 30_000 }, async () => {
    const { doc, sections } = buildStructuredSettingsDoc(4, 200)
    streamChatMock.mockImplementation(
      async (_config: unknown, _messages: unknown, callbacks: { onDone: () => void }) => {
        callbacks.onDone()
      },
    )

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(4)
    for (let i = 0; i < sections.length; i++) {
      const item = result.items.find((candidate) => candidate.title === sections[i]?.title)
      expect(item, `第 ${i + 1} 节内容必须保留`).toBeDefined()
      expect(item?.content).toBe(sections[i]?.body)
    }
    expect(streamChatMock).toHaveBeenCalledTimes(6) // 初始 + 2 次重试（用尽）→ 批级补试再 3 次（仍空响应，不采纳），之后兜底
  })

  it("401 鉴权失败同样启发式兜底，不再报废整份文件（仅 1 次调用）", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(4, 200)
    streamChatMock.mockImplementation(async () => {
      throw new Error("401 Unauthorized: invalid api key")
    })

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(4)
    for (const section of sections) {
      const item = result.items.find((candidate) => candidate.title === section.title)
      expect(item, `「${section.title}」内容必须保留`).toBeDefined()
      expect(item?.content).toBe(section.body)
    }
    expect(streamChatMock).toHaveBeenCalledTimes(1)
  })

  it("NIM GLM 专用配置：计划请求带 reasoning off（→原生 low 档），预算缩放不借 32768", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(33, 800)
    resolveNovelModelConfigMock.mockReturnValue({
      config: {
        provider: "custom",
        apiKey: "test",
        model: "z-ai/glm-5.3-flash",
        ollamaUrl: "",
        customEndpoint: "https://integrate.api.nvidia.com/v1",
        maxContextSize: 128000,
        apiMode: "chat_completions",
      },
      model: "z-ai/glm-5.3-flash",
      usedFallbackModel: false,
      usedDedicatedLlm: true,
    })
    mockStreamSuccess(planForSections(sections))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(33)
    const callArgs = streamChatMock.mock.calls[0] as unknown as [
      unknown,
      { content: string }[],
      unknown,
      unknown,
      { temperature: number; max_tokens: number; reasoning: { mode: string } },
    ]
    expect(callArgs[4]?.reasoning).toEqual({ mode: "off" })
    expect(callArgs[4]?.max_tokens).toBe(8192)
    expect(callArgs[4]?.max_tokens).toBeLessThan(32768)
  })

  it("单元很多时分批请求，每批预算按批内单元数缩放并保持 8192~16384 区间", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(300, 100)
    mockStreamSuccess(planForSections(sections))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(result.items).toHaveLength(300)
    // 300 单元必然多批：max_tokens 按「批内单元数」缩放，逐批都在 8192~16384 区间内
    expect(streamChatMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of streamChatMock.mock.calls as unknown as Array<[unknown, unknown, unknown, unknown, { max_tokens: number }]>) {
      expect(call[4]?.max_tokens).toBeGreaterThanOrEqual(8192)
      expect(call[4]?.max_tokens).toBeLessThanOrEqual(16384)
    }
  })

  it("某批计划失败仅该批启发式兜底，其余批模型分类照常生效（补试同样失败）", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(30, 1500)
    streamChatMock.mockImplementation(
      (_config: unknown, _messages: unknown, callbacks: { onToken: (token: string) => void; onDone: () => void }) => {
        // 第 1、2 次调用 = 第一批的初始请求 + 批级补试，都失败（故障隔离：补试用尽才兜底）
        if (streamChatMock.mock.calls.length <= 2) {
          throw new Error("503 Service Unavailable")
        }
        callbacks.onToken(planForSections(sections))
        callbacks.onDone()
        return Promise.resolve()
      },
    )

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "force-settings")

    expect(result.errors).toHaveLength(0)
    expect(streamChatMock.mock.calls.length).toBeGreaterThanOrEqual(3)
    const callArgs = streamChatMock.mock.calls as unknown as Array<[unknown, { content: string }[]]>
    const batch1Prompt = callArgs[0]?.[1][0]?.content ?? ""
    const batch1Sections = sections.filter((section) => batch1Prompt.includes(`${section.id} [L`))
    expect(batch1Sections.length).toBeGreaterThan(0)
    expect(batch1Sections.length).toBeLessThan(sections.length)
    // 第一批单元：请求 + 补试都失败 → 启发式兜底，内容不丢
    for (const section of batch1Sections) {
      const item = result.items.find((candidate) => candidate.title === section.title)
      expect(item, `「${section.title}」内容必须保留`).toBeDefined()
      expect(item?.content).toBe(section.body)
      expect(item?.classify_source).toBe("heuristic")
    }
    // 其余批单元：模型分类照常生效
    for (const section of sections.filter((candidate) => !batch1Sections.includes(candidate))) {
      const item = result.items.find((entry) => entry.title === section.title)
      expect(item?.classify_source).toBe("ai")
    }
  })

  it("某批失败后批级补试成功 → 该批恢复模型分类（2026-11-08 阶段1）", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(30, 1500)
    streamChatMock.mockImplementation(
      (_config: unknown, _messages: unknown, callbacks: { onToken: (token: string) => void; onDone: () => void }) => {
        // 仅第一批的初始请求失败；第 2 次调用（批级补试）起返回有效计划
        if (streamChatMock.mock.calls.length === 1) {
          throw new Error("503 Service Unavailable")
        }
        callbacks.onToken(planForSections(sections))
        callbacks.onDone()
        return Promise.resolve()
      },
    )
    const progressStatuses: string[] = []
    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, (_current, _total, _items, _accumulated, statusText) => {
      if (statusText) progressStatuses.push(statusText)
    }, "force-settings")

    expect(result.errors).toHaveLength(0)
    // 补试拿到覆盖第一批单元的有效计划 → 该批不再走启发式兜底
    expect(result.items).toHaveLength(30)
    for (const section of sections) {
      const item = result.items.find((candidate) => candidate.title === section.title)
      expect(item?.classify_source, `「${section.title}」应恢复模型分类`).toBe("ai")
    }
    // 第一批进度状态标注「补试」
    expect(progressStatuses[0]).toMatch(/^分类计划 1\//)
    expect(progressStatuses[0]).toContain("（补试）")
  })

  it("批进度状态回调：每批完成后经 onProgress 第 5 参透传「分类计划 X/Y 批」", async () => {
    const { doc, sections } = buildStructuredSettingsDoc(30, 1500)
    mockStreamSuccess(planForSections(sections))

    const progressCalls: Array<{ current: number; total: number; statusText?: string }> = []
    await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, (current, total, _items, _accumulated, statusText) => {
      progressCalls.push({ current, total, statusText })
    }, "force-settings")

    const batchStatuses = progressCalls
      .map((call) => call.statusText)
      .filter((text): text is string => typeof text === "string")
    // 每批一条状态，序号连续且总数与批数一致
    expect(batchStatuses.length).toBe(streamChatMock.mock.calls.length)
    expect(batchStatuses.length).toBeGreaterThanOrEqual(2)
    expect(batchStatuses.map((text) => Number(/^分类计划 (\d+)\//.exec(text)?.[1]))).toEqual(
      batchStatuses.map((_, i) => i + 1),
    )
    expect(new Set(batchStatuses.map((text) => /\/(\d+) 批$/.exec(text)?.[1]))).toEqual(new Set([String(batchStatuses.length)]))
    // 最后一次（文件完成）回调不携带阶段状态
    expect(progressCalls[progressCalls.length - 1]?.statusText).toBeUndefined()
  })
})

describe("material-analyze auto 模式回归 · 44K 复合设定文档", () => {
  beforeEach(() => {
    streamChatMock.mockReset()
    resolveNovelModelConfigMock.mockReset()
    resolveNovelModelConfigMock.mockReturnValue(defaultResolverResult)
  })

  it("多卷多节复合文档 auto 模式走结构计划管线，无分块、全覆盖", async () => {
    const doc = buildHugeSettingsDoc()
    // 用真实结构解析构造计划：只为非空正文单元生成赋值
    const units = parseStructureUnits(doc)
    const nonEmptyUnits = units.filter((unit) => getUnitBody(doc, unit).trim())
    mockStreamSuccess(planForSections(nonEmptyUnits.map((unit) => ({ id: unit.id, title: unit.title, body: "" }))))

    const result = await analyzeMaterials(llmConfig, novelConfig, [sourcePath], async () => doc, undefined, "auto")

    expect(result.errors).toHaveLength(0)
    // 44K 文档 → 多批计划请求（每批 ≤ 28000 字符）
    expect(streamChatMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    // 每个非空单元都产出条目（H1 空正文单元跳过），内容逐字保留
    expect(result.items).toHaveLength(nonEmptyUnits.length)
    for (const unit of nonEmptyUnits) {
      const item = result.items.find((candidate) => candidate.title === unit.title)
      expect(item, `单元「${unit.title}」内容必须保留`).toBeDefined()
      // 末尾 pad 段使最后一个单元正文达 ~40K 字符，触发 buildItemsFromUnits 的
      // 32000 字符安全阀（设计内行为）；其余单元逐字一致。
      expect(item?.content).toBe(getUnitBody(doc, unit).trim().slice(0, 32000))
    }
  })
})

describe("consolidateItems · story_outline 按标题去重（直测）", () => {
  function makeStoryItem(overrides: Partial<MaterialAnalysisItem> & { title: string; content: string }): MaterialAnalysisItem {
    return {
      sourcePath: "D:\\小说项目\\设定.md",
      sourceName: "设定.md",
      targetType: "story_outline",
      type: "outline",
      outline_type: "story-outline",
      outline_category: "story",
      outline_folder: "总大纲",
      chapter_number: null,
      character_name: null,
      sources: ["设定.md"],
      aura_style_description: null,
      aura_behavior_rules: null,
      aura_boundaries: null,
      aura_notes: null,
      aura_expression_dna: null,
      aura_mental_model: null,
      aura_decision_heuristics: null,
      aura_value_anti_patterns: null,
      ...overrides,
    } as MaterialAnalysisItem
  }

  it("同名条目保留内容最丰富者，并合并 sources", () => {
    const short = makeStoryItem({ title: "主线大纲", content: "短版本。" })
    const long = makeStoryItem({ title: "主线大纲", content: "长版本：".repeat(30), sources: ["另一文件.md"] })
    const result = consolidateItems([short, long])
    expect(result).toHaveLength(1)
    expect(result[0]?.content).toBe(long.content)
    expect(result[0]?.sources).toEqual(expect.arrayContaining(["设定.md", "另一文件.md"]))
    expect(result[0]?.sources).toHaveLength(2)
  })

  it("不同标题的 story_outline 全部保留，不吞跨节事实", () => {
    const items = [
      makeStoryItem({ title: "世界大纲", content: "世界层面的事实。" }),
      makeStoryItem({ title: "主线脉络", content: "主线层面的事实。" }),
      makeStoryItem({ title: "结局走向", content: "结局层面的事实。" }),
      makeStoryItem({ title: "组织补充", targetType: "organization", content: "组织条目不受 story 合并影响。" }),
    ]
    const result = consolidateItems(items)
    expect(result).toHaveLength(4)
    expect(result.filter((item) => item.targetType === "story_outline").map((item) => item.title).sort()).toEqual(
      ["世界大纲", "主线脉络", "结局走向"].sort(),
    )
  })
})
