import { describe, expect, it } from "vitest"
import { buildChapterDraftContent } from "./chapter-draft"

const CREATED = "2026-08-16"

describe("buildChapterDraftContent", () => {
  it("有标题且正文含 heading 时,标题写入 frontmatter 与 body heading", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "# 第3章 exile的抉择\n\n正文内容",
      extractedTitle: "exile的抉择",
      created: CREATED,
    })
    expect(out).toContain('title: "第3章 exile的抉择"')
    expect(out).toContain("chapter_number: 3")
    expect(out).toContain("# 第3章 exile的抉择")
    expect(out).toContain("正文内容")
  })

  it("有标题但正文无 heading 时,自动补 heading", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "正文内容",
      extractedTitle: "exile的抉择",
      created: CREATED,
    })
    expect(out).toContain('title: "第3章 exile的抉择"')
    expect(out).toContain("# 第3章 exile的抉择\n\n正文内容")
  })

  it("无标题时回退到裸章号", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "正文内容",
      extractedTitle: null,
      created: CREATED,
    })
    expect(out).toContain('title: "第3章"')
    expect(out).toContain("# 第3章\n\n正文内容")
  })

  it("无章号自定义 H1 不再补裸章号或形成双标题", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "# 雨夜旧屋\n\n正文内容",
      extractedTitle: "雨夜旧屋",
      created: CREATED,
    })

    expect(out).toContain('title: "雨夜旧屋"')
    expect(out).not.toContain("# 第3章")
    expect(out.match(/^# /gm) ?? []).toHaveLength(1)
  })

  it("无章号自定义 H1 可同步到 frontmatter，即使未单独提取标题", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "# 雨夜旧屋\n\n正文内容",
      extractedTitle: null,
      created: CREATED,
    })

    expect(out).toContain('title: "雨夜旧屋"')
    expect(out).not.toContain('title: "第3章"')
  })

  it("最终草稿绝不携带思考过程(章节人物书)", () => {
    const out = buildChapterDraftContent({
      chapterNumber: 3,
      cleanedContent: "# 第3章 exile的抉择\n\n正文",
      extractedTitle: "exile的抉择",
      created: CREATED,
    })
    expect(out).not.toContain("章节人物书")
    expect(out).not.toContain("写作任务书")
  })
})
