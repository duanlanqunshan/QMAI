import { describe, expect, it, vi } from "vitest"
import { applyChapterEditPatches, parseChapterEditPatches } from "./chapter-edit-patch"

describe("chapter edit patches", () => {
  it("parses and applies an exact SEARCH/REPLACE block", () => {
    const { patches, truncated } = parseChapterEditPatches(`【第3章】
<<<<<<< SEARCH
旧对白
=======
新对白
>>>>>>> REPLACE`)

    expect(patches).toEqual([{ chapterNumber: 3, search: "旧对白", replacement: "新对白" }])
    expect(truncated).toBe(false)
    expect(applyChapterEditPatches("开头\n旧对白\n结尾", patches, 3)).toEqual({
      ok: true,
      content: "开头\n新对白\n结尾",
    })
  })

  it("rejects a patch when SEARCH text is missing", () => {
    expect(applyChapterEditPatches("原文", [{ chapterNumber: 1, search: "不存在", replacement: "修改" }], 1)).toEqual({
      ok: false,
      message: "第1章第1处修改无法定位原文，已停止写回。",
    })
  })

  it("rejects an ambiguous SEARCH block", () => {
    expect(applyChapterEditPatches("重复\n重复", [{ chapterNumber: 1, search: "重复", replacement: "修改" }], 1)).toEqual({
      ok: false,
      message: "第1章第1处修改匹配到多处原文，已停止写回。",
    })
  })

  it("applies a multiline LF patch to a CRLF chapter without changing its line ending style", () => {
    const patches = [{ chapterNumber: 3, search: "第一行\n第二行", replacement: "新一行\n新二行" }]

    expect(applyChapterEditPatches("开头\r\n第一行\r\n第二行\r\n结尾", patches, 3)).toEqual({
      ok: true,
      content: "开头\r\n新一行\r\n新二行\r\n结尾",
    })
  })

  it("ignores trailing truncated SEARCH/REPLACE block and keeps valid prefixes", () => {
    // 前一块有效，后一块只有 SEARCH 没有 REPLACE（token 用尽 break）。
    // 容错解析：保留有效块，truncated=true，不再 throw "格式不完整"。
    const result = parseChapterEditPatches(`【第3章】
<<<<<<< SEARCH
旧对白
=======
新对白
>>>>>>> REPLACE

【第4章】
<<<<<<< SEARCH
缺少结束标记
=======
新内容`)
    expect(result.patches).toEqual([{ chapterNumber: 3, search: "旧对白", replacement: "新对白" }])
    expect(result.truncated).toBe(true)
  })

  it("marks output fully without any closed block as truncated and empty", () => {
    // 仅有 SEARCH 开头，没有任何 REPLACE 闭合 → patches 空 + truncated=true
    const result = parseChapterEditPatches(`【第1章】
<<<<<<< SEARCH
只有开头`)
    expect(result.patches).toEqual([])
    expect(result.truncated).toBe(true)
  })

  // ── 容差匹配：严格 indexOf 失败时应回退到「空白折叠 + 引号类折叠」 ──
  it("tolerates whitespace differences (extra spaces / missing blank lines) in SEARCH", () => {
    const content = `开头\n\n他走了过来，轻声说"你好"。\n结尾`
    const probes = [
      { search: `他走了过来，轻声说"你好"。`, replacement: "X" },
      { search: `他走了过来，   轻声说"你好"。`, replacement: "X" },
      { search: `他走了过来，轻声说 "你好" 。`, replacement: "X" },
    ]
    for (const probe of probes) {
      expect(
        applyChapterEditPatches(content, [{ chapterNumber: 1, ...probe }], 1),
      ).toEqual({ ok: true, content: `开头\n\nX\n结尾` })
    }
  })

  it("tolerates CJK smart vs ASCII straight quote style in SEARCH", () => {
    // 原文用全角 " "，SEARCH 用半角 "，反之亦然，都应命中
    const content = `他说"你好"，世界。`
    const variants = [`他说"你好"，世界。`, `他说"你好"，世界。`, '他说"你好"，世界。']
    for (const search of variants) {
      expect(
        applyChapterEditPatches(content, [{ chapterNumber: 1, search, replacement: "OK" }], 1),
      ).toEqual({ ok: true, content: "OK" })
    }
  })

  it("rejects when tolerant match is ambiguous (multi-hit)", () => {
    // 同样的文本出现两次 → 容差命中多处应报「匹配到多处」
    // 这里两处都用"他说"作前缀，search 也用"他说"，唯一变化点是引号风格，
    // 但容差把它们等同后，两处都应被同一 regex 命中。
    const content = `他说"好"。后来又说"好"。`
    expect(
      applyChapterEditPatches(content, [
        { chapterNumber: 1, search: `说"好"。`, replacement: "X" },
      ], 1),
    ).toEqual({
      ok: false,
      message: "第1章第1处修改匹配到多处原文，已停止写回。",
    })
  })

  it("logs failed search context to console when both strict and tolerant match miss", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const content = "完全无关的原文"
    applyChapterEditPatches(
      content,
      [{ chapterNumber: 7, search: "根本不存在", replacement: "X" }],
      7,
    )
    expect(warnSpy).toHaveBeenCalledOnce()
    const arg = warnSpy.mock.calls[0][0] as string
    expect(arg).toContain("[chapter-edit-patch]")
    expect(arg).toContain("第7章")
    expect(arg).toContain("根本不存在")
    expect(arg).toContain("完全无关的原文")
    warnSpy.mockRestore()
  })
})
