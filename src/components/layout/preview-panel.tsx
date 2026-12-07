import { Suspense, lazy, useEffect, useCallback, useRef, useMemo, useState, useLayoutEffect } from "react"
import { useTranslation } from "react-i18next"
import { Check, MoreHorizontal, Save, X } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import type { FinalChapterSavePhase } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { deleteFile, fileExists, readFile, writeFile, listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { getFileCategory, isBinary } from "@/lib/file-types"
import { WikiEditor } from "@/components/editor/wiki-editor"
import { WikiReader } from "@/components/editor/wiki-reader"
import { FilePreview } from "@/components/editor/file-preview"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { parseFrontmatter } from "@/lib/frontmatter"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { isChapterPage, isFinalChapter, parseChapterMeta, updateChapterStatus, ensureChapterFrontmatter } from "@/lib/novel/chapter-meta"
import { isChapterFlushBlockedByFinalSave, shouldWriteFlushedChapterContent } from "@/lib/novel/chapter-flush-guard"
import { CognitionPanel } from "@/components/novel/cognition-panel"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { getNextChatExpanded } from "./chat-layout"
import { DeAiPreviewDialog } from "@/components/novel/de-ai-preview-dialog"
import { TextTransformPreviewDialog } from "@/components/novel/text-transform-preview-dialog"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { buildDeAiRewriteMessages } from "@/lib/novel/de-ai-adapter"
import { startOutlineIngestTask } from "@/lib/novel/outline-generation"
import { streamChat } from "@/lib/llm-client"
import { makeChapterFileName, makeDefaultChapterTitle } from "@/lib/wiki-filename"
import { getPreviewContentContainerClass, shouldUseCompactChapterToolbar } from "@/lib/workspace-layout"
import { useOutlineGenerationStore, type OutlineGenerationTask } from "@/stores/outline-generation-store"
import {
  buildPolishSelectionMessages,
  rebuildChapterBody,
  replaceChapterBodySelection,
  replaceWholeChapterBody,
  splitChapterHeading,
  type ChapterBodySelection,
  type ChapterSelectionAction,
} from "@/lib/chapter-selection"

const SnapshotViewer = lazy(async () => {
  const mod = await import("@/components/novel/snapshot-viewer")
  return { default: mod.SnapshotViewer }
})

function inferEditorMode(path: string): "read" | "edit" {
  const normalized = path.replace(/\\/g, "/")
  if (normalized.includes("/wiki/chapters/") || normalized.includes("/wiki/outlines/")) {
    return "edit"
  }
  return "read"
}

function isChapterPath(path: string): boolean {
  return path.replace(/\\/g, "/").includes("/wiki/chapters/")
}

function isOutlinePath(path: string): boolean {
  return path.replace(/\\/g, "/").includes("/wiki/outlines/")
}

function getDirName(path: string): string {
  const normalized = normalizePath(path)
  const index = normalized.lastIndexOf("/")
  return index >= 0 ? normalized.slice(0, index) : ""
}

async function getUniqueSiblingPath(dir: string, fileName: string, currentPath: string): Promise<string> {
  const firstPath = `${dir}/${fileName}`
  if (firstPath === currentPath || !(await fileExists(firstPath))) return firstPath
  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let i = 2; i <= 99; i++) {
    const candidate = `${dir}/${stem}-${i}${extension}`
    if (candidate === currentPath || !(await fileExists(candidate))) return candidate
  }
  return `${dir}/${stem}-${Date.now()}${extension}`
}

async function getCanonicalChapterPath(currentPath: string, markdown: string, chapterNumber: number | null): Promise<string> {
  const { frontmatter, body } = parseFrontmatter(markdown)
  const title = typeof (frontmatter as Record<string, unknown> | null)?.title === "string"
    ? String((frontmatter as Record<string, unknown>).title).trim()
    : body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
  if (!title) return currentPath
  return getUniqueSiblingPath(getDirName(currentPath), makeChapterFileName(title, chapterNumber), currentPath)
}

function extractChapterNumberFromMarkdown(markdown: string): number | null {
  const { frontmatter } = parseFrontmatter(markdown)
  if (!frontmatter || typeof frontmatter !== "object") return null
  return parseChapterMeta(frontmatter as Record<string, unknown>)?.chapterNumber ?? null
}

function formatWritingBodyWithIndent(markdown: string): string {
  return formatChapterWriting(markdown)
  /*
  const lines = body.split("\n")
  let inFence = false
  const formatted = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith("```")) {
      inFence = !inFence
      return line
    }
    if (inFence) return line
    if (!trimmed) return line
    if (/^(#{1,6}\s|>\s|[-*+]\s|\d+\.\s|\|)/.test(trimmed)) return line
    if (/^\s*[-]{3,}\s*$/.test(trimmed)) return line
    if (/^\s*[　 ]{2}/.test(line)) return line
    return `　　${line}`
  })
  return rawBlock + formatted.join("\n")
  */
}

function normalizeChapterWriting(markdown: string): string {
  return formatWritingBodyWithIndent(syncChapterFrontmatterTitle(markdown))
}

