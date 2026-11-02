/**
 * 章节切换前 flush（把编辑器本地内容落盘）的安全守卫。
 *
 * 抽成纯函数的原因：这段决策曾在"保存为正式章节"触发路径迁移时出现竞态——
 * selectedFile useEffect 先异步调用 flushChapterBeforeLeave(旧路径)，随后才把
 * fileContent/fileContentRef/lastLoadedRef 清空；而保存流程迁移完成后
 * finalChapterSave.filePath 已更新为新路径，旧路径的卫兵比对失效，flush 在
 * 清空窗口读到空内容，把刚被迁移删除的旧路径以空壳复活（用户看到
 * "多创建了一个同名空章节"）。决策必须可回归测试。
 */
export interface ChapterFinalSaveGuardInput {
  /** 即将离开的章节文件路径（旧 selectedFile） */
  path: string | null
  /** "保存为正式章节"流程是否进行中 */
  finalSaveActive: boolean
  /** 保存流程当前记录的文件路径（路径迁移后会变成新路径） */
  finalSaveFilePath: string | null
  /** 保存流程发起时的源路径（迁移前的旧路径，全程不变） */
  finalSaveSourcePath: string | null
}

/**
 * 章节切换前的 flush 是否被"保存为正式章节"流程阻塞。
 *
 * 只比对 finalSaveFilePath 不够：路径迁移（规范文件名同步）完成后它已指向新路径，
 * 旧路径比对必然失配。必须连同源路径一起兜住，迁移前后两条路径都归保存流程管理，
 * 切章 flush 一律让位——flushNow 会经 handleSave 安排写盘 timer，与迁移并发写盘
 * 正是旧路径空壳复活的根源之一。
 */
export function isChapterFlushBlockedByFinalSave(input: ChapterFinalSaveGuardInput): boolean {
  if (!input.path) return false
  if (!input.finalSaveActive) return false
  return input.finalSaveFilePath === input.path || input.finalSaveSourcePath === input.path
}

export interface ChapterFlushContentInput {
  /** flush 后从编辑器/store 读到的最新章节内容 */
  flushedMarkdown: string
  /** 最近一次磁盘加载/写入的内容快照 */
  lastLoadedContent: string
}

/**
 * flush 读到的内容是否允许写盘。
 *
 * 三种拒绝：与磁盘快照一致（无事可做）、空内容、加载错误占位。
 * 竞态窗口里 fileContentRef 可能被切文件流程清空，此时写盘会复活已删除的
 * 旧文件（空壳）或把空正文写进目标章节。用户主动清空章节应走"保存"按钮的
 * 显式手动路径，自动 flush 永不写空内容。
 */
export function shouldWriteFlushedChapterContent(input: ChapterFlushContentInput): boolean {
  if (input.flushedMarkdown === input.lastLoadedContent) return false
  if (!input.flushedMarkdown.trim()) return false
  if (/^Error loading file:/.test(input.flushedMarkdown)) return false
  return true
}
