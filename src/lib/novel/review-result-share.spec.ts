import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NovelReviewResult } from "./review-adapter"
import { formatReviewIssueSummary, saveIndependentReviewHistory } from "./review-result-share"
import { saveGenerationHistoryEntry } from "./generation-history"

vi.mock("./generation-history", () => ({
  saveGenerationHistoryEntry: vi.fn(async () => ({})),
}))

const issues: NovelReviewResult[] = [
  { severity: "warning", type: "timeline", message: "时刻需核对", evidence: "戌末", relatedMemory: "亥正", suggestion: "补充对照" },
  { severity: "info", type: "style", message: "措辞可精简", evidence: "重复句", relatedMemory: "", suggestion: "合并句子" },
]

describe("review result sharing", () => {
  beforeEach(() => {
    vi.mocked(saveGenerationHistoryEntry).mockClear()
  })

  it("将 error 与 warning/info 分开统计为非阻断建议", () => {
    expect(formatReviewIssueSummary(issues)).toEqual({
      blockingIssueCount: 0,
      nonBlockingIssueCount: 2,
      text: "0 个阻断 / 2 条非阻断建议",
    })
    expect(formatReviewIssueSummary([
      { ...issues[0]!, severity: "error" as const },
      issues[1]!,
    ]).text).toBe("1 个阻断 / 1 条非阻断建议")
  })

  it("独立全文复核使用与手动审稿相同的历史入库接口", async () => {
    await saveIndependentReviewHistory({
      projectPath: "E:/Novel",
      chapterNumber: 2,
      sourcePath: "E:/Novel/wiki/chapters/chapter-002.md",
      results: issues,
    })

    expect(saveGenerationHistoryEntry).toHaveBeenCalledWith("E:/Novel", {
      kind: "review",
      title: "第2章 AI 审稿（独立全文复核）",
      chapterNumber: 2,
      sourcePath: "E:/Novel/wiki/chapters/chapter-002.md",
      results: issues,
    })
  })
})
