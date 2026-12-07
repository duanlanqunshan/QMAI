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

  it("解析模型把 SEARCH 写在标记同行、且闭合标记退化成 REPLACE 的补丁", () => {
    // 用户实测：模型输出 <<<<<<< SEARCH“原文”说… / “改文”说… / REPLACE，
    // 没有标准的独立 ======= 与 >>>>>>> REPLACE 行，但两行文本可明确对照。
    const result = parseChapterEditPatches(`【第2章】
<<<<<<< SEARCH“白灰墙后是个废料场”他说，“天亮我带你们看。”
“白灰墙后是个废料场”她说，“天亮我带你们看。”
REPLACE`)

    expect(result.patches).toEqual([{
      chapterNumber: 2,
      search: "“白灰墙后是个废料场”他说，“天亮我带你们看。”",
      replacement: "“白灰墙后是个废料场”她说，“天亮我带你们看。”",
    }])
  })

  it("标准块解析成功时不启用 loose 兜底，避免混入畸形文本", () => {
    const result = parseChapterEditPatches(`【第2章】
<<<<<<< SEARCH
旧对白
=======
新对白
>>>>>>> REPLACE

【第3章】
<<<<<<< SEARCH“原文”他说
“改文”她说
REPLACE`)
    expect(result.patches).toEqual([{ chapterNumber: 2, search: "旧对白", replacement: "新对白" }])
    expect(result.truncated).toBe(true)
  })

  it("解析用户实测的畸形格式：标记后空行 + 全角空格缩进 + ======= + 裸 REPLACE", () => {
    const result = parseChapterEditPatches(`【第2章】

<<<<<<< SEARCH

　　“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”

=======

　　“不知道？七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？”

REPLACE

【第2章】

<<<<<<< SEARCH

　　“城西有的是白石粉。”他说，“风刮上去的。”

=======

　　“城西有的是白石粉。”她说，“风刮上去的。”

REPLACE`)
    expect(result.patches).toEqual([
      {
        chapterNumber: 2,
        search: "“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”",
        replacement: "“不知道？七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？”",
      },
      {
        chapterNumber: 2,
        search: "“城西有的是白石粉。”他说，“风刮上去的。”",
        replacement: "“城西有的是白石粉。”她说，“风刮上去的。”",
      },
    ])
    expect(result.truncated).toBe(false)
  })

  it("解析无缩进、无全角空格的 7 处畸形补丁（用户逐字输入）", () => {
    const result = parseChapterEditPatches(`仅修改第2章，第1章（final）不动。

【第2章】

<<<<<<< SEARCH

“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”

=======

“不知道？七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？”

REPLACE

【第2章】

<<<<<<< SEARCH

“城西有的是白石粉。”他说，“风刮上去的。”

=======

“城西有的是白石粉。”她说，“风刮上去的。”

REPLACE

【第2章】

<<<<<<< SEARCH

杂役看看他，又看看陆衡，没再催。

=======

杂役看看她，又看看陆衡，没再催。

REPLACE

【第2章】

<<<<<<< SEARCH

“封条对错位，后轴多了路线外的泥，后门有新拖痕。”陆衡看着他，“三件都能复看。”

=======

“封条对错位，后轴多了路线外的泥，后门有新拖痕。”陆衡看着她，“三件都能复看。”

REPLACE

【第2章】

<<<<<<< SEARCH

半晌，他忽然骂了一声。

=======

半晌，她忽然骂了一声。

REPLACE

【第2章】

<<<<<<< SEARCH

他终于把运尸杆收了回去。

=======

她终于把运尸杆收了回去。

REPLACE

【第2章】

<<<<<<< SEARCH

“白灰墙后是个废料场，我知道门朝哪边。”他说，“先讲明白，我是要把停结的钱拿回来，不是替他作保。”

=======

“白灰墙后是个废料场，我知道门朝哪边。”她说，“先讲明白，我是要把停结的钱拿回来，不是替他作保。”

REPLACE`)
    expect(result.patches).toHaveLength(7)
    expect(result.loose).toBe(true)
    expect(result.patches[0]).toEqual({
      chapterNumber: 2,
      search: "“不知道？七具尸里有你一个会喘气的，你跟我说不知道？”",
      replacement: "“不知道？七张回签，八具尸，还多出你一个会喘气的，你跟我说不知道？”",
    })
    expect(result.patches[6]).toEqual({
      chapterNumber: 2,
      search: "“白灰墙后是个废料场，我知道门朝哪边。”他说，“先讲明白，我是要把停结的钱拿回来，不是替他作保。”",
      replacement: "“白灰墙后是个废料场，我知道门朝哪边。”她说，“先讲明白，我是要把停结的钱拿回来，不是替他作保。”",
    })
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
