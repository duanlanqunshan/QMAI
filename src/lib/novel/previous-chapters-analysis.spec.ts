import { describe, expect, it, beforeEach, vi } from "vitest"

// 使用真实 searchWiki / readFile 会拖慢测试；这里用 vi.mock 把它们替身掉，
// 让我们能够在毫秒级断言 LRU 命中/失效行为以及"无缓存时才走 LLM 调用"。
vi.mock("@/lib/search", () => ({
  searchWiki: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: vi.fn(),
}))

// streamChat 走动态 import；通过 vi.mock 替身掉 llm-client 模块。
vi.mock("@/lib/llm-client", () => ({
  streamChat: vi.fn(),
}))

import {
  analyzePreviousChapters,
  clearPreviousChapterAnalysisCache,
  __getPreviousChapterAnalysisCacheSizeForTest,
} from "./previous-chapters-analysis"
import { searchWiki } from "@/lib/search"
import { readFile } from "@/commands/fs"
import { streamChat } from "@/lib/llm-client"

const searchWikiMock = searchWiki as unknown as ReturnType<typeof vi.fn>
const readFileMock = readFile as unknown as ReturnType<typeof vi.fn>
const streamChatMock = streamChat as unknown as ReturnType<typeof vi.fn>

const baseLlm = { model: "test-writer", apiKey: "key", baseURL: "", reasoning: { mode: "auto" } } as any

describe("analyzePreviousChapters LRU cache", () => {
  beforeEach(() => {
    clearPreviousChapterAnalysisCache()
    searchWikiMock.mockReset()
    readFileMock.mockReset()
    streamChatMock.mockReset()
  })

  it("skips the LLM call when the fingerprint did not change", async () => {
    searchWikiMock.mockImplementation(async (_p: string, q: string) => {
      const match = q.match(/chapter_number:(\d+)/)
      const n = match ? Number(match[1]) : 0
      return n > 0 ? [{ path: `/wiki/chapters/chapter-${String(n).padStart(3, "0")}.md` }] : []
    })
    readFileMock.mockImplementation(async () => "第N章正文固定文本不会变化。")
    streamChatMock.mockImplementation(async (_c: any, _m: any, cb: any) => {
      cb.onToken && cb.onToken("前情分析结果")
      cb.onDone && cb.onDone()
    })

    const first = await analyzePreviousChapters("E:/Novel", 5, baseLlm, 3)
    expect(first).toBe("前情分析结果")
    // 第一次必须触发一次 LLM 调用，5 次 readFile（前3章全文 + 后续第二次复用）
    // 这里只断言 streamChat 调用过 1 次
    expect(streamChatMock).toHaveBeenCalledTimes(1)

    // 第二次相同输入应命中缓存，streamChat 不应该再被调用
    const second = await analyzePreviousChapters("E:/Novel", 5, baseLlm, 3)
    expect(second).toBe("前情分析结果")
    expect(streamChatMock).toHaveBeenCalledTimes(1)

    // 缓存里应该只有一条记录
    expect(__getPreviousChapterAnalysisCacheSizeForTest()).toBe(1)
  })

  it("invalidates the cache when chapter content tail changes", async () => {
    let chapter4Content = "第4章旧文本固定值。".padEnd(600, "。")
    searchWikiMock.mockImplementation(async (_p: string, q: string) => {
      const match = q.match(/chapter_number:(\d+)/)
      const n = match ? Number(match[1]) : 0
      return n > 0 ? [{ path: `/wiki/chapters/chapter-${String(n).padStart(3, "0")}.md` }] : []
    })
    readFileMock.mockImplementation(async () => chapter4Content)
    streamChatMock.mockImplementation(async (_c: any, _m: any, cb: any) => {
      cb.onToken && cb.onToken("前情分析")
      cb.onDone && cb.onDone()
    })

    await analyzePreviousChapters("E:/Novel", 5, baseLlm, 3)
    expect(streamChatMock).toHaveBeenCalledTimes(1)

    // 改写上一章结尾：末尾 500 字变化后指纹不一致 → 缓存失效 → 重新调用 LLM
    chapter4Content = "第4章旧文本固定值。".padEnd(700, "X") + "完全不同的结尾。"
    await analyzePreviousChapters("E:/Novel", 5, baseLlm, 3)
    expect(streamChatMock).toHaveBeenCalledTimes(2)
  })

  it("evicts the oldest entry when the cache exceeds the upper bound", async () => {
    searchWikiMock.mockImplementation(async (_p: string, q: string) => {
      const match = q.match(/chapter_number:(\d+)/)
      const n = match ? Number(match[1]) : 0
      return n > 0 ? [{ path: `/wiki/chapters/chapter-${String(n).padStart(3, "0")}.md` }] : []
    })
    readFileMock.mockImplementation(async (_p: string) => "稳定文本")
    streamChatMock.mockImplementation(async (_c: any, _m: any, cb: any) => {
      cb.onToken && cb.onToken("result")
      cb.onDone && cb.onDone()
    })

    // 写满 17 个不同章号 → 应该淘汰最旧一条，只保留 16 条
    for (let i = 2; i <= 18; i++) {
      await analyzePreviousChapters("E:/Novel", i, baseLlm, 3)
    }
    expect(__getPreviousChapterAnalysisCacheSizeForTest()).toBe(16)
  })

  it("returns empty string and does not call the LLM when chapter <= 1", async () => {
    const result = await analyzePreviousChapters("E:/Novel", 1, baseLlm, 3)
    expect(result).toBe("")
    expect(streamChatMock).not.toHaveBeenCalled()
  })
})