function updateChapterHeading(markdown: string, nextTitle: string): string {
  const { rawBlock, body } = parseFrontmatter(markdown)
  const normalizedTitle = nextTitle.trim()
  const bodyWithoutHeading = body.replace(/^#\s+.+$(\r?\n)?/m, "").replace(/^\n+/, "")
  const nextBody = normalizedTitle
    ? `# ${normalizedTitle}${bodyWithoutHeading ? `\n\n${bodyWithoutHeading}` : "\n"}`
    : bodyWithoutHeading
  return rawBlock + nextBody
}

function syncChapterFrontmatterTitle(markdown: string): string {
  const { rawBlock, body, frontmatter } = parseFrontmatter(markdown)
  if (!rawBlock || !frontmatter) return markdown
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (!heading) return markdown
  const fmTitle = typeof (frontmatter as Record<string, unknown>).title === "string"
    ? String((frontmatter as Record<string, unknown>).title).trim()
    : ""
  if (!fmTitle || fmTitle === heading) return markdown
  const escaped = heading.replace(/"/g, '\\"')
  const nextRaw = rawBlock.replace(/^title:\s*.*$/m, `title: "${escaped}"`)
  return nextRaw + body
}

function getChapterTitleFromPath(path: string): string {
  const fileName = normalizePath(path).split("/").pop() ?? ""
  return fileName.replace(/\.md$/i, "").trim()
}

const CHAPTER_TITLE_MIN_WIDTH_PX = 48
const CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX = 2
const CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX = 16

export function PreviewPanel() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedTrashItem = useWikiStore((s) => s.selectedTrashItem)
  const setSelectedTrashItem = useWikiStore((s) => s.setSelectedTrashItem)
  const fileContent = useWikiStore((s) => s.fileContent)
  const novelMode = useWikiStore((s) => s.novelMode)
  const chatExpanded = useWikiStore((s) => s.chatExpanded)
  const setChatExpanded = useWikiStore((s) => s.setChatExpanded)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const pendingEditorHighlight = useWikiStore((s) => s.pendingEditorHighlight)
  const setPendingEditorHighlight = useWikiStore((s) => s.setPendingEditorHighlight)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const chapterFileReloadTick = useWikiStore((s) => s.chapterFileReloadTick)
  const finalChapterSave = useWikiStore((s) => s.finalChapterSave)
  const setFinalChapterSave = useWikiStore((s) => s.setFinalChapterSave)
  const outlineTasks = useOutlineGenerationStore((s) => s.tasks)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [isSavingFinal, setIsSavingFinal] = useState(false)
  // "保存为正式章节"发起时的源路径（迁移前）。路径迁移会改写 finalChapterSave.filePath
  // （新路径），切换章节触发的 flush 若只比对 filePath，旧路径必然失配（历史竞态：
  // 曾因此把刚被迁移删除的旧路径以空壳复活）。用这个 ref 让旧路径全程受卫兵保护。
  const finalSaveSourcePathRef = useRef<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<string>("")
  const [showSnapshot, setShowSnapshot] = useState(false)
  const [showOutlineSnapshot, setShowOutlineSnapshot] = useState(false)
  const [outlineSnapshotNumber, setOutlineSnapshotNumber] = useState<number | null>(null)
  const [outlineIngested, setOutlineIngested] = useState(false)
  const [showCognition, setShowCognition] = useState(false)
  const [deAiProcessing, setDeAiProcessing] = useState(false)
  const [deAiPreviewOpen, setDeAiPreviewOpen] = useState(false)
  const [deAiSourceContent, setDeAiSourceContent] = useState("")
  const [deAiCandidateContent, setDeAiCandidateContent] = useState("")
  const [selectionTransformOpen, setSelectionTransformOpen] = useState(false)
  const [selectionTransformAction, setSelectionTransformAction] = useState<ChapterSelectionAction | null>(null)
  const [selectionTransformSelection, setSelectionTransformSelection] = useState<ChapterBodySelection | null>(null)
  const [selectionTransformSourceContent, setSelectionTransformSourceContent] = useState("")
  const [selectionTransformCandidateContent, setSelectionTransformCandidateContent] = useState("")
  const [polishInstructionOpen, setPolishInstructionOpen] = useState(false)
  const [polishInstruction, setPolishInstruction] = useState("")
  const [pendingSelection, setPendingSelection] = useState<ChapterBodySelection | null>(null)
  const [chapterTitleDraft, setChapterTitleDraft] = useState("")
  const [chapterTitleEditing, setChapterTitleEditing] = useState(false)
  const [chapterTitleWidthPx, setChapterTitleWidthPx] = useState(CHAPTER_TITLE_MIN_WIDTH_PX)
  const [chapterToolbarCompact, setChapterToolbarCompact] = useState(true)
  const [chapterToolbarMoreOpen, setChapterToolbarMoreOpen] = useState(false)
  const [loadedFilePath, setLoadedFilePath] = useState<string | null>(null)
  // 手动保存：章节编辑使用 local textarea state，只有点击"保存" / Ctrl+S 才落盘
  const [chapterDirty, setChapterDirty] = useState(false)
  const chapterFlushRef = useRef<(() => void) | null>(null)
  // Snapshot of what was most recently loaded from disk. Milkdown re-emits
  // `markdownUpdated` on initial parse (before the user types anything),
  // which used to trigger an auto-save that could write back a placeholder
  // marker if read_file had returned one for a missing/locked file. We
  // skip save when the incoming markdown equals the last-loaded content.
  const lastLoadedRef = useRef<string>("")
  const fileContentRef = useRef(fileContent)
  const selectedFileRef = useRef<string | null>(selectedFile)
  const chapterToolbarRef = useRef<HTMLDivElement | null>(null)
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    fileContentRef.current = fileContent
  }, [fileContent])

  const syncChapterToCanonicalPath = useCallback(async (path: string, markdown: string) => {
    const normalized = normalizeChapterWriting(markdown)
    const chapterNumber = extractChapterNumberFromMarkdown(normalized)
    const targetPath = await getCanonicalChapterPath(path, normalized, chapterNumber)

    await writeFile(targetPath, normalized)
    if (targetPath !== path) {
      try {
        await deleteFile(path)
      } catch {
        // 旧路径可能已被并发保存流程删除（ENOENT），忽略
      }
      if (project) {
        try {
          const tree = await listDirectory(normalizePath(project.path))
          setFileTree(tree)
        } catch {
          // non-critical tree refresh
        }
      }
      if (useWikiStore.getState().selectedFile === path) {
        selectedFileRef.current = targetPath
        useWikiStore.getState().setSelectedFile(targetPath)
      }
    }

    if (useWikiStore.getState().selectedFile === targetPath) {
      setFileContent(normalized)
      fileContentRef.current = normalized
      lastLoadedRef.current = normalized
    }

    bumpDataVersion()
    return { targetPath, markdown: normalized }
  }, [project, setFileContent, setFileTree, bumpDataVersion])

  const flushChapterBeforeLeave = useCallback(async (path: string | null, _markdown: string) => {
    if (!path || !isChapterPath(path)) return
    // 保存为正式章节进行中：源路径（迁移前）与当前路径（迁移后）都归保存流程管理。
    // 只比对 finalChapterSave.filePath 不够——路径迁移后它已指向新路径，旧路径失配，
    // 曾因此让切章 flush 与迁移并发，把已删除的旧路径以空壳复活（同名空章节 bug）。
    if (isChapterFlushBlockedByFinalSave({
      path,
      finalSaveActive: Boolean(finalChapterSave?.saving),
      finalSaveFilePath: finalChapterSave?.filePath ?? null,
      finalSaveSourcePath: finalSaveSourcePathRef.current,
    })) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    // 手动保存模式下，先把 textarea 内未保存内容 flush 进 store / 文件
    if (chapterFlushRef.current) {
      chapterFlushRef.current()
    }
    const flushedMarkdown = fileContentRef.current
    // 与磁盘快照一致 / 空内容 / 加载错误占位：一律不写盘。
    // 切文件的竞态窗口里 fileContentRef 可能被清空，写出会复活已删除的旧文件
    // 或把空正文写进目标章节（历史 bug："保存为正式章节"后多出同名空章节）。
    if (!shouldWriteFlushedChapterContent({
      flushedMarkdown,
      lastLoadedContent: lastLoadedRef.current,
    })) return
    try {
      await syncChapterToCanonicalPath(path, flushedMarkdown)
      setChapterDirty(false)
    } catch (err) {
      console.error("切换章节前同步文件失败:", err)
    }
  }, [syncChapterToCanonicalPath, finalChapterSave])

  useEffect(() => {
    let cancelled = false
    const previousFile = selectedFileRef.current
    const previousContent = fileContentRef.current
    if (previousFile && previousFile !== selectedFile && isChapterPath(previousFile)) {
      void flushChapterBeforeLeave(previousFile, previousContent)
    }
    selectedFileRef.current = selectedFile
    setSelectionTransformOpen(false)
    setDeAiPreviewOpen(false)
    setLoadedFilePath(null)

    if (!selectedFile) {
      setFileContent("")
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
      return () => {
        cancelled = true
      }
    }

    const category = getFileCategory(selectedFile)

    if (isBinary(category)) {
      setFileContent("")
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
      setLoadedFilePath(selectedFile)
      return () => {
        cancelled = true
      }
    }

    setFileContent("")
    fileContentRef.current = ""
    lastLoadedRef.current = ""
    setSaveStatus("")

    readFile(selectedFile)
      .then((content) => {
        if (cancelled || useWikiStore.getState().selectedFile !== selectedFile) return
        lastLoadedRef.current = content
        setFileContent(content)
        setSaveStatus("")
        setLoadedFilePath(selectedFile)
      })
      .catch((err) => {
        if (cancelled || useWikiStore.getState().selectedFile !== selectedFile) return
        lastLoadedRef.current = ""
        setFileContent(`Error loading file: ${err}`)
        setSaveStatus("")
        setLoadedFilePath(selectedFile)
      })
    return () => {
      cancelled = true
    }
  }, [selectedFile, setFileContent, flushChapterBeforeLeave])
  // 外部流程（深度改写确认写回）更新章节文件后，从磁盘重载当前选中章节。
  // 写回目标若正是当前选中文件，setSelectedFile(同路径) 不会触发上面的加载 effect，
  // 编辑器会滞留旧内容——用户看到旧文，旧内存还可能经 flush/re-emit 覆盖新文件。
  useEffect(() => {
    if (chapterFileReloadTick === 0) return
    const path = useWikiStore.getState().selectedFile
    if (!path || !isChapterPath(path)) return
    let cancelled = false
    readFile(path)
      .then((content) => {
        if (cancelled) return
        if (useWikiStore.getState().selectedFile !== path) return
        lastLoadedRef.current = content
        fileContentRef.current = content
        setFileContent(content)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [chapterFileReloadTick, setFileContent])

  useEffect(() => {
    return () => {
      const currentFile = selectedFileRef.current
      if (currentFile && isChapterPath(currentFile)) {
        void flushChapterBeforeLeave(currentFile, fileContentRef.current)
      }
    }
  }, [flushChapterBeforeLeave])

  const handleSave = useCallback(
    (markdown: string) => {
      if (!selectedFile) return
      const persistedMarkdown = isChapterPath(selectedFile)
        ? normalizeChapterWriting(markdown)
        : markdown
      setFileContent(markdown)
      fileContentRef.current = markdown
      // Ignore no-op saves from the editor's initial re-emit. Only write
      // when the user has actually changed the content relative to the
      // last disk read.
      if (persistedMarkdown === lastLoadedRef.current) return
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = setTimeout(() => {
        writeFile(selectedFile, persistedMarkdown)
          .then(() => {
            // Our own write becomes the new "last loaded" — subsequent
            // re-emits from Milkdown that match this content must not
            // trigger another save.
            lastLoadedRef.current = persistedMarkdown
            bumpDataVersion()
          })
          .catch((err) => console.error("保存失败:", err))
      }, 1000)
    },
    [selectedFile, setFileContent, bumpDataVersion]
  )

  // 手动保存路径：章节编辑模式下由"保存"按钮 / Ctrl+S 触发，
  // 子组件 WritingTextarea 暴露 flushNow()，发回 markdown 后走原 handleSave 入盘。
  const handleChapterFlushed = useCallback((markdown: string) => {
    handleSave(markdown)
    setChapterDirty(false)
  }, [handleSave])

  const flushChapterToDisk = useCallback(() => {
    chapterFlushRef.current?.()
  }, [])

  // Ctrl+S / Cmd+S 快捷键：仅在章节路径下触发手动保存
  useEffect(() => {
    if (!selectedFile || !isChapterPath(selectedFile)) return
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "s" || e.key === "S")) {
        e.preventDefault()
        e.stopPropagation()
        chapterFlushRef.current?.()
      }
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [selectedFile])

  const chapterFrontmatter = useMemo(() => {
    if (!selectedFile || getFileCategory(selectedFile) !== "markdown") return null
    const parsed = parseFrontmatter(fileContent)
    const fm = parsed.frontmatter as Record<string, unknown> | null
    if (!fm || !isChapterPage(fm)) {
      if (selectedFile && isChapterPath(selectedFile)) {
        console.log("[chapterFrontmatter:diagnose]", {
          reason: !fm ? "no_frontmatter" : "not_chapter_page",
          selectedFile,
          fileContentLen: fileContent.length,
          fileContentHead: fileContent.slice(0, 120),
          fmType: fm?.type,
          fmChapterNumber: fm?.chapter_number,
        })
      }
      return null
    }
    console.log("[chapterFrontmatter:diagnose]", {
      reason: "ok",
      selectedFile,
      fmType: fm.type,
      fmChapterNumber: fm.chapter_number,
      fmChapterStatus: fm.chapter_status,
    })
    return fm
  }, [fileContent, selectedFile])

  const chapterHeader = useMemo(() => {
    if (!selectedFile || !isChapterPath(selectedFile) || getFileCategory(selectedFile) !== "markdown") return null
    return buildChapterEditorHeader(fileContent)
  }, [fileContent, selectedFile])

  // 章节内容必须已从磁盘加载完成（loadedFilePath 与当前选中文件一致）才允许保存。
  // 切换文件时 store 会先清空 fileContent 再异步读盘（空窗期），此时保存会把
  // 空内容写进章节文件（历史 bug：连点「保存为正式章节」后正文被清空）。
  const chapterContentLoaded = Boolean(selectedFile && loadedFilePath === selectedFile)
  const canSaveAsFinal = Boolean(novelMode && project && selectedFile && chapterContentLoaded && (chapterFrontmatter || (isChapterPath(selectedFile) && chapterHeader)))
  const alreadyFinal = chapterFrontmatter ? isFinalChapter(chapterFrontmatter) : false
  console.log("[alreadyFinal:diagnose]", { alreadyFinal, hasFm: Boolean(chapterFrontmatter), status: chapterFrontmatter?.chapter_status, selectedFile })
  const canFormatWriting = Boolean(selectedFile && getFileCategory(selectedFile) === "markdown" && isChapterPath(selectedFile))
  const canIngestOutline = Boolean(novelMode && project && selectedFile && getFileCategory(selectedFile) === "markdown" && isOutlinePath(selectedFile))
  const currentOutlineTask = useMemo(() => {
    if (!project || !selectedFile || !canIngestOutline) return null
    const normalizedSelectedFile = normalizePath(selectedFile)
    return outlineTasks
      .filter((task: OutlineGenerationTask) => (
        task.projectPath === project.path &&
        normalizePath(task.outlinePath ?? "") === normalizedSelectedFile &&
        (task.status === "ingesting" || task.status === "done" || task.status === "error")
      ))
      .sort((a: OutlineGenerationTask, b: OutlineGenerationTask) => b.updatedAt - a.updatedAt)[0] ?? null
  }, [canIngestOutline, outlineTasks, project, selectedFile])

  // 检测大纲是否已经提取过初始记忆（持久化状态）
  useEffect(() => {
    if (!canIngestOutline || !project || !selectedFile) {
      setOutlineIngested(false)
      setOutlineSnapshotNumber(null)
      return
    }
    const normalizedOutlinePath = normalizePath(selectedFile)
    const fileName = normalizedOutlinePath.split("/").pop() ?? "outline"
    const outlineName = fileName.replace(/\.\w+$/, "")
    let hash = 0
    for (let i = 0; i < outlineName.length; i++) {
      hash = ((hash << 5) - hash + outlineName.charCodeAt(i)) | 0
    }
    const outlineNum = -(Math.abs(hash % 999) + 1)
    setOutlineSnapshotNumber(outlineNum)
    const prefix = `outline-${String(Math.abs(outlineNum)).padStart(3, "0")}`
    const jsonPath = `${normalizePath(project.path)}/.novel/snapshots/${prefix}.snapshot.json`
    fileExists(jsonPath).then((exists) => setOutlineIngested(exists)).catch(() => setOutlineIngested(false))
  }, [canIngestOutline, project, selectedFile])
  useEffect(() => {
    if (!canIngestOutline) return
    if (!currentOutlineTask?.message) return
    setSaveStatus(currentOutlineTask.message)
  }, [canIngestOutline, currentOutlineTask])
  const chapterNumber = useMemo(() => {
    if (!chapterFrontmatter) return null
    const meta = parseChapterMeta(chapterFrontmatter)
    return meta?.chapterNumber ?? null
  }, [chapterFrontmatter])
  const canViewSnapshot = Boolean(novelMode && project && chapterNumber !== null)
  const currentFinalChapterSave = finalChapterSave != null && finalChapterSave.projectPath === project?.path && finalChapterSave.filePath === selectedFile ? finalChapterSave : null
  const isFinalChapterSaving = currentFinalChapterSave?.saving ?? isSavingFinal
  const isOutlineIngesting = currentOutlineTask?.status === "ingesting"

  // 章节保存阶段对应的 i18n key（避免二次翻译：不再把已翻译的字符串再喂回 t()）
  const phaseLabelKeyMap: Record<FinalChapterSavePhase, string | null> = {
    saving: "novel.chapter.savingAsFinal",
    reviewing: "novel.chapter.reviewInProgress",
    saved: "novel.chapter.savedAsFinal",
    reingesting: "novel.chapter.savingAsFinal",
    ingested: "novel.chapter.ingestSuccess",
    blocked_by_review: "novel.chapter.reviewBlockedWithErrors",
    ingest_failed: "novel.chapter.ingestFailedRetry",
    ingest_no_llm: "novel.chapter.ingestNoLlmKey",
    ingest_no_chapter_number: null, // 硬编码中文
    ingest_not_final: null,
    ingest_extract_failed: null,
    review_warnings: "novel.chapter.reviewWarningsButProceeding",
    review_failed_proceed: "novel.chapter.reviewFailedProceeding",
  }

  const visibleSaveStatus = (() => {
    if (!currentFinalChapterSave?.phase) return saveStatus
    const phase = currentFinalChapterSave.phase
    const params = currentFinalChapterSave.params
    if (phase === "ingest_failed" && params?.message) {
      return t("novel.chapter.ingestError", { message: params.message })
    }
    if (phase === "review_failed_proceed" && params?.message) {
      return `${t("novel.chapter.reviewFailedProceeding")}（原因：${params.message}）`
    }
    const key = phaseLabelKeyMap[phase]
    if (key === null) {
      // 硬编码中文兜底（无对应 i18n key）
      if (phase === "ingest_no_chapter_number") return "章节已保存为正式章节，但快照生成失败：章节编号无效。请在章节2栏中重命名章节以修正编号。"
      if (phase === "ingest_not_final") return "章节已保存为正式章节，但快照生成失败：章节状态异常，请检查章节是否正确标记为终稿。"
      if (phase === "ingest_extract_failed") return "章节已保存为正式章节，但快照生成失败：LLM 生成超时或返回格式错误，请重试。"
      return saveStatus
    }
    if (params) {
      const result = t(key, params as never)
      return typeof result === "string" ? result : saveStatus
    }
    return t(key)
  })()
  const chapterDisplayTitle = chapterHeader
    ? chapterHeader.heading || (selectedFile ? getChapterTitleFromPath(selectedFile) : "")
    : ""
  const chapterTitleMeasureText = (() => {
    const text = chapterTitleEditing ? chapterTitleDraft : chapterDisplayTitle
    return text || chapterDisplayTitle || chapterTitleDraft || "\u00A0"
  })()
  const chapterStatusMeta = chapterHeader ? (
    chapterHeader.status === "final" ? (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium leading-5 text-emerald-700 dark:text-emerald-300">
        <Check className="h-3 w-3" />
        <span>{chapterHeader.statusLabel}</span>
      </span>
    ) : chapterHeader.status === "draft" ? (
      <span className="inline-flex shrink-0 items-center rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-xs font-medium leading-5 text-muted-foreground">
        {chapterHeader.statusLabel}
      </span>
    ) : (
      <span className="shrink-0 text-sm leading-5 text-muted-foreground">
        {chapterHeader.statusLabel}
      </span>
    )
  ) : null
  const chapterWordCountMeta = chapterHeader ? (
    <span className="shrink-0 text-sm leading-5 text-muted-foreground">
      {chapterHeader.wordCountLabel}
    </span>
  ) : null
  const chapterMeta = chapterHeader ? (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
      {chapterStatusMeta}
      {chapterWordCountMeta}
    </div>
  ) : null

  useEffect(() => {
    if (!chapterHeader) {
      setChapterTitleDraft("")
      setChapterTitleEditing(false)
      setChapterTitleWidthPx(CHAPTER_TITLE_MIN_WIDTH_PX)
      return
    }
    if (!chapterTitleEditing) {
      setChapterTitleDraft(chapterDisplayTitle)
    }
  }, [chapterDisplayTitle, chapterHeader, chapterTitleEditing])

  useLayoutEffect(() => {
    if (!chapterHeader) return
    const measure = titleMeasureRef.current
    if (!measure) return
    const measuredWidth = Math.ceil(measure.getBoundingClientRect().width)
    const extraWidth = chapterTitleEditing ? CHAPTER_TITLE_EDITING_EXTRA_WIDTH_PX : CHAPTER_TITLE_RESTING_EXTRA_WIDTH_PX
    const nextWidth = Math.max(measuredWidth + extraWidth, CHAPTER_TITLE_MIN_WIDTH_PX)
    setChapterTitleWidthPx((currentWidth) => currentWidth === nextWidth ? currentWidth : nextWidth)
  }, [chapterHeader, chapterTitleEditing, chapterTitleMeasureText])

  useLayoutEffect(() => {
    const element = chapterToolbarRef.current
    if (!element) return

    const update = () => {
      setChapterToolbarCompact(shouldUseCompactChapterToolbar(element.getBoundingClientRect().width))
    }

    update()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update)
      return () => window.removeEventListener("resize", update)
    }

    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [chapterHeader, loadedFilePath, selectedFile])

  useEffect(() => {
    if (!chapterToolbarCompact) {
      setChapterToolbarMoreOpen(false)
    }
  }, [chapterToolbarCompact])

  const normalizeChapterTitleInput = useCallback((title: string) => {
    const trimmed = title.trim()
    if (chapterNumber !== null) {
      return makeDefaultChapterTitle(chapterNumber, trimmed)
    }
    return trimmed
  }, [chapterNumber])

  const commitChapterTitleDraft = useCallback(async () => {
    if (!selectedFile || !isChapterPath(selectedFile) || !chapterHeader) return
    const normalizedTitle = normalizeChapterTitleInput(chapterTitleDraft)
    const fallbackTitle = chapterDisplayTitle || (chapterNumber !== null ? makeDefaultChapterTitle(chapterNumber) : "")
    const nextTitle = normalizedTitle || fallbackTitle
    setChapterTitleDraft(nextTitle)
    setChapterTitleEditing(false)
    if (nextTitle === chapterDisplayTitle) return
    try {
      await syncChapterToCanonicalPath(selectedFile, updateChapterHeading(fileContent, nextTitle))
    } catch (error) {
      console.error("章节标题同步失败:", error)
    }
  }, [
    chapterHeader,
    chapterNumber,
    chapterDisplayTitle,
    chapterTitleDraft,
    fileContent,
    normalizeChapterTitleInput,
    selectedFile,
    syncChapterToCanonicalPath,
  ])

  const cancelChapterTitleEditing = useCallback(() => {
    setChapterTitleDraft(chapterDisplayTitle)
    setChapterTitleEditing(false)
  }, [chapterDisplayTitle])

  const handleSaveAsFinal = useCallback(async () => {
    if (!project || !selectedFile || !isChapterPath(selectedFile)) return
    if (!chapterFrontmatter && !chapterHeader) return
    // 防重入：保存/提取流程进行中忽略重复点击（JSX disabled 在状态提交间隙有漏洞）
    if (isSavingFinal || currentFinalChapterSave?.saving) return
    // 内容未就绪（切换文件空窗期）绝不落盘，否则会把空内容写进章节文件
    if (loadedFilePath !== selectedFile) {
      setSaveStatus("章节内容尚未加载完成，请稍候再保存。")
      return
    }
    // 手动保存模式：章节正文存在本地 textarea，只有点"保存"/Ctrl+S 才落盘。
    // 用户改完直接点"保存为正式章节"而没先点"保存"时，store 的 fileContent 仍是旧值。
    // 先 flush 本地编辑（拿到最新正文），并取消挂起的防抖落盘，避免 1s 后旧内容覆盖刚存的正式章。
    if (isChapterPath(selectedFile)) {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      chapterFlushRef.current?.()
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
    }
    let workingFileContent = fileContentRef.current
    // 空内容 / 加载错误占位：从磁盘兜底读取真实内容；仍为空则拒绝保存，
    // 绝不把空正文写进章节文件（历史 bug：连点后正文被清空）。
    if (!workingFileContent.trim() || /^Error loading file:/.test(workingFileContent)) {
      try {
        const diskContent = await readFile(selectedFile)
        if (diskContent.trim()) {
          workingFileContent = diskContent
          fileContentRef.current = diskContent
          lastLoadedRef.current = diskContent
        }
      } catch { /* 磁盘也读不到时按空处理，走下方拒绝分支 */ }
    }
    if (!workingFileContent.trim()) {
      setSaveStatus("章节内容为空，已取消「保存为正式章节」以保护原文件。")
      return
    }
    const effectiveChapterNumber =
      (chapterFrontmatter?.chapterNumber as number | undefined)
      ?? chapterNumber
      ?? extractChapterNumberFromMarkdown(workingFileContent)
      ?? null

    let savePath = selectedFile
    const projectPath = project.path
    const updatePhase = (saving: boolean, phase: FinalChapterSavePhase | null, params?: Record<string, string | number>) => {
      setFinalChapterSave({ projectPath, filePath: savePath, saving, phase: phase ?? null, params })
    }

    finalSaveSourcePathRef.current = selectedFile
    setIsSavingFinal(true)
    updatePhase(true, "saving")

    const novelConfig = useWikiStore.getState().novelConfig

    if (novelConfig.reviewBeforeSave) {
      updatePhase(true, "reviewing")
      try {
        const chapterNumber = effectiveChapterNumber ?? undefined
        const { reviewChapter } = await import("@/lib/novel/review-adapter")
        const reviewResults = await reviewChapter(project.path, workingFileContent, chapterNumber, {}, AbortSignal.timeout(300000))
        // defensive：reviewChapter 应当总返回数组，但保险起见兜底空数组
        const results = Array.isArray(reviewResults) ? reviewResults : []
        if (results.length > 0) {
          const reviewStore = useReviewStore.getState()
          reviewStore.addNovelReviewEntry({
            id: `chapter-${chapterNumber ?? 0}-${Date.now()}`,
            chapterNumber: chapterNumber ?? 0,
            results,
            createdAt: new Date().toISOString(),
            resolved: false,
          })
        }
        const errors = results.filter(r => r && r.severity === "error")
        const warnings = results.filter(r => r && r.severity === "warning")

        if (errors.length > 0) {
          // 把 error 条目的 message + suggestion 拼成 details，供 i18n interpolation 填充 {{details}}
          const details = errors
            .map((e, i) => `${i + 1}. ${e.message}${e.suggestion ? `\n   建议：${e.suggestion}` : ""}`)
            .join("\n")
          updatePhase(false, "blocked_by_review", { count: errors.length, warnings: warnings.length, details })
          setIsSavingFinal(false)
          return
        }

        if (warnings.length > 0) {
          updatePhase(true, "review_warnings", { count: warnings.length })
        }
      } catch (reviewErr) {
        const reviewErrMsg = reviewErr instanceof Error ? reviewErr.message : String(reviewErr)
        console.error("[preview-panel] chapter review failed, proceeding to save:", reviewErr)
        updatePhase(true, "review_failed_proceed", { message: reviewErrMsg.slice(0, 200) })
      }
    }

    try {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }

      // 写盘前把当前内容备份到 .qmai/chapter-backups/（与 AI 保存章节同一机制），
      // 防止误覆盖后无法恢复。备份失败不阻塞保存。
      try {
        const { backupChapterFile } = await import("@/lib/novel/chapter-backup")
        await backupChapterFile({
          projectPath: project.path,
          chapterPath: selectedFile,
          chapterNumber: effectiveChapterNumber,
          content: workingFileContent,
        })
      } catch (backupErr) {
        console.warn("[preview-panel] 保存前备份失败（继续保存）:", backupErr)
      }

      // 草稿章节可能不含 type:chapter / chapter_number，先补齐再改状态，
      // 否则下游 ingestChapter 会因 isChapterPage=false 摄取失败。
      const frontmatterReady = ensureChapterFrontmatter(workingFileContent, {
        fallbackChapterNumber: effectiveChapterNumber,
        filePath: selectedFile,
      })
      const updatedMarkdown = updateChapterStatus(frontmatterReady, "final")
      const syncResult = await syncChapterToCanonicalPath(selectedFile, updatedMarkdown)
      const targetPath = syncResult.targetPath
      savePath = targetPath
      lastLoadedRef.current = syncResult.markdown
      setFileContent(syncResult.markdown)

      if (novelConfig.autoIngestOnSave) {
        const llmConfig = useWikiStore.getState().llmConfig
        if (!hasUsableLlm(llmConfig)) {
          updatePhase(false, "ingest_no_llm")
        } else {
          const verifyContent = await readFile(targetPath)
          const verifyParsed = parseFrontmatter(verifyContent)
          const verifyFm = verifyParsed.frontmatter as Record<string, unknown> | null
          if (!verifyFm || !isFinalChapter(verifyFm)) {
            await writeFile(targetPath, syncResult.markdown)
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          const { ingestChapter } = await import("@/lib/novel/chapter-ingest")
          const result = await ingestChapter(project.path, targetPath, { onStatus: setSaveStatus })
          if (result.snapshot) {
            updatePhase(false, "ingested", { chapter: result.snapshot.chapterNumber })
            console.log("[handleSaveAsFinal:diagnose] ingested", {
              syncMarkdownLen: syncResult.markdown.length,
              syncMarkdownHasFinalStatus: /chapter_status:\s*["']?final/.test(syncResult.markdown),
              syncTargetPath: syncResult.targetPath,
              selectedFileAfter: useWikiStore.getState().selectedFile,
              fileContentMatchesSync: useWikiStore.getState().fileContent === syncResult.markdown,
            })
          } else if (result.failReason === "invalid_chapter_number") {
            updatePhase(false, "ingest_no_chapter_number")
          } else if (result.failReason === "not_final") {
            updatePhase(false, "ingest_not_final")
          } else if (result.failReason === "extract_failed") {
            updatePhase(false, "ingest_extract_failed")
          } else if (result.failReason === "no_llm") {
            updatePhase(false, "ingest_no_llm")
          } else if (result.failReason === "not_chapter") {
            updatePhase(false, "ingest_failed", { message: "章节 frontmatter 缺失或不是有效章节页（isChapterPage=false）。请检查章节是否含 type: chapter 或 chapter_number 字段。" })
          } else {
            updatePhase(false, "ingest_failed", { message: `ingestChapter 返回 snapshot 为空${result.failReason ? `（failReason=${result.failReason}）` : "（无 failReason）"}。可能 novelMode 未启用或 LLM 配置有误。` })
          }
        }
      } else {
        updatePhase(false, "saved")
      }
      console.log("[handleSaveAsFinal:diagnose] finish", {
        phase: useWikiStore.getState().finalChapterSave?.phase,
        syncMarkdownLen: syncResult.markdown.length,
        syncMarkdownHasFinalStatus: /chapter_status:\s*["']?final/.test(syncResult.markdown),
        syncTargetPath: syncResult.targetPath,
        selectedFileAfter: useWikiStore.getState().selectedFile,
        fileContentMatchesSync: useWikiStore.getState().fileContent === syncResult.markdown,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      updatePhase(false, "ingest_failed", { message: `快照提取异常: ${message.slice(0, 300)}` })
      console.error("[preview-panel] ingest failed:", error)
    } finally {
      finalSaveSourcePathRef.current = null
      setIsSavingFinal(false)
    }
  }, [chapterFrontmatter, chapterHeader, chapterNumber, fileContent, project, selectedFile, setFileContent, setFinalChapterSave, t, syncChapterToCanonicalPath, isSavingFinal, currentFinalChapterSave, loadedFilePath])

  const handleReingest = useCallback(async () => {
    if (!project || !selectedFile || !chapterFrontmatter) return
    // 防重入 + 内容未就绪卫兵（与 handleSaveAsFinal 同一套保护）
    if (isSavingFinal || currentFinalChapterSave?.saving) return
    if (loadedFilePath !== selectedFile) {
      setSaveStatus("章节内容尚未加载完成，请稍候再试。")
      return
    }
    if (!isFinalChapter(chapterFrontmatter)) {
      setSaveStatus(t("novel.chapter.reingestNotFinal"))
      return
    }
    const projectPath = project.path
    const filePath = selectedFile
    const updatePhase = (saving: boolean, phase: FinalChapterSavePhase | null, params?: Record<string, string | number>) => {
      setFinalChapterSave({ projectPath, filePath, saving, phase: phase ?? null, params })
    }

    setIsSavingFinal(true)
    updatePhase(true, "reingesting")
    setSaveStatus("")
    try {
      const { ingestChapter } = await import("@/lib/novel/chapter-ingest")
      const result = await ingestChapter(projectPath, filePath, { onStatus: setSaveStatus })
      if (result.snapshot) {
        updatePhase(false, "ingested", { chapter: result.snapshot.chapterNumber })
      } else if (result.failReason === "invalid_chapter_number") {
        updatePhase(false, "ingest_no_chapter_number")
      } else if (result.failReason === "not_final") {
        updatePhase(false, "ingest_not_final")
      } else if (result.failReason === "extract_failed") {
        updatePhase(false, "ingest_extract_failed")
      } else if (result.failReason === "no_llm") {
        updatePhase(false, "ingest_no_llm")
      } else if (result.failReason === "not_chapter") {
        updatePhase(false, "ingest_failed", { message: "章节 frontmatter 缺失或不是有效章节页。请检查章节是否有 type: chapter 或 chapter_number 字段。" })
      } else {
        updatePhase(false, "ingest_failed", { message: `ingestChapter 返回 snapshot 为空${result.failReason ? `（failReason=${result.failReason}）` : "（无 failReason）"}。可能 novelMode 未启用或 LLM 配置有误。` })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      updatePhase(false, "ingest_failed", { message: message.slice(0, 300) })
    } finally {
      setIsSavingFinal(false)
    }
  }, [chapterFrontmatter, project, selectedFile, setFinalChapterSave, t, isSavingFinal, currentFinalChapterSave, loadedFilePath])

  const handleFormatWriting = useCallback(async () => {
    if (!selectedFile || !canFormatWriting) return
    const formatted = normalizeChapterWriting(fileContent)
    setFileContent(formatted)
    lastLoadedRef.current = formatted
    try {
      await writeFile(selectedFile, formatted)
      bumpDataVersion()
    } catch (err) {
      console.error("格式化写作内容失败:", err)
    }
  }, [canFormatWriting, fileContent, selectedFile, setFileContent, bumpDataVersion])

  const handleIngestOutline = useCallback(() => {
    if (!project || !selectedFile || !canIngestOutline || isOutlineIngesting) return
    setSaveStatus("")
    startOutlineIngestTask(project.path, selectedFile)
  }, [canIngestOutline, isOutlineIngesting, project, selectedFile])

  const handleDeAiProcess = useCallback(async () => {
    if (!fileContent.trim()) return
    setDeAiProcessing(true)
    const llmConfig = useWikiStore.getState().llmConfig
    if (!hasUsableLlm(llmConfig)) {
      setDeAiProcessing(false)
      return
    }
    const { loadCustomDeAiSkill } = await import("@/lib/novel/de-ai-adapter")
    const customDeAiSkill = await loadCustomDeAiSkill(project?.path)
    const source = fileContent
    let result = ""
    try {
      await streamChat(
        llmConfig,
        buildDeAiRewriteMessages(source, customDeAiSkill || undefined),
        {
          onToken: (token) => {
            result += token
          },
          onDone: () => {
            setDeAiSourceContent(source)
            setDeAiCandidateContent(result)
            setDeAiPreviewOpen(true)
            setDeAiProcessing(false)
          },
          onError: (error) => {
            console.error("去AI味处理失败:", error)
            setDeAiProcessing(false)
          },
        },
      )
    } catch (err) {
      console.error("去AI味处理失败:", err)
      setDeAiProcessing(false)
    }
  }, [fileContent])

  const handleDeAiApply = useCallback(() => {
    setDeAiPreviewOpen(false)
    handleSave(replaceWholeChapterBody(fileContent, deAiCandidateContent))
  }, [deAiCandidateContent, fileContent, handleSave])

  const handleDeAiSaveDraft = useCallback(async () => {
    if (!selectedFile || !project) return
    const normalizedPath = selectedFile.replace(/\\/g, "/")
    const dir = normalizedPath.substring(0, normalizedPath.lastIndexOf("/") + 1)
    const fileName = normalizedPath.split("/").pop() || "file"
    const baseName = fileName.replace(/\.md$/, "")
    const draftPath = normalizePath(`${dir}${baseName}-去AI味稿.md`)
    try {
      await writeFile(draftPath, deAiCandidateContent)
      const tree = await listDirectory(normalizePath(project.path))
      setFileTree(tree)
      bumpDataVersion()
      setDeAiPreviewOpen(false)
    } catch (err) {
      console.error("另存去AI味草稿失败:", err)
    }
  }, [selectedFile, project, deAiCandidateContent, setFileTree, bumpDataVersion])

  const handleDeAiClose = useCallback(() => {
    setDeAiPreviewOpen(false)
  }, [])

  const runSelectionAction = useCallback(async (action: ChapterSelectionAction, selection: ChapterBodySelection, instruction = "") => {
    const llmConfig = useWikiStore.getState().llmConfig
    const actionFile = selectedFileRef.current
    const actionLabel = action === "polish" ? "AI润色" : "去AI味"
    // 状态栏带模型名（2026-11-10 用户反馈：不知道润色调的是哪个模型）
    setSaveStatus(`${actionLabel}处理中…（模型：${llmConfig.model || "未命名"}）`)

    const { loadCustomDeAiSkill } = await import("@/lib/novel/de-ai-adapter")
    const customDeAiSkill = await loadCustomDeAiSkill(project?.path)

    // 选区级轻量任务（一两段文字）：加 120 秒超时 + 关闭思考。llm-client 的兜底
    // 超时是 30 分钟，通道挂起时两句话的润色也会干等十几分钟（2026-11-10 实测）；
    // 思考模型对短文本改写同样可能长时间推理（DeepSeek-V4.1 实测），明确关闭。
    const SELECTION_ACTION_TIMEOUT_MS = 120_000
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), SELECTION_ACTION_TIMEOUT_MS)
    const timeoutMessage = `${actionLabel}超时：${Math.round(SELECTION_ACTION_TIMEOUT_MS / 1000)} 秒未返回结果，已自动取消。请重试，或在设置中更换更快的模型。`

    let result = ""
    try {
      await streamChat(
        llmConfig,
        action === "polish"
          ? buildPolishSelectionMessages(selection.text, instruction, customDeAiSkill || undefined)
          : buildDeAiRewriteMessages(selection.text, customDeAiSkill || undefined),
        {
          onToken: (token) => {
            result += token
          },
          onDone: () => {
            clearTimeout(timeoutId)
            if (selectedFileRef.current !== actionFile) return
            setSelectionTransformAction(action)
            setSelectionTransformSelection(selection)
            setSelectionTransformSourceContent(selection.text)
            setSelectionTransformCandidateContent(result)
            setSelectionTransformOpen(true)
            setSaveStatus("")
          },
          onError: (error) => {
            clearTimeout(timeoutId)
            if (selectedFileRef.current !== actionFile) return
            console.error(`${actionLabel}失败:`, error)
            setSaveStatus(controller.signal.aborted ? timeoutMessage : `${actionLabel}失败：${error.message}`)
          },
        },
        controller.signal,
        { reasoning: { mode: "off" } },
      )
    } catch (err) {
      clearTimeout(timeoutId)
      const message = controller.signal.aborted
        ? timeoutMessage
        : err instanceof Error
          ? err.message
          : String(err)
      if (selectedFileRef.current !== actionFile) return
      console.error(`${actionLabel}失败:`, err)
      setSaveStatus(`${actionLabel}失败：${message}`)
    }
  }, [project?.path])

  const handleSelectionAction = useCallback(async (action: ChapterSelectionAction, selection: ChapterBodySelection) => {
    if (!selection.text.trim()) return
    const llmConfig = useWikiStore.getState().llmConfig
    if (!hasUsableLlm(llmConfig)) {
      setSaveStatus("未配置可用的 AI 模型，无法处理选中文本")
      return
    }

    if (action === "polish") {
      setPendingSelection(selection)
      setPolishInstruction("")
      setPolishInstructionOpen(true)
      return
    }

    void runSelectionAction(action, selection)
  }, [runSelectionAction])

  const handlePolishSubmit = useCallback(() => {
    if (!pendingSelection) return
    setPolishInstructionOpen(false)
    void runSelectionAction("polish", pendingSelection, polishInstruction)
    setPendingSelection(null)
  }, [pendingSelection, polishInstruction, runSelectionAction])

  const handleApplySelectionTransform = useCallback(() => {
    if (!selectionTransformSelection || !selectionTransformCandidateContent) return

    const { rawBlock, body } = parseFrontmatter(fileContent)
    const { heading, body: currentBody } = splitChapterHeading(body)
    const replaced = replaceChapterBodySelection(
      currentBody,
      selectionTransformSelection,
      selectionTransformCandidateContent,
    )

    if (!replaced.ok) {
      setSelectionTransformOpen(false)
      setSaveStatus("正文内容已变化，请重新选中文本后再试")
      return
    }

    handleSave(rawBlock + rebuildChapterBody(heading, replaced.body))
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
    setSaveStatus("")
  }, [fileContent, handleSave, selectionTransformCandidateContent, selectionTransformSelection])

  const handleCloseSelectionTransform = useCallback(() => {
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
  }, [])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [])

  // Check if we're showing a trash item
  if (selectedTrashItem) {
    const category = getFileCategory(selectedTrashItem.originalPath)
    const trashPreviewBody = category === "markdown"
      ? parseFrontmatter(fileContent).body
      : fileContent
    return (
      <div className="flex h-full flex-col">
        <div className="border-b px-3 py-2 bg-yellow-50 dark:bg-yellow-950/30">
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1">
              <div className="flex flex-col">
                <div className="text-sm font-medium truncate">{selectedTrashItem.name}</div>
                <div className="text-xs text-muted-foreground truncate">
                  {t("trash.deletedItem", { defaultValue: "已删除项目" })} · {selectedTrashItem.kind === "chapter" ? t("trash.kindChapter", { defaultValue: "章节" }) : selectedTrashItem.kind === "outline" ? t("trash.kindOutline", { defaultValue: "大纲" }) : selectedTrashItem.kind === "history" ? t("trash.kindHistory", { defaultValue: "历史记录" }) : t("trash.kindPage", { defaultValue: "页面" })}
                </div>
                <div className="text-xs text-muted-foreground truncate">
                  {t("trash.originalPath", { defaultValue: "原路径" })}: {selectedTrashItem.originalPath}
                </div>
              </div>
            </div>
            <button
              onClick={() => setSelectedTrashItem(null)}
              className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted"
              title={t("preview.close", { defaultValue: "关闭预览" })}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div className="flex-1 min-w-0 overflow-auto">
          {category === "markdown" ? (
            <WikiReader body={trashPreviewBody} />
          ) : (
            <FilePreview filePath={selectedTrashItem.originalPath} textContent={fileContent} />
          )}
        </div>
      </div>
    )
  }

  if (!selectedFile) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("preview.empty")}
      </div>
    )
  }

  const category = getFileCategory(selectedFile)
  const isSelectedChapter = isChapterPath(selectedFile)
  const activeHighlightRequest = pendingEditorHighlight?.path === selectedFile ? pendingEditorHighlight : null
  const hasChapterToolbarActions = Boolean(
    chapterHeader ||
    canIngestOutline ||
    canSaveAsFinal ||
    canFormatWriting ||
    canViewSnapshot ||
    (novelMode && project)
  )

  if (loadedFilePath !== selectedFile) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("preview.loading", { defaultValue: "正在加载..." })}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <div className="border-b px-3 py-1.5">
        <div ref={chapterToolbarRef} className="flex min-w-0 items-center gap-2">
          <div className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {chapterHeader ? (
              <>
                <span
                  ref={titleMeasureRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-0 top-0 whitespace-pre border-0 p-0 text-2xl font-bold leading-10 opacity-0"
                  style={{ fontFamily: "inherit" }}
                >
                  {chapterTitleMeasureText}
                </span>
                <input
                  type="text"
                  value={chapterTitleDraft}
                  onFocus={() => {
                    setChapterTitleEditing(true)
                    setChapterTitleDraft(chapterDisplayTitle)
                  }}
                  onChange={(e) => setChapterTitleDraft(e.target.value)}
                  onBlur={() => {
                    void commitChapterTitleDraft()
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === "Enter") {
                      e.preventDefault()
                      e.currentTarget.blur()
                      return
                    }
                    if (e.key === "Escape") {
                      e.preventDefault()
                      cancelChapterTitleEditing()
                      e.currentTarget.blur()
                    }
                  }}
                  className="min-w-[4rem] shrink truncate border-0 bg-transparent p-0 text-2xl font-bold leading-10 text-foreground outline-none"
                  style={{
                    width: `${chapterTitleWidthPx}px`,
                    maxWidth: chapterToolbarCompact ? "12rem" : "min(28rem, 100%)",
                    fontFamily: "inherit",
                  }}
                  title={chapterDisplayTitle}
                  spellCheck={false}
                />
                {chapterMeta}
              </>
            ) : null}
          </div>
          <div className="relative ml-auto flex shrink-0 items-center justify-end gap-1">
          {chapterToolbarCompact && hasChapterToolbarActions ? (
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setChapterToolbarMoreOpen((open) => !open)}
                className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
                title="更多功能"
                aria-label="更多功能"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
              {chapterToolbarMoreOpen ? (
                <div className="absolute right-0 top-8 z-30 w-40 rounded-md border bg-popover p-1 text-xs text-popover-foreground shadow-lg">

                  {canIngestOutline ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        void handleIngestOutline()
                      }}
                      disabled={isOutlineIngesting}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isOutlineIngesting ? t("novel.outlineGenerator.ingesting") : outlineIngested ? "已提取记忆" : t("novel.outlineGenerator.ingest")}
                    </button>
                  ) : null}
                  {canIngestOutline && outlineIngested && outlineSnapshotNumber !== null ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        setShowOutlineSnapshot(true)
                      }}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
                    >
                      {t("novel.snapshot.viewButton")}
                    </button>
                  ) : null}
                  {canSaveAsFinal && !alreadyFinal ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        void handleSaveAsFinal()
                      }}
                      disabled={isFinalChapterSaving}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.saveAsCanon")}
                    </button>
                  ) : null}
                  {canSaveAsFinal && alreadyFinal ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        void handleReingest()
                      }}
                      disabled={isFinalChapterSaving}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.reingestButton")}
                    </button>
                  ) : null}
                  {canFormatWriting ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        void handleFormatWriting()
                      }}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
                    >
                      {t("preview.formatWriting", { defaultValue: "一键排版" })}
                    </button>
                  ) : null}
                  {canViewSnapshot ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        setShowSnapshot(true)
                      }}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
                    >
                      {t("novel.snapshot.viewButton")}
                    </button>
                  ) : null}
                  {novelMode && project ? (
                    <button
                      type="button"
                      onClick={() => {
                        setChapterToolbarMoreOpen(false)
                        setShowCognition(true)
                      }}
                      className="block w-full rounded px-2 py-1.5 text-left hover:bg-accent"
                    >
                      {t("novel.cognition.title")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {chapterHeader ? (
            <button
              type="button"
              onClick={() => setChatExpanded(getNextChatExpanded(chatExpanded))}
              className={`shrink-0 rounded border border-border px-2 py-1 text-xs hover:bg-accent ${
                chatExpanded ? "bg-accent text-foreground" : "text-foreground"
              }`}
              title={chatExpanded ? t("preview.closeChatSession", { defaultValue: "关闭会话栏" }) : t("preview.openChatSession", { defaultValue: "打开会话栏" })}
            >
              {t("preview.chatSession", { defaultValue: "AI会话" })}
            </button>
          ) : null}
          {chapterHeader ? (
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => void handleDeAiProcess()}
                disabled={deAiProcessing}
                className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {deAiProcessing ? "处理中" : "去AI味"}
              </button>
            </div>
          ) : null}
          {!chapterToolbarCompact && canIngestOutline ? (
            <button
              type="button"
              onClick={() => void handleIngestOutline()}
              disabled={isOutlineIngesting}
              className={`shrink-0 rounded border px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
                outlineIngested
                  ? "border-emerald-500/50 text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-emerald-950/30"
                  : "border-border text-foreground hover:bg-accent"
              }`}
              title={outlineIngested ? "重新提取初始记忆（将覆盖上次提取的内容）" : t("novel.outlineGenerator.ingest")}
            >
              {isOutlineIngesting ? t("novel.outlineGenerator.ingesting") : outlineIngested ? "✓ 已提取记忆" : t("novel.outlineGenerator.ingest")}
            </button>
          ) : null}
          {!chapterToolbarCompact && canIngestOutline && outlineIngested && outlineSnapshotNumber !== null ? (
            <button
              type="button"
              onClick={() => setShowOutlineSnapshot(true)}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
              title="查看该大纲提取的快照详情"
            >
              {t("novel.snapshot.viewButton")}
            </button>
          ) : null}
          {!chapterToolbarCompact && canSaveAsFinal && !alreadyFinal ? (
            <button
              type="button"
              onClick={() => void handleSaveAsFinal()}
              disabled={isFinalChapterSaving}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              title={t("novel.chapter.saveAsCanon")}
            >
              {isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.saveAsCanon")}
            </button>
          ) : null}
          {!chapterToolbarCompact && canSaveAsFinal && alreadyFinal ? (
            <button
              type="button"
              onClick={() => void handleReingest()}
              disabled={isFinalChapterSaving}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              title={t("preview.reingestTitle")}
            >
              {isFinalChapterSaving ? t("novel.chapter.savingAsFinal") : t("novel.chapter.reingestButton")}
            </button>
          ) : null}
          {!chapterToolbarCompact && canFormatWriting ? (
            <button
              type="button"
              onClick={() => void handleFormatWriting()}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
              title={t("preview.formatWritingTitle", { defaultValue: "自动整理正文段落格式，并为段落添加首行缩进" })}
            >
              {t("preview.formatWriting", { defaultValue: "一键排版" })}
            </button>
          ) : null}
          {!chapterToolbarCompact && canViewSnapshot ? (
            <button
              type="button"
              onClick={() => setShowSnapshot(true)}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
              title={t("preview.snapshotTitle")}
            >
              {t("novel.snapshot.viewButton")}
            </button>
          ) : null}
          {!chapterToolbarCompact && novelMode && project ? (
            <button
              type="button"
              onClick={() => setShowCognition(true)}
              className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
              title={t("preview.cognitionTitle")}
            >
              {t("novel.cognition.title")}
            </button>
          ) : null}
          {isChapterPath(selectedFile) ? (
            <button
              type="button"
              onClick={() => flushChapterToDisk()}
              disabled={!chapterDirty}
              className={`shrink-0 inline-flex items-center gap-1 rounded border px-2 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                chapterDirty
                  ? "border-amber-500/60 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
                  : "border-border text-foreground hover:bg-accent"
              }`}
              title={chapterDirty ? "保存到文件（Ctrl+S）" : "无待保存内容"}
            >
              <Save className="h-3.5 w-3.5" />
              {chapterDirty ? "保存*" : "保存"}
            </button>
          ) : null}
          <button
            onClick={() => setSelectedFile(null)}
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          </div>
        </div>
        {visibleSaveStatus ? (
          <div className="mt-1 text-right">
            <span className="block truncate text-[11px] text-muted-foreground/80">
              {visibleSaveStatus}
            </span>
          </div>
        ) : null}
      </div>
      <div className={getPreviewContentContainerClass(isSelectedChapter)}>
        {category === "markdown" ? (
          <WikiEditor
            key={selectedFile}
            content={fileContent}
            onSave={handleSave}
            defaultMode={inferEditorMode(selectedFile)}
            immersiveWriting={isChapterPath(selectedFile)}
            onSelectionAction={isChapterPath(selectedFile) ? handleSelectionAction : undefined}
            highlightRequest={isChapterPath(selectedFile) ? activeHighlightRequest : null}
            manualSave={isChapterPath(selectedFile)}
            onFlushed={isChapterPath(selectedFile) ? handleChapterFlushed : undefined}
            registerFlush={isChapterPath(selectedFile) ? (fn) => { chapterFlushRef.current = fn } : undefined}
            onDirtyChange={isChapterPath(selectedFile) ? setChapterDirty : undefined}
            onHighlightHandled={() => {
              if (activeHighlightRequest) setPendingEditorHighlight(null)
            }}
          />
        ) : (
          <FilePreview
            key={selectedFile}
            filePath={selectedFile}
            textContent={fileContent}
          />
        )}
      </div>
      {showSnapshot && project && chapterNumber !== null ? (
        <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading...</div>}>
          <SnapshotViewer
            projectPath={project.path}
            chapterNumber={chapterNumber}
            onClose={() => setShowSnapshot(false)}
          />
        </Suspense>
      ) : null}
      {showOutlineSnapshot && project && outlineSnapshotNumber !== null ? (
        <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading...</div>}>
          <SnapshotViewer
            projectPath={project.path}
            chapterNumber={outlineSnapshotNumber}
            onClose={() => setShowOutlineSnapshot(false)}
          />
        </Suspense>
      ) : null}
      {showCognition && project ? (
        <div className="absolute inset-0 z-20 bg-background">
          <CognitionPanel
            projectPath={project.path}
            onClose={() => setShowCognition(false)}
          />
        </div>
      ) : null}
      <DeAiPreviewDialog
        open={deAiPreviewOpen}
        sourceContent={deAiSourceContent}
        candidateContent={deAiCandidateContent}
        onApply={handleDeAiApply}
        onSaveDraft={() => void handleDeAiSaveDraft()}
        onClose={handleDeAiClose}
      />
      <TextTransformPreviewDialog
        open={selectionTransformOpen}
        title={selectionTransformAction === "polish" ? "AI润色预览" : "去AI味预览"}
        description="确认后会替换当前选中的正文片段。"
        sourceLabel="原文片段"
        candidateLabel={selectionTransformAction === "polish" ? "润色结果" : "去AI味结果"}
        sourceContent={selectionTransformSourceContent}
        candidateContent={selectionTransformCandidateContent}
        applyLabel="替换选中文本"
        onApply={handleApplySelectionTransform}
        onClose={handleCloseSelectionTransform}
      />
      <Dialog open={polishInstructionOpen} onOpenChange={setPolishInstructionOpen}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>AI 修改/润色选区</DialogTitle>
            <DialogDescription>
              请输入你对当前选中文字片段的具体修改要求（留空则执行默认精细润色）。
            </DialogDescription>
          </DialogHeader>
          <div className="my-4">
            <textarea
              className="w-full min-h-[80px] rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 resize-y"
              placeholder="例如：删除括号/特定符号；将语气改得更生动/更古朴；扩写一些动作细节..."
              value={polishInstruction}
              onChange={(e) => setPolishInstruction(e.target.value)}
              rows={3}
              autoFocus
            />
          </div>
          <DialogFooter className="gap-2">
            <button
              type="button"
              className="rounded border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent"
              onClick={() => setPolishInstructionOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              onClick={handlePolishSubmit}
            >
              开始修改
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
