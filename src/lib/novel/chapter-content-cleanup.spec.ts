import { describe, expect, it } from "vitest"
import { cleanGeneratedChapterContentForSave } from "./chapter-content-cleanup"

describe("cleanGeneratedChapterContentForSave", () => {
  it("strips a leading redundant '# 第N章' title by default (legacy behavior)", () => {
    const input = "# 第6章\n\n沈野把那条日志又看了一遍。\n"
    const result = cleanGeneratedChapterContentForSave(input)
    expect(result.startsWith("沈野把")).toBe(true)
    expect(result).not.toContain("# 第6章")
  })

  it("preserves the leading chapter title when preserveLeadingChapterTitle is true", () => {
    const input = "# 第6章 不肯消失的人\n\n沈野把那条日志又看了一遍。\n"
    const result = cleanGeneratedChapterContentForSave(input, { preserveLeadingChapterTitle: true })
    expect(result.startsWith("# 第6章 不肯消失的人")).toBe(true)
    expect(result).toContain("沈野把")
  })

  it("still strips thinking blocks and citations when preserveLeadingChapterTitle is true", () => {
    const input = [
      "<thinking>这是一段思考</thinking>",
      "# 第6章 不肯消失的人",
      "",
      "正文内容[1]",
      "",
      "[1]: https://example.com",
    ].join("\n")
    const result = cleanGeneratedChapterContentForSave(input, { preserveLeadingChapterTitle: true })
    expect(result).not.toContain("<thinking>")
    expect(result).not.toContain("[1]")
    expect(result).not.toContain("https://example.com")
    expect(result.startsWith("# 第6章 不肯消失的人")).toBe(true)
    expect(result).toContain("正文内容")
  })

  it("剥掉模型复制的标题规则元说明，保留正文对白", () => {
    const input = "第2章（章纲仅有纯章号，无真实章名；正文标题严格使用 # 第2章，不另拟名、不重复章号，标题只出现一次。）\n\n“我不知道。”\n\n陆衡答得太快。"
    const result = cleanGeneratedChapterContentForSave(input, { preserveLeadingChapterTitle: true })

    expect(result).not.toContain("章纲仅有纯章号")
    expect(result).not.toContain("不另拟名")
    expect(result).toContain("“我不知道。”")
    expect(result).toContain("陆衡答得太快")
  })

  it("不误删正当首行标题中的括号", () => {
    const result = cleanGeneratedChapterContentForSave("第3章（标题背后）\n\n正文", { preserveLeadingChapterTitle: true })

    expect(result).toContain("第3章（标题背后）")
  })

  it("strips leading blockquote and hr even when preserving chapter title", () => {
    const input = "> 一些前言\n\n---\n\n# 第6章 不肯消失的人\n\n正文\n"
    const result = cleanGeneratedChapterContentForSave(input, { preserveLeadingChapterTitle: true })
    expect(result.startsWith("# 第6章 不肯消失的人")).toBe(true)
    expect(result).not.toContain("一些前言")
  })
})
