import type { NovelReviewResult } from "./review-adapter"
import { saveGenerationHistoryEntry } from "./generation-history"

export function formatReviewIssueSummary(results: NovelReviewResult[]): {
  blockingIssueCount: number
  nonBlockingIssueCount: number
  text: string
} {
  const blockingIssueCount = results.filter((item) => item.severity === "error").length
  const nonBlockingIssueCount = results.length - blockingIssueCount
  return {
    blockingIssueCount,
    nonBlockingIssueCount,
    text: `${blockingIssueCount} 个阻断 / ${nonBlockingIssueCount} 条非阻断建议`,
  }
}

export async function saveIndependentReviewHistory(input: {
  projectPath: string
  chapterNumber?: number
  sourcePath?: string
  results: NovelReviewResult[]
}): Promise<void> {
  const title = input.chapterNumber
    ? `第${input.chapterNumber}章 AI 审稿（独立全文复核）`
    : "章节 AI 审稿（独立全文复核）"
  await saveGenerationHistoryEntry(input.projectPath, {
    kind: "review",
    title,
    chapterNumber: input.chapterNumber,
    sourcePath: input.sourcePath,
    results: input.results,
  })
}
