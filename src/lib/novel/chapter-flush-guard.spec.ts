import { describe, expect, it } from "vitest"
import { isChapterFlushBlockedByFinalSave, shouldWriteFlushedChapterContent } from "./chapter-flush-guard"

describe("isChapterFlushBlockedByFinalSave", () => {
  it("无路径时不阻塞", () => {
    expect(isChapterFlushBlockedByFinalSave({
      path: null,
      finalSaveActive: true,
      finalSaveFilePath: "P/wiki/chapters/chapter-005.md",
      finalSaveSourcePath: "P/wiki/chapters/chapter-005.md",
    })).toBe(false)
  })

  it("保存流程未进行时不阻塞", () => {
    expect(isChapterFlushBlockedByFinalSave({
      path: "P/wiki/chapters/chapter-005.md",
      finalSaveActive: false,
      finalSaveFilePath: "P/wiki/chapters/chapter-005.md",
      finalSaveSourcePath: "P/wiki/chapters/chapter-005.md",
    })).toBe(false)
  })

  it("保存流程进行中且 filePath 等于切换路径时阻塞（原有行为）", () => {
    expect(isChapterFlushBlockedByFinalSave({
      path: "P/wiki/chapters/chapter-005.md",
      finalSaveActive: true,
      finalSaveFilePath: "P/wiki/chapters/chapter-005.md",
      finalSaveSourcePath: null,
    })).toBe(true)
  })

  it("迁移后 filePath 指向新路径时，旧路径仍须被 sourcePath 兜住（本次修复）", () => {
    // 复现原 bug：路径迁移完成后 finalChapterSave.filePath 已是新路径，
    // 切章 flush 带着旧路径进来，旧卫兵只比对 filePath 必然失配。
    expect(isChapterFlushBlockedByFinalSave({
      path: "P/wiki/chapters/chapter-005.md",
      finalSaveActive: true,
      finalSaveFilePath: "P/wiki/chapters/第5章-风起.md",
      finalSaveSourcePath: "P/wiki/chapters/chapter-005.md",
    })).toBe(true)
  })

  it("新路径同样被阻塞（迁移前后两条路径都归保存流程管理）", () => {
    expect(isChapterFlushBlockedByFinalSave({
      path: "P/wiki/chapters/第5章-风起.md",
      finalSaveActive: true,
      finalSaveFilePath: "P/wiki/chapters/第5章-风起.md",
      finalSaveSourcePath: "P/wiki/chapters/chapter-005.md",
    })).toBe(true)
  })

  it("路径与保存流程无关时不阻塞", () => {
    expect(isChapterFlushBlockedByFinalSave({
      path: "P/wiki/chapters/chapter-006.md",
      finalSaveActive: true,
      finalSaveFilePath: "P/wiki/chapters/第5章-风起.md",
      finalSaveSourcePath: "P/wiki/chapters/chapter-005.md",
    })).toBe(false)
  })
})

describe("shouldWriteFlushedChapterContent", () => {
  it("内容与磁盘快照一致时不写盘", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: "# 第5章\n\n正文",
      lastLoadedContent: "# 第5章\n\n正文",
    })).toBe(false)
  })

  it("空内容绝不写盘（切文件竞态曾把已删除的旧路径以空壳复活）", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: "",
      lastLoadedContent: "# 第5章\n\n正文",
    })).toBe(false)
  })

  it("仅空白字符的内容绝不写盘", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: " \n\t\n",
      lastLoadedContent: "# 第5章\n\n正文",
    })).toBe(false)
  })

  it("加载错误占位绝不写盘", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: "Error loading file: 系统找不到指定的路径",
      lastLoadedContent: "# 第5章\n\n正文",
    })).toBe(false)
  })

  it("有实际修改的内容允许写盘", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: "# 第5章\n\n正文（新）",
      lastLoadedContent: "# 第5章\n\n正文",
    })).toBe(true)
  })

  it("空快照（新建未落盘）下有内容允许写盘", () => {
    expect(shouldWriteFlushedChapterContent({
      flushedMarkdown: "# 第5章\n\n首次内容",
      lastLoadedContent: "",
    })).toBe(true)
  })
})
