import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { useCallback } from "react"
import { ReviewView } from "./review-view"
import { DashboardView } from "@/components/dashboard/dashboard-view"
import { Button } from "@/components/ui/button"
import { readFile } from "@/commands/fs"
import { startSixDimensionReviewRun } from "@/lib/novel/start-six-dimension-review-run"
import { SIX_REVIEW_DIMENSION_ORDER, type SixReviewDimensionKey } from "@/lib/novel/dimension-review-adapter"

function isSixReviewDimensionKey(value: string | null): value is SixReviewDimensionKey {
  return SIX_REVIEW_DIMENSION_ORDER.includes(value as SixReviewDimensionKey)
}

export function ReviewCenterView() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const novelMode = useWikiStore((s) => s.novelMode)

  if (selectedReviewDimension === "ai-review") {
    return <ReviewView />
  }

  if (!selectedReviewDimension || !novelMode) {
    return <DashboardView headerActions={<ReviewStartButton />} />
  }

  if (!isSixReviewDimensionKey(selectedReviewDimension)) {
    return <DashboardView headerActions={<ReviewStartButton />} />
  }

  return (
    <ReviewView
      title={t(`reviewCenter.dimension.${selectedReviewDimension}`)}
      emptyMessage={t("reviewCenter.noResults")}
      dimensionKey={selectedReviewDimension}
    />
  )
}

function ReviewStartButton() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const isReviewing = reviewRun?.running ?? false
  const canReview = Boolean(project?.path && selectedReviewFilePath) && !isReviewing

  const handleStartReview = useCallback(() => {
    if (!project?.path) {
      console.warn("[ReviewStartButton] 跳过：project.path 未就绪")
      useWikiStore.getState().setReviewRun({
        runId: `${Date.now()}-${Math.random()}`,
        projectPath: "",
        filePath: "",
        running: false,
        results: [],
        dimensionResults: {},
        dimensionThinking: {},
        modelName: "",
        error: "请先在左侧选择项目目录。",
      })
      return
    }
    if (!selectedReviewFilePath) {
      console.warn("[ReviewStartButton] 跳过：selectedReviewFilePath 未就绪")
      useWikiStore.getState().setReviewRun({
        runId: `${Date.now()}-${Math.random()}`,
        projectPath: project.path,
        filePath: "",
        running: false,
        results: [],
        dimensionResults: {},
        dimensionThinking: {},
        modelName: "",
        error: "请先选择审查章节。",
      })
      return
    }
    if (isReviewing) {
      console.warn("[ReviewStartButton] 跳过：审查正在运行中")
      return
    }
    void readFile(selectedReviewFilePath)
      .then((content) => startSixDimensionReviewRun({
        fileContent: content,
        projectPath: project.path,
        selectedFile: selectedReviewFilePath,
        t,
      }))
      .catch((error) => {
        console.error("[ReviewStartButton] 读取审查章节失败:", error)
        useWikiStore.getState().setReviewRun({
          runId: `${Date.now()}-${Math.random()}`,
          projectPath: project.path,
          filePath: selectedReviewFilePath,
          running: false,
          results: [],
          dimensionResults: {},
          dimensionThinking: {},
          modelName: "",
          error: `读取章节失败：${error instanceof Error ? error.message : String(error)}`,
        })
      })
  }, [isReviewing, project?.path, selectedReviewFilePath, t])

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={handleStartReview}
      disabled={!canReview}
      title={selectedReviewFilePath ? undefined : "请先在左侧选择审查章节"}
    >
      {isReviewing ? t("reviewCenter.reviewingAction") : t("reviewCenter.startReview")}
    </Button>
  )
}
