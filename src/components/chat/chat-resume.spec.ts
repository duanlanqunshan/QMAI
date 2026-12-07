import { describe, expect, it } from "vitest"
import {
  appendContinueUnfinishedDeepChapterContext,
  buildContinueUnfinishedDeepChapterPrompt,
  canContinueUnfinishedDeepChapter,
  extractContinueUnfinishedDeepChapterContext,
  stripContinueUnfinishedDeepChapterContext,
  resolveDeepChapterResumeCheckpoint,
  getUnfinishedDeepChapterProse,
} from "./chat-resume"

describe("chat deep chapter resume", () => {
  it("拒绝把继续命令当作原始需求的坏快照，并恢复真实任务书", () => {
    const root = "<think>\n## 阶段2·写作任务书 ✅\n真实任务书\n</think>"
    const content = appendContinueUnfinishedDeepChapterContext(root + "\n出错：继续未完成失败", {
      originalRequest: "生成第2章",
      resumeContext: root,
      checkpoint: { version: 1, originalRequest: "继续未完成", stage: "after_draft", taskBrief: "错误快照", draftContent: "不可信正文" },
    })

    expect(extractContinueUnfinishedDeepChapterContext(content)?.checkpoint).toBeUndefined()
    expect(resolveDeepChapterResumeCheckpoint(content, "生成第2章", 2)).toMatchObject({
      originalRequest: "生成第2章", stage: "after_task_brief", taskBrief: "真实任务书",
    })
  })

  it("失败消息仅提取真实正文，不保存思考、阶段总结、错误或隐藏恢复数据", () => {
    const prose = "# 第3章\n\n真实正文，仍然保留原有细节。"
    const content = appendContinueUnfinishedDeepChapterContext(
      `<think>思考不是正文</think>\n${prose}\n\n已完成阶段：初稿。\n\n出错：继续未完成失败：未返回后续内容`,
      { originalRequest: "生成第3章", resumeContext: "不属于正文的隐藏数据" },
    )

    expect(getUnfinishedDeepChapterProse(content)).toBe(prose)
    expect(getUnfinishedDeepChapterProse("<think>只有思考</think>\n出错：继续未完成失败：错误说明")).toBe("")
  })

  it("没有完成标记的思考不能被升级为任务书或正文快照", () => {
    const content = "<think>\n## 阶段2：写作任务书\n仍在思考，未返回完整计划\n</think>\n出错：继续未完成失败"
    expect(resolveDeepChapterResumeCheckpoint(content, "生成第1章", 1)).toBeUndefined()
  })

  it("旧消息无快照时只恢复原始链中已确认的任务书和正文，不采纳后续失败思考", () => {
    const draft = "# 第3章 旧屋\n\n" + "主角沿着旧屋的门廊往里走，始终没有泄露自己的来意。".repeat(20)
    const root = [
      "<think>\n## 阶段2·写作任务书 ✅\n已经确认的任务书\n</think>",
      `<think>\n## 阶段3·正文初稿 ✅（约500字）\n${draft}\n</think>`,
      "出错：深度生成章节失败：网络断开",
    ].join("\n\n")
    const failed = appendContinueUnfinishedDeepChapterContext("<think>后续失败思考</think>\n出错：继续未完成失败", {
      originalRequest: "生成第3章",
      rootResumeContext: root,
      resumeContext: "<think>\n## 阶段3·正文初稿 ✅\n这只是后续失败思考，不能覆盖原稿\n</think>",
    })

    const checkpoint = resolveDeepChapterResumeCheckpoint(failed, "生成第3章", 3)

    expect(checkpoint).toMatchObject({
      version: 1,
      originalRequest: "生成第3章",
      chapterNumber: 3,
      stage: "after_draft",
      taskBrief: "已经确认的任务书",
      draftContent: draft,
    })
    expect(checkpoint?.draftContent).not.toContain("后续失败思考")
  })

  it("only allows continuation for failed deep chapter messages with thinking content", () => {
    expect(canContinueUnfinishedDeepChapter("<think>阶段1</think>\n\n出错：深度生成章节失败：无法连接")).toBe(true)
    expect(canContinueUnfinishedDeepChapter("<think>## 继续未完成\n已经继续了一段</think>\n\n出错：继续未完成失败：error sending request")).toBe(true)
    expect(canContinueUnfinishedDeepChapter("出错：深度生成章节失败：无法连接")).toBe(false)
    expect(canContinueUnfinishedDeepChapter("<think>阶段1</think>\n\n普通回答")).toBe(false)
  })

  it("builds a continuation prompt that reuses previous thinking without restarting all stages", () => {
    const prompt = buildContinueUnfinishedDeepChapterPrompt({
      originalRequest: "生成第7章内容",
      failedAssistantContent: "<think>\n## 阶段1：上下文分析\n## 阶段6：简单审查\n</think>\n\n出错：深度生成章节失败：error sending request",
    })

    expect(prompt).toContain("生成第7章内容")
    expect(prompt).toContain("阶段6：简单审查")
    expect(prompt).toContain("不要从头重复生成这些阶段")
    expect(prompt).toContain("从第一次未完成的那个缺口继续")
    expect(prompt).toContain("节省 token")
  })

  it("persists the original deep request in a hidden resume context", () => {
    const visible = "<think>阶段1：上下文分析</think>\n\n出错：深度生成章节失败：HTTP 429"
    const withContext = appendContinueUnfinishedDeepChapterContext(visible, {
      originalRequest: "生成第3章，主角进入旧城",
      resumeContext: "阶段1：上下文分析\n阶段2：任务书\n目标：生成第3章",
      rootResumeContext: "阶段1：上下文分析\n阶段2：任务书\n阶段4：字数审核与正文优化",
      checkpoint: {
        version: 1,
        originalRequest: "生成第3章，主角进入旧城",
        chapterNumber: 3,
        stage: "after_review",
        taskBrief: "任务书",
        draftContent: "正文草稿",
        reviewResults: [],
      },
    })

    expect(withContext).toContain(visible)
    expect(stripContinueUnfinishedDeepChapterContext(withContext)).toBe(visible)

    const parsed = extractContinueUnfinishedDeepChapterContext(withContext)
    expect(parsed?.originalRequest).toBe("生成第3章，主角进入旧城")
    expect(parsed?.resumeContext).toContain("阶段2：任务书")
    expect(parsed?.rootResumeContext).toContain("阶段4：字数审核与正文优化")
    expect(parsed?.checkpoint?.stage).toBe("after_review")
  })

  it("uses the persisted original request instead of the visible continue command", () => {
    const prompt = buildContinueUnfinishedDeepChapterPrompt({
      originalRequest: "继续未完成",
      failedAssistantContent: "<think>## 继续未完成\n只有很短的二次失败思考</think>\n\n出错：继续未完成失败：HTTP 429",
      resumeContext: "原始阶段1：上下文分析\n原始阶段2：任务书\n章节目标：生成第3章，主角进入旧城",
      persistedOriginalRequest: "生成第3章，主角进入旧城",
    })

    expect(prompt).toContain("生成第3章，主角进入旧城")
    expect(prompt).toContain("原始阶段2：任务书")
    expect(prompt).not.toContain("原始用户请求：\n继续未完成")
  })

  it("keeps the first unfinished chain as the primary resume context after later retries fail", () => {
    const prompt = buildContinueUnfinishedDeepChapterPrompt({
      originalRequest: "继续未完成",
      persistedOriginalRequest: "生成第3章，主角进入旧城",
      failedAssistantContent: "<think>## 继续未完成\n只有很短的二次失败思考</think>\n\n出错：继续未完成失败：HTTP 429",
      rootResumeContext: "原始阶段4：字数审核与正文优化\n第 1 次优化完成",
      resumeContext: "原始阶段4：字数审核与正文优化\n第 1 次优化完成\n\n## 最近一次继续未完成失败时的输出\n只有很短的二次失败思考",
    })

    expect(prompt).toContain("原始阶段4：字数审核与正文优化")
    expect(prompt).toContain("最近一次“继续未完成”失败时的输出如下")
    expect(prompt).toContain("以原始阶段链为准")
  })
})
