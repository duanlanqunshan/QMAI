import type { TFunction } from "i18next"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "@/lib/novel/chapter-meta"
import { saveGenerationHistoryEntry } from "@/lib/novel/generation-history"
import { runSixDimensionReview, type SixReviewDimensionKey } from "@/lib/novel/dimension-review-adapter"
import { useWikiStore } from "@/stores/wiki-store"

interface StartSixDimensionReviewRunArgs {
  fileContent: string
  projectPath: string
  selectedFile: string
  t: TFunction
  onHistorySaved?: () => Promise<void> | void
  dimensionKey?: SixReviewDimensionKey
}

export async function startSixDimensionReviewRun({
  fileContent,
  projectPath,
  selectedFile,
  t,
  onHistorySaved,
  dimensionKey,
}: StartSixDimensionReviewRunArgs): Promise<void> {
  if (!selectedFile || !fileContent.trim()) return

  const parsed = parseFrontmatter(fileContent)
  const meta = parsed.frontmatter ? parseChapterMeta(parsed.frontmatter as Record<string, unknown>) : null
  const runId = `${Date.now()}-${Math.random()}`
  const currentRun = useWikiStore.getState().reviewRun
  const preservedDimensionResults = dimensionKey && currentRun?.filePath === selectedFile
    ? currentRun.dimensionResults ?? {}
    : {}
  // 解析当前实际使用的审稿模型名，让用户能看见
  const { resolveNovelModel } = await import("@/lib/novel/model-resolver")
  const { hasUsableLlm } = await import("@/lib/has-usable-llm")
  const state = useWikiStore.getState()
  const llmConfig = resolveNovelModel(state.llmConfig, state.novelConfig, "review")
  const modelName = hasUsableLlm(llmConfig)
    ? (llmConfig.model || llmConfig.provider || "未知模型")
    : "未配置模型"
  useWikiStore.getState().setReviewRun({
    runId,
    projectPath,
    filePath: selectedFile,
    running: true,
    results: [],
    dimensionResults: preservedDimensionResults,
    dimensionThinking: {},
    modelName,
  })
  // 创建本次审稿的 AbortController，挂到 store 供 UI 点"停止审稿"时调 abort()
  const controller = new AbortController()
  useWikiStore.getState().setReviewAbortController(controller)

  try {
    const dimensionResults = await runSixDimensionReview({
      projectPath,
      chapterContent: fileContent,
      chapterNumber: meta?.chapterNumber,
      dimensionKeys: dimensionKey ? [dimensionKey] : undefined,
      callbacks: {
        signal: controller.signal,
        onDimensionProgress: (activeDimension, dimensionProgress) => {
          useWikiStore.getState().finishReviewRun(runId, {
            running: true,
            activeDimension,
            dimensionProgress,
          })
        },
        onDimensionThinking: (dimensionKey, thinking) => {
          const current = useWikiStore.getState().reviewRun
          useWikiStore.getState().finishReviewRun(runId, {
            running: true,
            activeDimension: dimensionKey,
            dimensionThinking: {
              ...(current?.dimensionThinking ?? {}),
              [dimensionKey]: thinking,
            },
          })
        },
        onDimensionResult: (dimensionKey, result) => {
          const current = useWikiStore.getState().reviewRun
          useWikiStore.getState().finishReviewRun(runId, {
            running: true,
            activeDimension: dimensionKey,
            dimensionResults: {
              ...(current?.dimensionResults ?? {}),
              [dimensionKey]: result,
            },
          })
        },
      },
    })

    const nextDimensionResults = {
      ...preservedDimensionResults,
      ...dimensionResults,
    }

    useWikiStore.getState().finishReviewRun(runId, {
      running: false,
      dimensionResults: nextDimensionResults,
      error: undefined,
      activeDimension: undefined,
    })
    await saveGenerationHistoryEntry(projectPath, {
      kind: "review",
      title: meta?.chapterNumber ? t("novel.review.sixDimensionHistoryEntryTitle", { chapter: meta.chapterNumber }) : t("novel.review.sixDimensionHistoryEntryTitleNoChapter"),
      chapterNumber: meta?.chapterNumber,
      sourcePath: selectedFile,
      results: [],
      dimensionResults: nextDimensionResults,
    })
    await onHistorySaved?.()
  } catch (error) {
    console.error("六维审查失败:", error)
    // 用户主动停止时，保留已跑完维度的结果，不显示"运行失败"
    const isUserStop = controller.signal.aborted
      || (error instanceof Error && error.message === "已停止生成")
    // 非用户停止时把具体错误信息带上，方便用户排查（如未开启小说模式 / 审稿模型未配置）
    const errorMessage = error instanceof Error ? error.message : String(error)
    useWikiStore.getState().finishReviewRun(runId, {
      running: false,
      error: isUserStop ? t("novel.review.stopped") : `${t("novel.review.runFailed")}：${errorMessage}`,
      activeDimension: undefined,
    })
  } finally {
    // 释放 controller 引用
    if (useWikiStore.getState().reviewAbortController === controller) {
      useWikiStore.getState().setReviewAbortController(null)
    }
    const current = useWikiStore.getState().reviewRun
    if (current?.runId === runId && !controller.signal.aborted) {
      useWikiStore.getState().finishReviewRun(runId, {
        running: false,
        results: current.results,
        dimensionResults: current.dimensionResults,
        activeDimension: undefined,
      })
    } else if (current?.runId === runId && controller.signal.aborted) {
      useWikiStore.getState().finishReviewRun(runId, {
        running: false,
        activeDimension: undefined,
      })
    }
  }
}
