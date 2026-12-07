import { describe, expect, it } from "vitest"
import { extractChapterRewriteContent } from "@/lib/chat-copy-content"
import {
  buildChapterWriteSuccessMessage,
  buildEditSearchQuery,
  extractEditSearchKeywords,
  isChatEditRequest,
  parseStructuredChapterEdits,
  resolveChatEditTarget,
  validateStructuredChapterEditResult,
} from "./chat-edit-mode"

describe("buildChapterWriteSuccessMessage", () => {
  const modified = "---\nchapter_number: 2\nstatus: final\n---\n\n# 第2章 查车\n\n修改后的正文第一段。\n\n修改后的正文第二段。"

  it("single 模式保留完整正文，供对话框回看与再次保存", () => {
    const message = buildChapterWriteSuccessMessage({
      mode: "single",
      chapterNumbers: [2],
      writes: [{ chapterNumber: 2, modifiedContent: modified }],
    })

    expect(message).toContain("已完成第2章修改，并已自动备份原内容。")
    expect(message).toContain("以下是修改后的完整正文")
    expect(message).toContain("修改后的正文第一段")
    // frontmatter 不进对话框正文
    expect(message).not.toContain("chapter_number: 2")
  })

  it("再次保存链路：从成功消息能截出纯正文（状态文字不进章节文件）", () => {
    const message = buildChapterWriteSuccessMessage({
      mode: "single",
      chapterNumbers: [2],
      writes: [{ chapterNumber: 2, modifiedContent: modified }],
    })

    const prose = extractChapterRewriteContent(message)
    expect(prose).not.toBeNull()
    expect(prose).toContain("# 第2章 查车")
    expect(prose).toContain("修改后的正文第二段")
    expect(prose).not.toContain("已完成第2章修改")
    expect(prose).not.toContain("chapter_number: 2")
  })

  it("无标题的修改稿补 `# 第N章`，保证再次保存可截取", () => {
    const message = buildChapterWriteSuccessMessage({
      mode: "single",
      chapterNumbers: [3],
      writes: [{ chapterNumber: 3, modifiedContent: "只有正文没有标题。" }],
    })

    expect(message).toContain("# 第3章")
    expect(extractChapterRewriteContent(message)).toContain("只有正文没有标题。")
  })

  it("batch 模式保持只报状态（多章正文混一条消息会被按标题截取误伤）", () => {
    const message = buildChapterWriteSuccessMessage({
      mode: "batch",
      chapterNumbers: [1, 2],
      writes: [
        { chapterNumber: 1, modifiedContent: "# 第1章\n\n一章正文" },
        { chapterNumber: 2, modifiedContent: "# 第2章\n\n二章正文" },
      ],
    })

    expect(message).toContain("已完成 2 个章节的批量修改")
    expect(message).not.toContain("一章正文")
  })
})

describe("isChatEditRequest", () => {
  it("detects edit requests and ignores normal chat", () => {
    expect(isChatEditRequest("帮我修改这章内容")).toBe(true)
    expect(isChatEditRequest("帮我润色第一章")).toBe(true)
    expect(isChatEditRequest("这一章节奏怎么样")).toBe(false)
  })
})

describe("resolveChatEditTarget", () => {
  it("defaults to the selected chapter when the user asks to modify this chapter", () => {
    const result = resolveChatEditTarget({
      userRequest: "帮我修改这章内容，让节奏更紧一些",
      selectedChapterNumber: 20,
    })

    expect(result).toEqual({
      ok: true,
      target: {
        chapterNumbers: [20],
        mode: "single",
      },
    })
  })

  it("请求里只提到第1章作依据、目标是选中章时不该误锁到第1章", () => {
    const result = resolveChatEditTarget({
      userRequest: "按建议修改：开篇阿苇质问段改为八具口径，第1章（final）不动仅作依据",
      selectedChapterNumber: 2,
    })

    // 「第1章不动/仅作依据」是引用，不该被当成修改目标；目标应为选中的第2章
    expect(result.ok && result.target.chapterNumbers).toEqual([2])
  })

  it("修改第2章且第1章仅作不动依据时锁定第2章", () => {
    const result = resolveChatEditTarget({
      userRequest: "仅修改第2章，第1章（final）不动、仅作口径与性别依据",
      selectedChapterNumber: 2,
    })

    expect(result).toEqual({
      ok: true,
      target: { chapterNumbers: [2], mode: "single" },
    })
  })

  it("「以第1章为依据改第2章」锁定第2章，不锁被引用的第1章", () => {
    const result = resolveChatEditTarget({
      userRequest: "以第1章为依据，改第2章的性别指代",
      selectedChapterNumber: 2,
    })
    expect(result.ok && result.target.chapterNumbers).toEqual([2])
  })

  it("中文「第一章需要修改」锁定第1章，不回退到选中章", () => {
    const result = resolveChatEditTarget({
      userRequest: "第一章需要修改几处对白",
      selectedChapterNumber: 20,
    })
    expect(result.ok && result.target.chapterNumbers).toEqual([1])
  })

  it("「第1章不动但第2章要改」锁定第2章", () => {
    const result = resolveChatEditTarget({
      userRequest: "第1章不动，第2章要改开篇口径",
      selectedChapterNumber: 2,
    })
    expect(result.ok && result.target.chapterNumbers).toEqual([2])
  })

  it("resolves chapter 1 when the user explicitly asks to modify chapter 1", () => {
    const result = resolveChatEditTarget({
      userRequest: "帮我修改第一章内容",
      selectedChapterNumber: 20,
    })

    expect(result).toEqual({
      ok: true,
      target: {
        chapterNumbers: [1],
        mode: "single",
      },
    })
  })

  it("resolves the previous 10 chapters from the selected chapter anchor", () => {
    const result = resolveChatEditTarget({
      userRequest: "帮我修改前10章内容",
      selectedChapterNumber: 20,
    })

    expect(result).toEqual({
      ok: true,
      target: {
        chapterNumbers: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
        mode: "batch",
      },
    })
  })

  it("returns an error when no chapter is selected for an implicit chapter edit", () => {
    const result = resolveChatEditTarget({
      userRequest: "帮我修改这章内容",
      selectedChapterNumber: null,
    })

    expect(result).toEqual({
      ok: false,
      message: "请先选择要修改的章节。",
    })
  })
})

