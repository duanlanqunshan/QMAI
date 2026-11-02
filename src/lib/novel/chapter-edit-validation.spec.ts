import { describe, expect, it } from "vitest"
import { validateChapterEdit, validateChapterWriteBaseline } from "./chapter-edit-validation"

describe("validateChapterEdit", () => {
  it("rejects a response that repeats the original chapter", () => {
    const original = "# 第1章\n\n相同正文。\n"

    expect(validateChapterEdit({
      chapterNumber: 1,
      originalContent: original,
      modifiedContent: original.replace(/\n/g, "\r\n"),
    })).toEqual({
      ok: false,
      message: "第1章没有产生任何修改，已停止写回。",
    })
  })

  it("counts repeated-line changes without treating every duplicate as unchanged", () => {
    const result = validateChapterEdit({
      chapterNumber: 2,
      originalContent: "标题\n重复\n重复\n结尾\n",
      modifiedContent: "标题\n重复\n替换\n结尾\n新增\n",
    })

    expect(result).toEqual({ ok: true, addedLines: 2, removedLines: 1 })
  })
})

describe("validateChapterWriteBaseline", () => {
  it("rejects write-back when the chapter changed after the confirmation preview was prepared", () => {
    expect(validateChapterWriteBaseline({
      chapterNumber: 3,
      expectedContent: "确认时原文",
      currentContent: "用户刚刚手动修改的内容",
    })).toEqual({
      ok: false,
      message: "第3章在确认期间已被修改，已停止写回，请重新发起编辑。",
    })
  })

  it("accepts equivalent line endings", () => {
    expect(validateChapterWriteBaseline({
      chapterNumber: 3,
      expectedContent: "第一行\n第二行\n",
      currentContent: "第一行\r\n第二行\r\n",
    })).toEqual({ ok: true })
  })
})
