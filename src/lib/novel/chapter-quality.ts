import type { NovelReviewResult } from "./review-adapter"
import type { ChapterTitleInfo } from "./chapter-title"

export type ChapterReviewCompletion = "completed" | "failed" | "skipped"
export type ChapterReviewMode = "full" | "compact" | "not-run"

/** 随章节消息传递的真实质量状态；空审稿结果不能替代这些字段。 */
export interface ChapterQualityStatus {
  initialReview: ChapterReviewCompletion
  finalReview: ChapterReviewCompletion
  initialReviewMode: ChapterReviewMode
  finalReviewMode: ChapterReviewMode
  requiresManualReview: boolean
  /** false 表示润色失败或回退，不能在完成汇总中声称润色成功。 */
  polishCompleted?: boolean
  initialReviewReason?: string
  finalReviewReason?: string
  blockingIssueCount?: number
  /** 最近一次审稿的完整结果；数量摘要不能替代这些详情。 */
  reviewIssues?: NovelReviewResult[]
  reviewIssueSource?: "initial" | "final" | "independent"
  /** 标题及来源；已有标题不会被自动命名覆盖。 */
  chapterTitle?: ChapterTitleInfo
}
