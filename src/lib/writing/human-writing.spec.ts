import { describe, expect, it } from "vitest"
import { buildDeAiRewriteMessages } from "@/lib/novel/de-ai-adapter"
import { buildPolishSelectionMessages } from "@/lib/chapter-selection"
import { buildDeepChapterDraftPrompt, buildDeepChapterRevisionPrompt, buildDeepChapterFinalPolishPrompt, buildDeepChapterBriefPrompt, buildDeepChapterExpansionPrompt, buildDeepChapterLengthRewritePrompt } from "@/lib/novel/deep-chapter-prompts"
import { buildHumanWritingDirective, isProseWritingRequest } from "./human-writing"
import { buildReviewRewritePlanMessages } from "@/lib/review-rewrite-plan"

describe("正文默认真人感写作", () => {
  it("审稿修改仅对replacement_text启用，不破坏JSON与原文定位", () => {
    const messages = buildReviewRewritePlanMessages({ message: "节奏", chapterContent: "原句" })
    expect(messages[0].content).toContain("Human Writing")
    expect(messages[0].content).toContain("只输出一个 JSON 数组")
    expect(messages[0].content).toContain("original_text")
    expect(messages[1].content).toContain("原句")
  })
  it("文章请求启用，JSON抽取不启用，自定义规则仍保留", () => {
    expect(isProseWritingRequest("帮我写一篇文章")).toBe(true)
    expect(isProseWritingRequest("修改这篇文章")).toBe(true)
    expect(isProseWritingRequest("提取事实，只输出JSON")).toBe(false)
    expect(buildHumanWritingDirective("保持克制")).toContain("保持克制")
    expect(buildHumanWritingDirective()).not.toContain("每章至少 1 处")
    expect(buildHumanWritingDirective()).not.toContain("删除 **20%**")
    expect(buildHumanWritingDirective(buildHumanWritingDirective())).toBe(buildHumanWritingDirective())
  })
  it("深度写作全部正文阶段携带技能，任务书不注入", () => {
    const prompts = [
      buildDeepChapterDraftPrompt("上下文", "任务书", "写作", 1),
      buildDeepChapterRevisionPrompt("上下文", "任务书", "正文", [], "改稿", 1),
      buildDeepChapterFinalPolishPrompt("上下文", "任务书", "正文", "润色", 1),
      buildDeepChapterExpansionPrompt("上下文", "任务书", "正文", "扩写", 1),
      buildDeepChapterLengthRewritePrompt("上下文", "任务书", "正文", "整理", 1),
    ]
    for (const prompt of prompts) expect(prompt).toContain("Human Writing")
    expect(buildDeepChapterBriefPrompt("上下文", "写作", 1)).not.toContain("Human Writing")
  })
  it("整文去AI味和选区润色使用同一技能并保留原文", () => {
    for (const messages of [buildDeAiRewriteMessages("原文"), buildPolishSelectionMessages("原文")]) {
      expect(messages[0].content).toContain("Human Writing")
      expect(messages[1].content).toContain("原文")
    }
  })
})