describe("parseStructuredChapterEdits", () => {
  it("parses structured multi-chapter output into per-chapter content", () => {
    const result = parseStructuredChapterEdits(`
【第11章】
第十一章修改后的正文

【第12章】
第十二章修改后的正文
`)

    expect(Array.from(result.entries())).toEqual([
      [11, "第十一章修改后的正文"],
      [12, "第十二章修改后的正文"],
    ])
  })
})

describe("validateStructuredChapterEditResult", () => {
  it("accepts matching multi-chapter results", () => {
    const result = validateStructuredChapterEditResult({
      content: `
【第11章】
---
chapter_number: 11
title: "第11章"
---
# 第11章

正文1

【第12章】
---
chapter_number: 12
title: "第12章"
---
# 第12章

正文2
`,
      targetChapterNumbers: [11, 12],
    })

    expect(result).toEqual({
      ok: true,
      files: [
        {
          chapterNumber: 11,
          content: expect.stringContaining("正文1"),
        },
        {
          chapterNumber: 12,
          content: expect.stringContaining("正文2"),
        },
      ],
    })
  })

  it("rejects when returned chapter count does not match targets", () => {
    const result = validateStructuredChapterEditResult({
      content: `
【第11章】
---
chapter_number: 11
title: "第11章"
---
# 第11章

正文1
`,
      targetChapterNumbers: [11, 12],
    })

    expect(result).toEqual({
      ok: false,
      message: "修改结果章节数量与目标章节数量不一致，已停止写回。",
    })
  })

  it("rejects when one target chapter block is missing", () => {
    const result = validateStructuredChapterEditResult({
      content: `
【第11章】
---
chapter_number: 11
title: "第11章"
---
# 第11章

正文1

【第13章】
---
chapter_number: 13
title: "第13章"
---
# 第13章

正文3
`,
      targetChapterNumbers: [11, 12],
    })

    expect(result).toEqual({
      ok: false,
      message: "第12章缺少修改结果，已停止写回。",
    })
  })
})

describe("extractEditSearchKeywords / buildEditSearchQuery", () => {
  it("抽取引号/书名号里的实体名", () => {
    const q = `请把"赤壁之战"那段里的《三国演义》人物"周瑜"再润色一下`
    const kws = extractEditSearchKeywords(q)
    expect(kws).toContain("赤壁之战")
    expect(kws).toContain("三国演义")
    expect(kws).toContain("周瑜")
  })

  it("过滤掉停用词与短促语气词", () => {
    const q = "请帮我稍微修改一下这一章的开头"
    const kws = extractEditSearchKeywords(q)
    expect(kws).not.toContain("请")
    expect(kws).not.toContain("帮我")
    expect(kws).not.toContain("稍微")
    expect(kws).not.toContain("一下")
    expect(kws).not.toContain("这一章") // 形如「这一章」不会被整段当关键词
    expect(kws).not.toContain("开头") // 已停用
  })

  it("buildEditSearchQuery 拼成 原话 | 关键词 形式", () => {
    const q = `把"吕蒙"的伏笔收回去`
    const s = buildEditSearchQuery(q)
    expect(s.startsWith(q)).toBe(true)
    expect(s).toContain("|")
    expect(s).toContain("吕蒙")
  })

  it("抽取为空时 buildEditSearchQuery 原样返回原话", () => {
    const q = "请帮我稍微修改一下这章"
    expect(buildEditSearchQuery(q)).toBe(q)
  })

  it("无关键词时返回空数组（不会抛错）", () => {
    expect(extractEditSearchKeywords("")).toEqual([])
    expect(extractEditSearchKeywords("   ")).toEqual([])
  })
})
