import { describe, expect, it } from "vitest"
import { extractChapterTitle, splitCreativeBasisNote } from "./chat-copy-content"

describe("splitCreativeBasisNote", () => {
  it("剥离正文末尾的创作依据说明段（2026-11-02 用户需求）", () => {
    const content = [
      "林渡看着那行字，忽然想起清晨门口那圈抢先亮起的青光。",
      "真正的异常从来不会报警。",
      "",
      "创作依据说明：本章依据『第 1 章 归档晨光』(wikilink: 第 1 章 归档晨光)的细纲要求（主视角林渡）写作，并遵循世界观前提。",
    ].join("\n")
    const { prose, note } = splitCreativeBasisNote(content)
    expect(prose).toContain("林渡看着那行字")
    expect(prose).toContain("真正的异常从来不会报警")
    expect(prose).not.toContain("创作依据说明")
    expect(note).toContain("创作依据说明")
    expect(note).toContain("wikilink")
  })

  it("说明前的 --- 分隔线归入说明侧，正文尾部干净", () => {
    const content = "正文段落一。\n\n正文段落二。\n\n---\n\n创作依据说明：依据细纲写作。"
    const { prose, note } = splitCreativeBasisNote(content)
    expect(prose).toBe("正文段落一。\n\n正文段落二。")
    expect(prose).not.toContain("---")
    expect(note).toBe("创作依据说明：依据细纲写作。")
  })

  it("无说明段时原样返回且 note 为 null", () => {
    const content = "# 第1章 归档晨光\n\n纯正文，没有附加说明。"
    const { prose, note } = splitCreativeBasisNote(content)
    expect(prose).toBe(content)
    expect(note).toBeNull()
  })

  it("正文对白中偶现同词不误截：以最后一处为准", () => {
    const content = [
      "她在报告里写下了「创作依据说明：略」几个字。",
      "继续往下推进剧情。",
      "",
      "创作依据说明：本章依据总纲与设定卷一写作。",
    ].join("\n")
    const { prose, note } = splitCreativeBasisNote(content)
    expect(prose).toContain("她在报告里写下了")
    expect(prose).toContain("继续往下推进剧情")
    expect(note).toBe("创作依据说明：本章依据总纲与设定卷一写作。")
  })
})

describe("extractChapterTitle", () => {
  it("提取 # 第N章 标题 中的名称", () => {
    expect(extractChapterTitle("# 第3章 exile的抉择\n\n正文")).toBe("exile的抉择")
  })

  it("标题行带冒号也能正确取出", () => {
    expect(extractChapterTitle("# 第3章： exile的抉择\n\n正文")).toBe("exile的抉择")
  })

  it("忽略 <think> 思考块里的「章节人物书」等,只取真实标题", () => {
    const content =
      "<think>\n章节人物书：主角 exile 的背景设定、动机与关系网……\n写作任务书：本章需推进主线。\n</think>\n\n# 第3章 exile的抉择\n\n正文内容"
    const title = extractChapterTitle(content)
    expect(title).toBe("exile的抉择")
    expect(title).not.toContain("章节人物书")
    expect(title).not.toContain("写作任务书")
  })

  it("只有章号无名称时返回 null", () => {
    expect(extractChapterTitle("# 第3章\n\n正文")).toBeNull()
  })

  it("整段无标题时返回 null", () => {
    expect(extractChapterTitle("一段普通正文，没有章节标题")).toBeNull()
  })
})
