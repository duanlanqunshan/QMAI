import { describe, it, expect } from "vitest"
import { updateChapterStatus, ensureChapterFrontmatter, parseChapterNumber } from "./chapter-meta"
import { parseFrontmatter } from "@/lib/frontmatter"

function fmOf(content: string): Record<string, unknown> {
  return (parseFrontmatter(content).frontmatter ?? {}) as Record<string, unknown>
}

describe("updateChapterStatus", () => {
  it("adds chapter_status when no frontmatter exists", () => {
    const result = updateChapterStatus("# 第3章\n\n正文", "final")
    expect(fmOf(result).chapter_status).toBe("final")
    expect(result).toContain("# 第3章")
  })

  it("preserves existing frontmatter fields", () => {
    const input = "---\ntype: chapter\nchapter_number: 5\n---\n\n# 第5章\n正文"
    const result = updateChapterStatus(input, "final")
    const fm = fmOf(result)
    expect(fm.type).toBe("chapter")
    expect(parseChapterNumber(fm.chapter_number)).toBe(5)
    expect(fm.chapter_status).toBe("final")
  })
})

describe("ensureChapterFrontmatter", () => {
  it("no-ops when frontmatter already has type and chapter_number", () => {
    const input = "---\ntype: chapter\nchapter_number: 7\n---\n\n# 第7章"
    expect(ensureChapterFrontmatter(input)).toBe(input)
  })

  it("adds type: chapter when missing but chapter_number present", () => {
    const input = "---\nchapter_number: 7\n---\n\n# 第7章"
    const fm = fmOf(ensureChapterFrontmatter(input))
    expect(fm.type).toBe("chapter")
    expect(parseChapterNumber(fm.chapter_number)).toBe(7)
  })

  it("infers chapter_number from markdown heading", () => {
    const input = "# 第3章 测试标题\n\n正文内容"
    const fm = fmOf(ensureChapterFrontmatter(input))
    expect(fm.type).toBe("chapter")
    expect(parseChapterNumber(fm.chapter_number)).toBe(3)
  })

  it("uses fallbackChapterNumber when heading has no number", () => {
    const input = "# 章节标题无编号\n\n正文"
    const fm = fmOf(ensureChapterFrontmatter(input, { fallbackChapterNumber: 12 }))
    expect(fm.type).toBe("chapter")
    expect(parseChapterNumber(fm.chapter_number)).toBe(12)
  })

  it("infers chapter_number from file path", () => {
    const input = "# 无编号正文\n\n正文"
    const fm = fmOf(ensureChapterFrontmatter(input, {
      filePath: "E:/Novel/wiki/chapters/chapter-015-demo.md",
    }))
    expect(fm.type).toBe("chapter")
    expect(parseChapterNumber(fm.chapter_number)).toBe(15)
  })

  it("adds type:chapter even when chapter number cannot be inferred", () => {
    const input = "# 标题\n\n正文"
    const fm = fmOf(ensureChapterFrontmatter(input))
    expect(fm.type).toBe("chapter")
    expect(fm.chapter_number).toBeUndefined()
  })

  it("after ensuring + updating to final, isChapterPage and isFinalChapter pass", async () => {
    const { isChapterPage, isFinalChapter } = await import("./chapter-meta")
    const input = "# 第3章 测试\n\n正文"
    const ensured = ensureChapterFrontmatter(input)
    const finalized = updateChapterStatus(ensured, "final")
    const fm = fmOf(finalized)
    expect(isChapterPage(fm)).toBe(true)
    expect(isFinalChapter(fm)).toBe(true)
    expect(parseChapterNumber(fm.chapter_number)).toBe(3)
  })
})

