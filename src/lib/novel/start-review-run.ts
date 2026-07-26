import type { TFunction } from "i18next"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "@/lib/novel/chapter-meta"
import { reviewChapter } from "@/lib/novel/review-adapter"
import { persistRevisionFeedbackForChapter, pickRevisionFeedbackFromReviewResults } from "@/lib/novel/revision-feedback"
import { saveGenerationHistoryEntry } from "@/lib/novel/generation-history"
import { getFileStem } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { createReviewThinkingPublisher } from "./review-thinking-publisher"
import { yieldToBrowserFrame } from "./yield-to-browser"

interface StartNovelReviewRunArgs {
  fileContent: string
  projectPath: string
  selectedFile: string
  t: TFunction
  onHistorySaved?: () => Promise<void> | void
}

export interface ReviewChapterTarget {
  chapterNumber?: number
}

function parseChapterNumberFromSelectedFile(selectedFile: string): number | undefined {
  const stem = getFileStem(selectedFile).trim()
  const chineseChapter = stem.match(/第\s*0*(\d+)\s*章/)
  if (chineseChapter) return Number(chineseChapter[1])

  const slugChapter = stem.match(/chapter[-_\s]*0*(\d+)/i)
  if (slugChapter) return Number(slugChapter[1])

  const numericStem = stem.match(/^0*(\d+)$/)
  if (numericStem) return Number(numericStem[1])

  return undefined
}

export function resolveReviewChapterTarget(fileContent: string, selectedFile: string): ReviewChapterTarget {
  const parsed = parseFrontmatter(fileContent)
  const meta = parsed.frontmatter ? parseChapterMeta(parsed.frontmatter as Record<string, unknown>) : null
  const selectedChapterNumber = parseChapterNumberFromSelectedFile(selectedFile)

  return {
    chapterNumber: selectedChapterNumber ?? meta?.chapterNumber,
  }
}

export async function startNovelReviewRun({
  fileContent,
  projectPath,
  selectedFile,
  t,
  onHistorySaved,
}: StartNovelReviewRunArgs): Promise<void> {
  if (!selectedFile || !fileContent.trim()) return

  const target = resolveReviewChapterTarget(fileContent, selectedFile)
  const runId = `${Date.now()}-${Math.random()}`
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
    modelName,
    currentStageIndex: -1,
    currentStageTitle: "",
    startedAtMs: Date.now(),
  })
  // 创建本次审稿的 AbortController，挂到 store 供 UI 点"停止审稿"时可调 abort()
  const controller = new AbortController()
  useWikiStore.getState().setReviewAbortController(controller)
  await yieldToBrowserFrame()
  const thinkingPublisher = createReviewThinkingPublisher({
    publish: (thinking) => {
      useWikiStore.getState().finishReviewRun(runId, { running: true, thinking })
    },
  })

  try {
    const results = await reviewChapter(projectPath, fileContent, target.chapterNumber, {
      onThinking: (thinking) => {
        thinkingPublisher.publish(thinking)
      },
      onStageChange: (stageIndex, stageTitle) => {
        useWikiStore.getState().finishReviewRun(runId, {
          running: true,
          currentStageIndex: stageIndex,
          currentStageTitle: stageTitle,
        })
      },
    }, controller.signal)
    thinkingPublisher.flush()
    useWikiStore.getState().finishReviewRun(runId, { running: true, results, error: undefined })
    await saveGenerationHistoryEntry(projectPath, {
      kind: "review",
      title: target.chapterNumber ? t("novel.review.aiHistoryEntryTitle", { chapter: target.chapterNumber }) : t("novel.review.aiHistoryEntryTitleNoChapter"),
      chapterNumber: target.chapterNumber,
      sourcePath: selectedFile,
      results,
    })
    await onHistorySaved?.()

    if (target.chapterNumber) {
      await persistRevisionFeedbackForChapter(
        projectPath,
        target.chapterNumber,
        "review",
        pickRevisionFeedbackFromReviewResults(results),
      )
    }
  } catch (error) {
    console.error("审查失败:", error)
    thinkingPublisher.flush()
    // 用户主动停止时，保留已完成的中间结果，不向用户显示"运行失败"
    const isUserStop = controller.signal.aborted
      || (error instanceof Error && error.message === "已停止生成")
    if (isUserStop) {
      useWikiStore.getState().finishReviewRun(runId, {
        running: true,
        error: t("novel.review.stopped"),
      })
    } else {
      useWikiStore.getState().finishReviewRun(runId, { running: true, error: t("novel.review.runFailed") })
    }
  } finally {
    thinkingPublisher.flush()
    // 释放 controller 引用（避免下一次启动时被旧的引用占坑）
    if (useWikiStore.getState().reviewAbortController === controller) {
      useWikiStore.getState().setReviewAbortController(null)
    }
    const current = useWikiStore.getState().reviewRun
    if (current?.runId === runId && !controller.signal.aborted) {
      useWikiStore.getState().finishReviewRun(runId, { running: false, results: current.results })
    } else if (current?.runId === runId && controller.signal.aborted) {
      useWikiStore.getState().finishReviewRun(runId, { running: false })
    }
  }
}
