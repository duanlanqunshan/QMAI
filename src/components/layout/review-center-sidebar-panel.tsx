import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { ClipboardCheck, Sparkles, AlertTriangle } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { listDirectory, readFile } from "@/commands/fs"
import { flattenMdFiles } from "@/lib/novel/chapter-utils"
import { parseFrontmatter } from "@/lib/frontmatter"
import { SIX_REVIEW_DIMENSIONS, SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/dimension-review-adapter"

const SIX_DIMENSIONS = SIX_REVIEW_DIMENSION_ORDER.map((key) => ({
  key,
  labelKey: `reviewCenter.dimension.${key}`,
}))

export function ReviewCenterSidebarPanel() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const setSelectedReviewDimension = useWikiStore((s) => s.setSelectedReviewDimension)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const setSelectedReviewFilePath = useWikiStore((s) => s.setSelectedReviewFilePath)
  const [chapterOptions, setChapterOptions] = useState<Array<{ path: string; label: string }>>([])

  useEffect(() => {
    if (!project?.path) {
      setChapterOptions([])
      setSelectedReviewFilePath("")
      return
    }

    let cancelled = false

    void listDirectory(`${project.path}/wiki/chapters`)
      .then(async (tree) => {
        if (cancelled) return
        const files = flattenMdFiles(tree)
        const options = await Promise.all(files.map(async (file) => {
          try {
            const content = await readFile(file.path)
            const parsed = parseFrontmatter(content)
            const fmTitle = typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : ""
            const headingTitle = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
            const baseTitle = fmTitle || headingTitle || file.name.replace(/\.md$/i, "")
            const label = baseTitle
            return {
              path: file.path,
              label,
            }
          } catch {
            return {
              path: file.path,
              label: file.name.replace(/\.md$/i, ""),
            }
          }
        }))
        setChapterOptions(options)
        const currentReviewFilePath = useWikiStore.getState().selectedReviewFilePath
        if (selectedFile && options.some((option) => option.path === selectedFile)) {
          setSelectedReviewFilePath(selectedFile)
        } else if (currentReviewFilePath && options.some((option) => option.path === currentReviewFilePath)) {
          setSelectedReviewFilePath(currentReviewFilePath)
        } else {
          setSelectedReviewFilePath(options[0]?.path ?? "")
        }
      })
      .catch(() => {
        if (cancelled) return
        setChapterOptions([])
        setSelectedReviewFilePath("")
      })

    return () => {
      cancelled = true
    }
  }, [project?.path, selectedFile, setSelectedReviewFilePath])

  // 各六维维度的 issue 数量徽章 — 仅统计六维审查结果
  const dimensionCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const dim of SIX_DIMENSIONS) {
      counts[dim.key] = reviewRun?.dimensionResults?.[dim.key]?.issues.length ?? 0
    }
    return counts
  }, [reviewRun?.dimensionResults])

  // AI 审稿结果数量（用于 AI 审稿入口显示徽章）
  const aiReviewCount = useMemo(() => {
    return reviewRun?.results?.length ?? 0
  }, [reviewRun?.results])

  // 底部统计：阻塞(error) / 高(warning) / 中(info) / 低(其它)
  // 同时累加六维审查 + AI 审稿两套结果，让用户一眼看到总问题量
  const totalBySeverity = useMemo(() => {
    const counts = { blocking: 0, high: 0, medium: 0, low: 0 }
    const tally = (severity: string) => {
      if (severity === "error") counts.blocking++
      else if (severity === "warning") counts.high++
      else if (severity === "info") counts.medium++
      else counts.low++
    }
    // 六维审查结果
    for (const key of SIX_REVIEW_DIMENSION_ORDER) {
      for (const issue of reviewRun?.dimensionResults?.[key]?.issues ?? []) {
        tally(issue.severity)
      }
    }
    // AI 审稿结果
    for (const issue of reviewRun?.results ?? []) {
      tally(issue.severity)
    }
    return counts
  }, [reviewRun?.dimensionResults, reviewRun?.results])

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center border-b px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ClipboardCheck className="h-4 w-4 text-primary" />
          {t("reviewCenter.title")}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-3">
        <div className="mb-3">
          <div className="px-1 mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.chapterTarget")}
          </div>
          <select
            value={selectedReviewFilePath}
            onChange={(event) => setSelectedReviewFilePath(event.target.value)}
            disabled={chapterOptions.length === 0}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            {chapterOptions.length === 0 ? (
              <option value="">{t("reviewCenter.noChapterAvailable")}</option>
            ) : (
              chapterOptions.map((option) => (
                <option key={option.path} value={option.path}>
                  {option.label}
                </option>
              ))
            )}
          </select>
        </div>

        <div className="mb-3">
          <div className="px-1 mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.aiReview")}
          </div>
          <button
            type="button"
            onClick={() => setSelectedReviewDimension("ai-review")}
            className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
              selectedReviewDimension === "ai-review" ? "qm-selected" : "text-muted-foreground qm-hover"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4" />
                <span>{t("reviewCenter.aiReview")}</span>
              </div>
              {aiReviewCount > 0 && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs">{aiReviewCount}</span>
              )}
            </div>
          </button>
        </div>

        <div className="mb-3">
          <div className="px-1 mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.sixDimensions")}
          </div>
          <div className="space-y-1">
            {SIX_DIMENSIONS.map((dim) => {
              const dimResult = reviewRun?.dimensionResults?.[dim.key]
              const hasReviewed = dimResult !== undefined
              const issueCount = dimensionCounts[dim.key]
              const isRunning = reviewRun?.running && reviewRun?.activeDimension === dim.key
              // 有 issue 用红色徽章，无 issue 但已审过用绿色对勾
              const badgeClass = issueCount > 0
                ? "rounded px-1.5 py-0.5 text-xs bg-red-500/15 text-red-600 dark:text-red-400"
                : "rounded px-1.5 py-0.5 text-xs bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              return (
                <button
                  key={dim.key}
                  type="button"
                  onClick={() => setSelectedReviewDimension(dim.key)}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    selectedReviewDimension === dim.key ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="truncate">{t(dim.labelKey)}</span>
                    </div>
                    {isRunning ? (
                      <span className="text-xs text-primary">{SIX_REVIEW_DIMENSIONS[dim.key].label}</span>
                    ) : hasReviewed ? (
                      <span className={badgeClass}>
                        {issueCount > 0 ? issueCount : "✓"}
                      </span>
                    ) : null}
                  </div>
                </button>
              )
            })}
          </div>
        </div>

        <div className="px-1 text-xs text-muted-foreground">
          {t("reviewCenter.stats", totalBySeverity)}
        </div>
        {/* 切章节提示：审稿运行中且当前预览章节 != 审稿目标章节时显示 */}
        {reviewRun?.running && reviewRun?.filePath && selectedReviewFilePath && reviewRun.filePath !== selectedReviewFilePath && (
          <div className="mt-2 flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="flex-1">
              {t("reviewCenter.chapterMismatchShort")}
            </span>
            <button
              type="button"
              onClick={() => setSelectedReviewFilePath(reviewRun.filePath!)}
              className="shrink-0 underline decoration-dotted hover:text-amber-800 dark:hover:text-amber-300"
            >
              {t("reviewCenter.backToReviewChapter")}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
