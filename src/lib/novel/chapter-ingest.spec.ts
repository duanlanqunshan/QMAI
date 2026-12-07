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
import { robustParseJson, extractSnapshotWithLLM, renderAiForeshadowingRegistry, type AiForeshadowingRegistryItem } from "./chapter-ingest"

const llmConfig = { model: "test-model", provider: "custom" } as unknown as LlmConfig

describe("AI登记-伏笔 渲染（2026-11-10 P2）", () => {
  const base: AiForeshadowingRegistryItem = {
    name: "",
    description: "",
    status: "planted",
    plantedChapter: 1,
  }

  it("未回收/已回收分区渲染，埋设与回收章节标注", () => {
    const md = renderAiForeshadowingRegistry(
      [
        { ...base, name: "骨牌来源", description: "牌是被人塞进陆衡手里的", status: "planted", plantedChapter: 3 },
        { ...base, name: "旧钥匙", description: "与族谱缺页的关联", status: "resolved", plantedChapter: 2, advancedChapters: [5], resolvedChapter: 7 },
      ],
      "2026-11-10T00:00:00.000Z",
    )

    expect(md).toContain("# AI登记-伏笔")
    expect(md).toContain("## 未回收")
    expect(md).toContain("- [埋设 第3章] 骨牌来源——牌是被人塞进陆衡手里的")
    expect(md).toContain("## 已回收")
    expect(md).toContain("- [埋设 第2章 · 已回收 第7章] 旧钥匙——与族谱缺页的关联")
  })

  it("推进中的伏笔标注最近推进章；空列表渲染占位说明", () => {
    const md = renderAiForeshadowingRegistry(
      [{ ...base, name: "白烬板维护", status: "advanced", plantedChapter: 5, advancedChapters: [6, 9] }],
      "2026-11-10T00:00:00.000Z",
    )
    expect(md).toContain("[埋设 第5章 · 最近推进 第9章] 白烬板维护")
    expect(md).toContain("（暂无）")

    const empty = renderAiForeshadowingRegistry([], "2026-11-10T00:00:00.000Z")
    expect(empty).toContain("（暂无未回收伏笔）")
  })

  it("同名条目去重（保留首条，过滤重复登记）", () => {
    const md = renderAiForeshadowingRegistry(
      [
        { ...base, name: "骨牌来源", description: "第一次登记", status: "planted", plantedChapter: 3 },
        { ...base, name: "骨牌来源", description: "重复登记", status: "planted", plantedChapter: 5 },
      ],
      "2026-11-10T00:00:00.000Z",
    )
    expect(md).toContain("第一次登记")
    expect(md).not.toContain("重复登记")
  })
})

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
    expect(overrides?.max_tokens).toBe(16384)
  })

  it("断连自动重试并透出状态提示：首次 Connection lost，重试后成功", async () => {
    let calls = 0
    streamChatMock.mockImplementation(async (_c, _m, callbacks) => {
      calls += 1
      if (calls === 1) {
        callbacks.onError(new Error("Connection lost during streaming. Try again."))
        return
      }
      callbacks.onToken(JSON.stringify({ chapterNumber: 3, summary: "本章摘要", characters: ["甲"] }))
      callbacks.onDone()
    })

    const statuses: string[] = []
    const snapshot = await extractSnapshotWithLLM(3, "正文内容", llmConfig, {
      onStatus: (message) => statuses.push(message),
    })

    expect(snapshot?.summary).toBe("本章摘要")
    // 首次断连 + 自动重试成功，共 2 次请求
    expect(calls).toBe(2)
    expect(statuses.some((s) => s.includes("连接中断"))).toBe(true)
    expect(statuses.some((s) => s.includes("自动重试"))).toBe(true)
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
