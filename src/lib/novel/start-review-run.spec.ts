import { beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { startNovelReviewRun } from "./start-review-run"

const mocks = vi.hoisted(() => ({
  reviewChapter: vi.fn(),
  saveGenerationHistoryEntry: vi.fn(),
  persistRevisionFeedbackForChapter: vi.fn(),
  pickRevisionFeedbackFromReviewResults: vi.fn(() => []),
}))

vi.mock("./review-adapter", () => ({
  reviewChapter: mocks.reviewChapter,
}))

vi.mock("./generation-history", () => ({
  saveGenerationHistoryEntry: mocks.saveGenerationHistoryEntry,
}))

vi.mock("./revision-feedback", () => ({
  persistRevisionFeedbackForChapter: mocks.persistRevisionFeedbackForChapter,
  pickRevisionFeedbackFromReviewResults: mocks.pickRevisionFeedbackFromReviewResults,
}))

describe("startNovelReviewRun", () => {
  beforeEach(() => {
    useWikiStore.getState().setReviewRun(null)
    mocks.reviewChapter.mockReset()
    mocks.saveGenerationHistoryEntry.mockReset()
    mocks.persistRevisionFeedbackForChapter.mockReset()
    mocks.pickRevisionFeedbackFromReviewResults.mockReset()
    mocks.pickRevisionFeedbackFromReviewResults.mockReturnValue([])
  })

  it("stores review thinking while the review is running", async () => {
    mocks.reviewChapter.mockImplementation(async (
      _projectPath: string,
      _fileContent: string,
      _chapterNumber: number | undefined,
      callbacks: { onThinking?: (content: string) => void; onContextLoaded?: (ctx: unknown) => void },
    ) => {
      callbacks.onContextLoaded?.({ chapter: "审稿第8章", wikiSources: ["林渡·A-7审计官"] })
      callbacks.onThinking?.("正在审稿...")
      const current = useWikiStore.getState().reviewRun
      expect(current?.running).toBe(true)
      expect(current?.thinking).toContain("正在审稿")
      return []
    })

    await startNovelReviewRun({
      fileContent: "---\nchapterNumber: 8\n---\n正文",
      projectPath: "E:/Novel",
      selectedFile: "E:/Novel/wiki/chapters/008.md",
      t: ((key: string) => key) as never,
    })

    expect(useWikiStore.getState().reviewRun?.thinking).toContain("正在审稿")
    expect(useWikiStore.getState().reviewRun?.loadedContext?.chapter).toBe("审稿第8章")
    expect(useWikiStore.getState().reviewRun?.loadedContext?.wikiSources).toEqual(["林渡·A-7审计官"])
  })
})
