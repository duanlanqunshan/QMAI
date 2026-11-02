import { expect, test } from "vitest"
import { getCopyableAssistantContent, extractChapterRewriteContent } from "./chat-copy-content"

test("copies generated chapter edit content instead of surrounding context", () => {
  const content = [
    "Outline context that should not be copied.",
    "",
    '<file_edit path="wiki/chapters/chapter-003.md">',
    "<search>",
    "Old chapter text.",
    "</search>",
    "<replace>",
    "# Chapter 3",
    "",
    "The usable chapter body starts here.",
    "</replace>",
    "</file_edit>",
  ].join("\n")

  const copied = getCopyableAssistantContent(content)

  expect(copied).toContain("The usable chapter body starts here.")
  expect(copied).not.toContain("Outline context")
  expect(copied).not.toContain("<file_edit")
})

test("extractChapterRewriteContent: 剥引导语保留章标题（整章重写路径）", () => {
  const content = [
    "AI 判定需要整章重写而非局部修改。请阅读确认后点击下方保存按钮写入：",
    "",
    "# 第6章 不肯消失的人",
    "",
    "沈野把那条日志又看了一遍。",
  ].join("\n")

  const result = extractChapterRewriteContent(content)
  expect(result).not.toBeNull()
  if (result == null) return

  // 引导语必须被剥掉
  expect(result).not.toContain("AI 判定")
  // 细纲标题必须完整保留
  expect(result.startsWith("# 第6章 不肯消失的人")).toBe(true)
  expect(result).toContain("沈野把")
})

test("extractChapterRewriteContent: 无章节标题时返回 null（避免误剥普通对话）", () => {
  const content = "这是一段普通的章节生成正文，没有 # 第N章 标题。"
  expect(extractChapterRewriteContent(content)).toBeNull()
})

test("extractChapterRewriteContent: 思考块内含章节标题时不能截到思考块内部（回归）", () => {
  // 深度生成消息：<think> 块里是写作任务书/思考过程（含 "# 第7章" 行），
  // 最终正文在 </think> 之后。若截取起点落在 <think> 块内部，会把任务书当作正文。
  const content = [
    "<think>",
    "## 阶段2·写作任务书 ✅",
    "# 第7章 请把未来还给活人",
    "## 一、上下文缺失与最小补全方向",
    "### 1. 顾惜时角色卡 (关键缺失)",
    "</think>",
    "",
    "# 第7章 请把未来还给活人",
    "",
    "论借的是东区旧文化站的三层活动厅……",
  ].join("\n")

  const result = extractChapterRewriteContent(content)
  expect(result).not.toBeNull()
  if (result == null) return

  // 必须跳过思考块，只从最终正文（</think> 之后）的标题开始
  expect(result.startsWith("# 第7章 请把未来还给活人")).toBe(true)
  expect(result).toContain("论借的是东区旧文化站")
  // 写作任务书/思考过程资料不得混入
  expect(result).not.toContain("写作任务书")
  expect(result).not.toContain("上下文缺失")
  expect(result).not.toContain("<think>")
})

