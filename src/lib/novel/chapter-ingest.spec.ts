import { describe, it, expect, vi, beforeEach } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"

const h = vi.hoisted(() => {
  const streamChatMock = vi.fn(async (
    _config: unknown,
    _messages: unknown,
    callbacks: { onToken: (t: string) => void; onDone: () => void; onError: (e: Error) => void },
    _signal?: unknown,
    _overrides?: unknown,
  ) => {
    callbacks.onToken("")
    callbacks.onDone()
  })
  return { streamChatMock }
})

const { streamChatMock } = h

vi.mock("@/lib/llm-client", () => ({
  streamChat: h.streamChatMock,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS: 1000,
}))

vi.mock("@/lib/output-language", () => ({
  getOutputLanguage: () => "zh",
  buildLanguageReminder: () => "",
}))

// 这些工具当前未导出，为了 TDD 我们依赖实现后导出；若导出名变动，测试会立即红灯。
import { robustParseJson, extractSnapshotWithLLM } from "./chapter-ingest"

const llmConfig = { model: "test-model", provider: "custom" } as unknown as LlmConfig

beforeEach(() => {
  streamChatMock.mockReset()
  streamChatMock.mockImplementation(async (_c, _m, callbacks, _s, _o) => {
    callbacks.onToken("")
    callbacks.onDone()
  })
})

describe("robustParseJson 提取快照容错", () => {
  it("修复数组元素之间缺失的逗号", () => {
    const raw = '{"characters": ["张三" "李四" "王五"]}'
    const parsed = robustParseJson(raw)
    expect(parsed).toEqual({ characters: ["张三", "李四", "王五"] })
  })

  it("修复被截断在数组元素字符串中途的 JSON", () => {
    const raw = '{"characters": ["张三", "李'
    const parsed = robustParseJson(raw)
    expect(parsed).toEqual({ characters: ["张三", "李"] })
  })

  it("修复对象属性之间缺失逗号（含中文值）", () => {
    const raw = '{"summary": "一段梗概" "characters": ["甲"]}'
    const parsed = robustParseJson(raw)
    expect(parsed).toEqual({ summary: "一段梗概", characters: ["甲"] })
  })

  it("修复字符串值内未转义的双引号（摘要里直接出现\"引号\"）", () => {
    const raw = '{"chapterNumber":1,"summary":"她说"今天天气真好"然后离开了。","characters":["张三"]}'
    const parsed = robustParseJson(raw)
    expect(parsed.summary).toBe('她说"今天天气真好"然后离开了。')
    expect(parsed.characters).toEqual(["张三"])
  })

  it("修复字符串值内未转义引号且整段包含中文标点与换行", () => {
    const raw = '{"summary":"王二说"你听好了"：这事儿没完。\n他转身就走。","chapterNumber":2}'
    const parsed = robustParseJson(raw)
    expect(parsed.summary).toBe('王二说"你听好了"：这事儿没完。\n他转身就走。')
    expect(parsed.chapterNumber).toBe(2)
  })

  it("回归：合法 JSON 中的连字符编号与多位数字不得被修复逻辑改坏（2026-08-26 生产故障）", () => {
    const raw = '{\n  "chapterId": "chapter-10",\n  "chapterNumber": 10,\n  "summary": "内容"\n}'
    const parsed = robustParseJson(raw)
    expect(parsed).toEqual({ chapterId: "chapter-10", chapterNumber: 10, summary: "内容" })
  })

  it("回归：字符串内的编号与百分比数字保持原样", () => {
    const raw = '{"summary":"检索记录A-R-2055-0723-0442，语义近似度87.3%","chapterNumber":10}'
    const parsed = robustParseJson(raw)
    expect(parsed.summary).toBe("检索记录A-R-2055-0723-0442，语义近似度87.3%")
    expect(parsed.chapterNumber).toBe(10)
  })

  it("回归：未转义内嵌引号与多位数键值共存时仍可解析（故障样本形态）", () => {
    const raw =
      '{\n  "chapterId": "chapter-10",\n  "chapterNumber": 10,\n  "summary": "三人被标记为"非预期语义轨迹"的文本",\n  "characters": ["林渡"]\n}'
    const parsed = robustParseJson(raw)
    expect(parsed.chapterNumber).toBe(10)
    expect(parsed.summary).toBe("三人被标记为\"非预期语义轨迹\"的文本")
  })

  it("修复无引号键名（JS 对象字面量风格）", () => {
    const raw = '{chapterNumber: 3, summary: "梗概"}'
    const parsed = robustParseJson(raw)
    expect(parsed.chapterNumber).toBe(3)
    expect(parsed.summary).toBe("梗概")
  })
})

describe("extractSnapshotWithLLM 提取配置与容错", () => {
  it("向 streamChat 传递关闭推理与抬高输出额度的覆盖参数", async () => {
    streamChatMock.mockImplementation(async (_c, _m, callbacks, _s, _o) => {
      callbacks.onToken(
        JSON.stringify({ chapterNumber: 3, summary: "本章摘要", characters: ["甲"] }),
      )
      callbacks.onDone()
    })

    await extractSnapshotWithLLM(3, "正文内容", llmConfig)

    const overrides = streamChatMock.mock.calls[0]?.[4] as
      | { reasoning?: { mode: string }; max_tokens?: number }
      | undefined
    expect(overrides).toBeDefined()
    expect(overrides?.reasoning).toEqual({ mode: "off" })
    expect(overrides?.max_tokens).toBe(8192)
  })

  it("解析成功但缺少 summary 核心字段时抛错，而非产出残缺快照", async () => {
    streamChatMock.mockImplementation(async (_c, _m, callbacks, _s, _o) => {
      callbacks.onToken(JSON.stringify({ chapterNumber: 3, characters: ["甲"] }))
      callbacks.onDone()
    })

    await expect(extractSnapshotWithLLM(3, "正文内容", llmConfig)).rejects.toThrow()
  })

  it("模型返回无法解析的内容时，记录输出长度与截断提示日志", async () => {
    streamChatMock.mockImplementation(async (_c, _m, callbacks, _s, _o) => {
      callbacks.onToken("这明显不是合法的 JSON 输出")
      callbacks.onDone()
    })

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    await expect(extractSnapshotWithLLM(3, "正文内容", llmConfig)).rejects.toThrow()

    const logged = errorSpy.mock.calls.map((c) => String(c[0])).join("\n")
    expect(logged).toContain("输出长度")
    expect(logged).toContain("截断")
  })
})
