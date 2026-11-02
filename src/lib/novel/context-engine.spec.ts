import { describe, expect, it } from "vitest"
import type { ContextPack } from "./context-engine"
import { buildContextPromptForBudget, contextPackToPrompt, contextPackToPromptWithReport } from "./context-engine"

const basePack: ContextPack = {
  task: "生成第8章",
  chapterGoal: "章节目标：找到门后的账册。",
  outline: "总纲：主线围绕旧账册展开。",
  recentSummaries: ["上一章：主角发现账册被调包。"],
  previousChapterEnding: "门后传来脚步声。",
  characterStates: "主角受伤，右手无法握刀。",
  soulDoc: "悬疑、克制。",
  characterAuras: "主角习惯先观察再行动。",
  cognitionStates: "主角尚不知道管家是同谋。",
  foreshadowingStates: "未回收：账册上的红色印记。",
  timeline: "第二日清晨。",
  terminologyGuard: "账册不可称为日记。",
  relatedSettings: "旧宅位于城北。",
  canonRules: "人物不能隔空感知。",
  characterBios: "",
  writingStyle: "",
  searchResults: "次要资料：旧宅曾经翻修。",
  graphSearchResults: "图谱：管家与商会有往来。",
  mustDo: "必须找到账册。",
  mustAvoid: "不能揭露管家身份。",
  nextChapterAdvice: "",
  revisionDirectives: "",
}

describe("contextPackToPrompt", () => {
  it("keeps legacy output unchanged when no budget is provided", () => {
    const output = contextPackToPrompt(basePack)
    expect(output).toContain("主角受伤，右手无法握刀。")
    expect(output).toContain("次要资料：旧宅曾经翻修。")
    expect(output).not.toContain("省略区块")
  })

  it("fits the prompt and omission report within a small budget", () => {
    const output = contextPackToPrompt(basePack, 40)
    expect(output).toContain("省略区块")
    expect(output.length).toBeLessThanOrEqual(160)
    expect(output).not.toContain("次要资料：旧宅曾经翻修。")
  })

  it("returns the same complete content when it fits the explicit budget", () => {
    expect(contextPackToPrompt(basePack, 100_000)).toBe(contextPackToPrompt(basePack))
  })

  it("reports which context sections were omitted by the prompt budget", () => {
    const result = contextPackToPromptWithReport(basePack, 30)
    expect(result.prompt).toContain("省略区块")
    expect(result.prompt.length).toBeLessThanOrEqual(160)
    expect(result.items.find((item) => item.title === "当前人物状态")?.status).toBe("not-injected")
    expect(result.items.find((item) => item.title === "图谱关联节点")?.status).toBe("not-injected")
    expect(result.taskGoalMissing).toBe(false)
  })

  it("reports every context field as injected, and counts fields injected in the prompt", () => {
    const report = contextPackToPromptWithReport(basePack)
    for (const item of report.items) {
      expect(item.status).toBe("injected")
      expect(item.chars).toBeGreaterThan(0)
    }
    expect(report.items.find((item) => item.title === "当前人物状态")?.chars).toBe("主角受伤，右手无法握刀。".length)
  })

  it("fits an explicit character budget and reports included sections", () => {
    const characterBudget = 5000
    const result = buildContextPromptForBudget(basePack, characterBudget)
    expect(result.prompt.length).toBeLessThanOrEqual(characterBudget)
    for (const item of result.items) {
      if (item.status === "not-injected") {
        expect(item.chars).toBe(0)
        continue
      }
      expect(item.chars).toBeGreaterThan(0)
      expect(result.prompt).toContain(item.title)
    }
    expect(result.items.every((item) => item.status === "injected")).toBe(true)
  })

  it("does not report omitted context as injected when only a minimal marker fits", () => {
    const result = contextPackToPromptWithReport(basePack, 1)
    expect(result.prompt.length).toBeLessThanOrEqual(4)
    expect(result.items.every((item) => item.status === "not-injected")).toBe(true)
  })

  it("reports a missing chapter goal when the prompt has no goal or outline", () => {
    const result = contextPackToPromptWithReport({ ...basePack, chapterGoal: "", outline: "" })
    expect(result.taskGoalMissing).toBe(true)
    expect(result.missing).toContain("当前章节目标/章纲")
  })

  it("accepts a character budget using character units", () => {
    const characterBudget = 40
    const result = buildContextPromptForBudget(basePack, characterBudget)
    expect(result.prompt.length).toBeLessThanOrEqual(characterBudget)
    expect(result.items.some((item) => item.status === "not-injected")).toBe(true)
  })
})
