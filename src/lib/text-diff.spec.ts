import { describe, expect, it } from "vitest"
import { diffLinesToRows } from "./text-diff"

function kindsOf(...texts: string[]): string[] {
  return texts
}

describe("diffLinesToRows（2026-11-10 确认弹框差异高亮）", () => {
  it("完全相同的文本 → 全部 same 行", () => {
    const rows = diffLinesToRows("第一行\n第二行", "第一行\n第二行")
    expect(rows.map((row) => row.kind)).toEqual(kindsOf("same", "same"))
  })

  it("纯新增行 → added 行（修改后视角合并渲染）", () => {
    const rows = diffLinesToRows("A\nB", "A\nB\n新增行")
    expect(rows.map((row) => row.kind)).toEqual(kindsOf("same", "same", "added"))
    expect(rows[2]?.modifiedText).toBe("新增行")
  })

  it("纯删除行 → removed 行（仅可视化，确认写回用 modifiedContent 不含它）", () => {
    const rows = diffLinesToRows("A\n被删的行\nB", "A\nB")
    expect(rows.map((row) => row.kind)).toEqual(kindsOf("same", "removed", "same"))
    expect(rows[1]?.originalText).toBe("被删的行")
  })

  it("行内修改 → changed 行 + 字符级片段（del 与 add 交错）", () => {
    const rows = diffLinesToRows("第3章原文", "第3章修改稿")
    const changed = rows[0]
    expect(changed?.kind).toBe("changed")
    const delText = (changed?.segments ?? [])
      .filter((seg) => seg.kind === "del")
      .map((seg) => seg.text)
      .join("")
    const addText = (changed?.segments ?? [])
      .filter((seg) => seg.kind === "add")
      .map((seg) => seg.text)
      .join("")
    expect(delText).toBe("原文")
    expect(addText).toBe("修改稿")
    expect(changed?.modifiedText).toBe("第3章修改稿")
  })

  it("CRLF 与 LF 视为相同行", () => {
    const rows = diffLinesToRows("第一行\r\n第二行", "第一行\n第二行")
    expect(rows.every((row) => row.kind === "same")).toBe(true)
  })

  it("长章节：公共前后缀剪枝后仅中间一行变更（性能与正确性）", () => {
    const head = Array.from({ length: 800 }, (_, i) => `开头第${i}行`).join("\n")
    const tail = Array.from({ length: 500 }, (_, i) => `结尾第${i}行`).join("\n")
    const original = `${head}\n旧的一行\n${tail}`
    const modified = `${head}\n新的一行\n${tail}`
    const rows = diffLinesToRows(original, modified)
    const changedRows = rows.filter((row) => row.kind === "changed")
    expect(changedRows).toHaveLength(1)
    expect(changedRows[0]?.modifiedText).toBe("新的一行")
    expect(rows[0]?.kind).toBe("same")
    expect(rows[rows.length - 1]?.kind).toBe("same")
  })

  it("几乎全变的行对退化为整行 del+add 两段（避免碎片化高亮）", () => {
    const rows = diffLinesToRows("甲乙丙丁", "子丑寅卯")
    const changed = rows[0]
    expect(changed?.kind).toBe("changed")
    expect(changed?.segments).toEqual([
      { kind: "del", text: "甲乙丙丁" },
      { kind: "add", text: "子丑寅卯" },
    ])
  })
})
