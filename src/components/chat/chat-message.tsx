import { useCallback, useEffect, useRef, useState, useMemo } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
import "katex/dist/katex.min.css"
import {
  Bot, User, FileText, ChevronDown, ChevronRight, RefreshCw, Copy, Check,
  Users, Lightbulb, BookOpen, HelpCircle, GitMerge, BarChart3, Layout, Globe,
  Image as ImageIcon,
} from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile, listDirectory } from "@/commands/fs"
import { normalizePath, getFileName } from "@/lib/path-utils"
import { getLastQueryPages } from "@/components/chat/chat-shared"
import { FileEditPreview } from "@/components/chat/file-edit-preview"
import type { DisplayMessage } from "@/stores/chat-store"

import { convertLatexToUnicode } from "@/lib/latex-to-unicode"
import { resolveMarkdownImageSrc } from "@/lib/markdown-image-resolver"
import { findRawSourceForImage, imageUrlToAbsolute } from "@/lib/raw-source-resolver"
import { detectLanguage } from "@/lib/detect-language"
import { getHtmlLang, getTextDirection } from "@/lib/language-metadata"
import { MermaidDiagram, unwrapMermaidPre } from "@/components/mermaid-diagram"
import { canContinueUnfinishedDeepChapter, getContinueUnfinishedDeepChapterNotice, getUnfinishedDeepChapterProse, isFailedDeepChapterMessage } from "./chat-resume"
import { parseAgentResponse } from "@/lib/novel/agent-parser"
import { getCopyableAssistantContent, splitCreativeBasisNote } from "@/lib/chat-copy-content"

interface ChatMessageProps {
  message: DisplayMessage
  isLastAssistant?: boolean
  onRegenerate?: () => void
  novelMode?: boolean
  projectPath?: string | null
  onSaveAsChapter?: (content: string) => void
  onRetryReview?: () => void
  isReviewing?: boolean
  onContinueNextChapter?: () => void
  onContinueUnfinished?: () => void
  onSaveAsDraft?: (content: string) => void
  onDiscardDraft?: () => void
  saveStatus?: string
  isSaving?: boolean
}

export function ChatMessage({ message, isLastAssistant, onRegenerate, novelMode, projectPath, onSaveAsChapter, onRetryReview, isReviewing, onContinueNextChapter, onContinueUnfinished, saveStatus, isSaving }: ChatMessageProps) {
  const isUser = message.role === "user"
  const isSystem = message.role === "system"
  const isAssistant = message.role === "assistant"
  const quality = message.chapterQuality
  const hasIncompleteReview = quality?.initialReview === "failed" || quality?.finalReview === "failed"
  const reviewIssues = quality?.reviewIssues ?? []
  const blockingIssueCount = reviewIssues.filter((issue) => issue.severity === "error").length
  const nonBlockingIssueCount = reviewIssues.length - blockingIssueCount
  const chapterTitleSourceLabel = quality?.chapterTitle
    ? { user: "用户指定", outline: "来自章纲", existing: "沿用原章节", generated: "AI 生成", fallback: "占位回退" }[quality.chapterTitle.source]
    : ""
  const [hovered, setHovered] = useState(false)
  const canResumeUnfinished = Boolean(
    novelMode && isLastAssistant && onContinueUnfinished && canContinueUnfinishedDeepChapter(message.content),
  )
  // 深度改稿失败时 error message 会附上「中断前已生成的内容」（分析阶段的修改计划等），
  // 那不是章节正文：即使超过 50 字也不能给「保存到章节库」入口，防止把计划文字写回章节。
  const isInterruptedDeepEdit = /以上是中断前已生成的内容，供你参考/.test(message.content)
  const canSaveChapter = !isInterruptedDeepEdit
    && (!isFailedDeepChapterMessage(message.content)
      || getUnfinishedDeepChapterProse(message.content).replace(/^#{1,6}[^\n]*$/gm, "").replace(/\s+/g, "").length >= 50)
  const hasFooter = Boolean(
    saveStatus
    || (isAssistant && !message.discarded)
    || (isAssistant && !message.discarded && (hovered || (novelMode && isLastAssistant)))
    || (isLastAssistant && onRegenerate)
    || (canResumeUnfinished)
    || (isLastAssistant && (onSaveAsChapter || onContinueNextChapter)),
  )

  return (
    <div
      className={`flex gap-2 ${isUser ? "flex-row-reverse" : "flex-row"}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
          isSystem
            ? "bg-accent text-accent-foreground"
            : isUser
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground"
        }`}
      >
        {isUser ? <User className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
      </div>
      <div className="max-w-[82%] flex flex-col gap-2">
        <div
          className={`overflow-hidden rounded-xl border text-sm shadow-sm ${
            isUser
              ? "border-primary/30 bg-primary text-primary-foreground"
              : message.discarded
                ? "border-border/40 bg-muted/40 text-muted-foreground/50"
                : "border-border/60 bg-background text-foreground"
          }`}
        >
          {(message.taskLabel || (isAssistant && !message.discarded)) && (
            <div className={`flex items-center justify-between gap-2 border-b px-3 py-2 ${
              isUser
                ? "border-primary-foreground/10 bg-primary-foreground/10"
                : "border-border/60 bg-muted/30"
            }`}>
              <div className="flex min-w-0 items-center gap-2">
                {message.taskLabel && !message.discarded && (
                  <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    isUser
                      ? "border-primary-foreground/20 bg-primary-foreground/10 text-primary-foreground"
                      : "border-blue-500/25 bg-blue-50 text-blue-700 dark:bg-blue-950/20 dark:text-blue-300"
                  }`}>
                    {message.taskLabel}
                  </span>
                )}
                {isAssistant && !message.discarded && (
                  <span className="text-[11px] text-muted-foreground">AI 回复</span>
                )}
              </div>
              {message.discarded && (
                <span className="italic text-[11px] opacity-60">已废弃</span>
              )}
            </div>
          )}

          <div className="px-3 py-3">
            {message.discarded ? (
              <span className="italic text-xs opacity-60">已废弃</span>
            ) : isUser ? (
              <p dir="auto" className="whitespace-pre-wrap break-words leading-6">{message.content}</p>
            ) : (
              <AgentAwareContent content={message.content} projectPath={projectPath} />
            )}
          </div>

          {hasFooter && (
            <div className={`border-t px-3 py-2 ${
              isUser
                ? "border-primary-foreground/10 bg-primary-foreground/5"
                : "border-border/60 bg-muted/20"
            }`}>
              {isAssistant && !message.discarded && (message.contextReport || (message.references?.length ?? 0) > 0) && (
                <ContextReportPanel report={message.contextReport} references={message.references} content={message.content} />
              )}
              {isAssistant && !message.discarded && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {canResumeUnfinished && (
                    <div className="basis-full rounded-md border border-amber-500/30 bg-amber-50/70 px-2.5 py-2 text-[11px] leading-5 text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                      {getContinueUnfinishedDeepChapterNotice(message.content)}
                    </div>
                  )}
                  {quality?.requiresManualReview && (
                    <div className="basis-full rounded-md border border-amber-500/30 bg-amber-50/70 px-2.5 py-2 text-[11px] leading-5 text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                      {hasIncompleteReview
                        ? "本章未完成 AI 审稿或终稿复核；正文可以保存，但不能视为审稿通过。"
                        : `本章审稿存在需要人工确认的问题${quality.blockingIssueCount ? `（阻断问题 ${quality.blockingIssueCount} 个）` : ""}。`}
                    </div>
                  )}
                  {quality?.chapterTitle && (
                    <div className="basis-full text-[11px] text-muted-foreground">
                      {quality.chapterTitle.title
                        ? `章节名称：${quality.chapterTitle.title}（${chapterTitleSourceLabel}）`
                        : `自动命名未完成，保留原章号（${chapterTitleSourceLabel}）`}
                    </div>
                  )}
                  {reviewIssues.length > 0 && (
                    <details className="basis-full rounded-md border border-border/70 bg-background/60 px-2.5 py-2 text-[11px] leading-5">
                      <summary className="cursor-pointer font-medium text-foreground">
                        查看审稿详情：{blockingIssueCount} 个阻断 / {nonBlockingIssueCount} 条非阻断建议
                      </summary>
                      <div className="mt-2 space-y-2">
                        {reviewIssues.map((issue, index) => (
                          <div key={`${issue.type}-${index}`} className="rounded border border-border/50 p-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={issue.severity === "error" ? "text-red-600" : issue.severity === "warning" ? "text-amber-600" : "text-sky-600"}>
                                {issue.severity === "error" ? "阻断" : issue.severity === "warning" ? "警告" : "提示"}
                              </span>
                              <span className="text-muted-foreground">{issue.type}</span>
                            </div>
                            <p className="mt-1 whitespace-pre-wrap font-medium">{issue.message}</p>
                            {issue.evidence && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">正文证据：{issue.evidence}</p>}
                            {issue.relatedMemory && <p className="mt-1 whitespace-pre-wrap text-muted-foreground">相关记忆：{issue.relatedMemory}</p>}
                            {issue.suggestion && <p className="mt-1 whitespace-pre-wrap text-emerald-700 dark:text-emerald-300">修改建议：{issue.suggestion}</p>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                  {isLastAssistant && onRetryReview && quality?.requiresManualReview && (
                    <button
                      type="button"
                      onClick={onRetryReview}
                      disabled={isSaving || isReviewing}
                      className="rounded-md border border-amber-500/40 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:bg-amber-950/20 dark:text-amber-300"
                    >
                      {isReviewing ? "审稿中..." : "重试审稿"}
                    </button>
                  )}
                  {isLastAssistant && onSaveAsChapter && canSaveChapter && (
                    <button
                      type="button"
                      onClick={() => onSaveAsChapter(message.content)}
                      disabled={isSaving || isReviewing}
                      className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] text-foreground hover:bg-accent disabled:opacity-50"
                    >
                      {isSaving
                        ? "保存中..."
                        : hasIncompleteReview
                          ? "已知晓未审稿，仍保存"
                          : quality?.requiresManualReview
                            ? "已知晓审稿风险，仍保存"
                            : "保存到章节库"}
                    </button>
                  )}
                  {novelMode && isLastAssistant && onContinueNextChapter && (
                    <button
                      type="button"
                      onClick={onContinueNextChapter}
                      disabled={isSaving}
                      className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] text-foreground hover:bg-accent disabled:opacity-50"
                    >
                      继续生成下一章
                    </button>
                  )}
                  {canResumeUnfinished && (
                    <button
                      type="button"
                      onClick={onContinueUnfinished}
                      disabled={isSaving}
                      className="rounded-md border border-amber-500/40 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:bg-amber-950/20 dark:text-amber-300 dark:hover:bg-amber-950/35"
                      title={getContinueUnfinishedDeepChapterNotice(message.content)}
                    >
                      继续未完成
                    </button>
                  )}
                  {(hovered || (novelMode && isLastAssistant)) && (
                    <CopyButton content={message.content} />
                  )}
                  {isLastAssistant && onRegenerate && (
                    <button
                      type="button"
                      onClick={onRegenerate}
                      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-primary/10 hover:text-primary transition-colors"
                      title="重新生成这条回复"
                    >
                      <RefreshCw className="h-3 w-3" /> 重新生成
                    </button>
                  )}
                </div>
              )}
              {saveStatus && (
                <p className="mt-2 text-xs text-muted-foreground">{saveStatus}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function CreativeBasisNoteBlock({ note }: { note: string }) {
  return (
    <details className="mt-3 rounded-md border border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground">
        创作依据说明（仅参考，不会保存进章节正文）
      </summary>
      <p className="mt-1.5 whitespace-pre-wrap break-words leading-5">{note}</p>
    </details>
  )
}

function CopyButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(async () => {
    const clean = getCopyableAssistantContent(content)
    await navigator.clipboard.writeText(clean)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [content])

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-primary/10 hover:text-primary transition-colors"
      title="复制到剪贴板"
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? "已复制" : "复制"}
    </button>
  )
}

interface CitedPage {
  title: string
  path: string
}

const REF_TYPE_CONFIG: Record<string, { icon: typeof FileText; color: string }> = {
  entity: { icon: Users, color: "text-blue-500" },
  concept: { icon: Lightbulb, color: "text-purple-500" },
  source: { icon: BookOpen, color: "text-orange-500" },
  query: { icon: HelpCircle, color: "text-green-500" },
  synthesis: { icon: GitMerge, color: "text-red-500" },
  comparison: { icon: BarChart3, color: "text-teal-500" },
  overview: { icon: Layout, color: "text-yellow-500" },
  clip: { icon: Globe, color: "text-blue-400" },
}

function getRefType(path: string): string {
  if (path.includes("/entities/")) return "entity"
  if (path.includes("/concepts/")) return "concept"
  if (path.includes("/sources/")) return "source"
  if (path.includes("/queries/")) return "query"
  if (path.includes("/synthesis/")) return "synthesis"
  if (path.includes("/comparisons/")) return "comparison"
  if (path.includes("overview")) return "overview"
  if (path.includes("raw/sources/")) return "clip"
  return "source"
}

/**
 * Markdown image-reference regex used to count `![](url)` occurrences
 * in cited pages AND extract the first URL (so the image-badge
 * jump button knows where to send the user). Same shape as the
 * search/pipeline regex elsewhere (kept duplicated to avoid
 * coupling — this module never wants to pull caption-pipeline
 * imports for a 3-character count).
 *
 * Group 1 captures the URL (everything inside `(...)` of the
 * markdown image syntax, no whitespace).
 */
const CITED_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g

interface CitedImageInfo {
  count: number
  /** First image URL on the page — used as the scroll target when
   *  the badge button opens the raw source. Null when count===0. */
  firstUrl: string | null
}

function CitedReferencesPanel({ content, savedReferences }: { content: string; savedReferences?: CitedPage[] }) {
  const project = useWikiStore((s) => s.project)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setPendingScrollImageSrc = useWikiStore((s) => s.setPendingScrollImageSrc)
  const [expanded, setExpanded] = useState(false)
  /**
   * Per-cited-page image info: count + first image URL. We can't
   * hang this off `CitedPage` directly because `extractCitedPages`
   * is sync and works on the AI's text response, never seeing the
   * underlying page. So we fetch the page contents lazily here.
   * Same path → same info, so a tiny in-component map keyed by
   * path is plenty.
   */
  const [imageInfos, setImageInfos] = useState<Record<string, CitedImageInfo>>({})

  // Use saved references first (persisted with message), fall back to dynamic extraction
  const citedPages = useMemo(() => {
    if (savedReferences && savedReferences.length > 0) return savedReferences
    return extractCitedPages(content)
  }, [content, savedReferences])

  // Async-fetch each cited page's content once and extract image
  // info: count + first URL. Done in parallel; failures are
  // silently treated as { count: 0, firstUrl: null } (page may
  // not exist on disk yet, e.g. a citation the LLM hallucinated).
  useEffect(() => {
    if (!project || citedPages.length === 0) return
    const pp = normalizePath(project.path)
    let cancelled = false
    Promise.all(
      citedPages.map(async (page) => {
        // Try the path verbatim first, then the same fallback set
        // the click-handler uses below — keeps "is the file on
        // disk" check consistent across the panel.
        const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
        const candidates = [
          `${pp}/${page.path}`,
          `${pp}/wiki/entities/${id}.md`,
          `${pp}/wiki/concepts/${id}.md`,
          `${pp}/wiki/sources/${id}.md`,
          `${pp}/wiki/queries/${id}.md`,
          `${pp}/wiki/synthesis/${id}.md`,
          `${pp}/wiki/comparisons/${id}.md`,
          `${pp}/wiki/${id}.md`,
        ]
        for (const candidate of candidates) {
          try {
            const text = await readFile(candidate)
            // Reset stateful regex.lastIndex by `new RegExp(...)` —
            // module-level `g` regexes carry state across calls
            // and would skip matches on the second invocation.
            const re = new RegExp(CITED_IMAGE_RE.source, CITED_IMAGE_RE.flags)
            const matches = [...text.matchAll(re)]
            const info: CitedImageInfo = {
              count: matches.length,
              firstUrl: matches.length > 0 ? matches[0][1] : null,
            }
            return [page.path, info] as const
          } catch {
            // try next candidate
          }
        }
        return [page.path, { count: 0, firstUrl: null }] as const
      }),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<string, CitedImageInfo> = {}
      for (const [path, info] of entries) next[path] = info
      setImageInfos(next)
    })
    return () => {
      cancelled = true
    }
  }, [project, citedPages])

  /**
   * Open the raw source file for a page's first image and stage a
   * scroll target so the markdown preview lands on that image.
   * Mirrors the lightbox "Jump to source document" path in
   * search-view — same `findRawSourceForImage` resolver, same
   * `pendingScrollImageSrc` store handoff, same fallback to
   * opening the wiki page when no raw source is found.
   */
  const handleJumpToImageSource = useCallback(
    async (firstUrl: string, fallbackPath: string) => {
      if (!project) return
      const pp = normalizePath(project.path)
      const rawPath = await findRawSourceForImage(firstUrl, pp)
      if (rawPath) {
        try {
          const content = await readFile(rawPath)
          setPendingScrollImageSrc(imageUrlToAbsolute(firstUrl, pp))
          setSelectedFile(rawPath)
          setFileContent(content)
          console.log(`[refs:image-jump] ${firstUrl} → raw source ${rawPath}`)
          return
        } catch (err) {
          console.warn(`[refs:image-jump] failed to read ${rawPath}:`, err)
        }
      }
      // Fallback: open the wiki summary itself with same scroll
      // target — at least the safety-net section will scroll into
      // view there.
      try {
        const content = await readFile(`${pp}/${fallbackPath}`)
        setPendingScrollImageSrc(firstUrl)
        setSelectedFile(`${pp}/${fallbackPath}`)
        setFileContent(content)
      } catch (err) {
        console.warn(`[refs:image-jump] fallback also failed:`, err)
      }
    },
    [project, setPendingScrollImageSrc, setSelectedFile, setFileContent],
  )

  if (citedPages.length === 0) return null

  const MAX_COLLAPSED = 3
  const visiblePages = expanded ? citedPages : citedPages.slice(0, MAX_COLLAPSED)
  const hasMore = citedPages.length > MAX_COLLAPSED

  return (
    <div className="rounded-lg border border-border/60 bg-background/70 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-2 text-muted-foreground transition-colors hover:text-foreground"
      >
        <FileText className="h-3 w-3 shrink-0" />
        <span className="font-medium">引用资料</span>
        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{citedPages.length}</span>
        {expanded
          ? <ChevronDown className="h-3 w-3 ml-auto" />
          : <ChevronRight className="h-3 w-3 ml-auto" />}
      </button>
      {expanded && (
        <div className="border-t border-border/50 px-2.5 py-2">
          {visiblePages.map((page, i) => {
            const refType = getRefType(page.path)
            const config = REF_TYPE_CONFIG[refType] ?? REF_TYPE_CONFIG.source
            const Icon = config.icon
            const info = imageInfos[page.path]
            const hasImages = (info?.count ?? 0) > 0
            const openCitedPage = async () => {
              if (!project) return
              const pp = normalizePath(project.path)
              const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
              const candidates = [
                `${pp}/${page.path}`,
                `${pp}/wiki/entities/${id}.md`,
                `${pp}/wiki/concepts/${id}.md`,
                `${pp}/wiki/sources/${id}.md`,
                `${pp}/wiki/queries/${id}.md`,
                `${pp}/wiki/synthesis/${id}.md`,
                `${pp}/wiki/comparisons/${id}.md`,
                `${pp}/wiki/${id}.md`,
              ]
              for (const candidate of candidates) {
                try {
                  await readFile(candidate)
                  setSelectedFile(candidate)
                  return
                } catch {
                  // try next
                }
              }
              setSelectedFile(`${pp}/${page.path}`)
            }
            return (
              // Outer is a div, NOT a button — we have two click
              // targets inside (image badge + main row) and nesting
              // a button inside a button is invalid HTML and breaks
              // event delegation. Hover effect shifts to the inner
              // buttons individually so each gives feedback.
              <div
                key={page.path}
                className="flex w-full items-center gap-1.5 rounded-md text-left"
                title={page.path}
              >
                <span className="w-5 shrink-0 text-right text-[10px] text-muted-foreground/60">[{i + 1}]</span>
                {hasImages && info?.firstUrl && (
                  <button
                    type="button"
                    onClick={() => handleJumpToImageSource(info.firstUrl!, page.path)}
                    className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-1 text-[10px] text-blue-600 transition-colors hover:bg-blue-100/40 dark:text-blue-400 dark:hover:bg-blue-900/30"
                    title={`打开第一张图片所在原始文档（本页共 ${info.count} 张图片）`}
                  >
                    <ImageIcon className="h-3 w-3" />
                    {info.count}
                  </button>
                )}
                  <button
                    type="button"
                    onClick={openCitedPage}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-accent/50"
                  >
                    <Icon className={`h-3 w-3 shrink-0 ${config.color}`} />
                    <span className="truncate text-foreground/80">{page.title}</span>
                </button>
              </div>
            )
          })}
          {hasMore && (
              <div className="pt-2 text-center text-[10px] text-muted-foreground">
                当前显示 {visiblePages.length} / {citedPages.length} 条引用
              </div>
            )}
        </div>
      )}
    </div>
  )
}

function ContextReportPanel({
  report,
  references,
  content,
}: {
  report?: import("@/stores/chat-store").MessageContextReport
  references?: CitedPage[]
  content: string
}) {
  const [expanded, setExpanded] = useState(false)
  if (!report) {
    return <CitedReferencesPanel content={content} savedReferences={references} />
  }
  const injected = report.items.filter((item) => item.status === "injected" || item.status === "style")
  const attention = report.items.filter((item) => item.status !== "injected" && item.status !== "style")
  return (
    <div className="mb-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-[11px]">
      <button type="button" onClick={() => setExpanded((value) => !value)} className="flex w-full items-center gap-1.5 text-left font-medium text-foreground">
        <FileText className="h-3 w-3" />
        <span>{report.title}</span>
        <span className="ml-auto text-muted-foreground">已注入 {injected.length} 项{report.promptChars ? ` · 约 ${report.promptChars} 字` : ""}</span>
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
      </button>
      {expanded ? (
        <div className="mt-2 space-y-1.5 border-t border-border/50 pt-2">
          {report.humanWritingEnabled && <div className="text-emerald-700 dark:text-emerald-400">始终启用：Human Writing 写作风格规则</div>}
          {report.items.map((item, index) => {
            const statusText = item.status === "injected" ? "已注入" : item.status === "style" ? "风格规则" : item.status === "missing" ? "未找到/未配置" : item.status === "failed" ? "读取失败" : item.status === "truncated" ? "已裁剪" : "未注入"
            const statusClass = item.status === "injected" || item.status === "style" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"
            return <div key={`${item.title}-${index}`} className="flex flex-wrap gap-x-2"><span className={statusClass}>[{statusText}]</span><span className="font-medium">{item.title}</span>{item.chars ? <span className="text-muted-foreground">{item.chars} 字</span> : null}{item.detail ? <span className="text-muted-foreground">— {item.detail}</span> : null}</div>
          })}
          {references?.length ? <div className="mt-1 border-t border-border/50 pt-1"><CitedReferencesPanel content={content} savedReferences={references} /></div> : null}
          {attention.length === 0 && <div className="text-muted-foreground">无缺失或裁剪项。</div>}
        </div>
      ) : null}
    </div>
  )
}


/**
 * Extract cited wiki pages from the hidden <!-- cited: 1, 3, 5 --> comment.
 * Maps page numbers back to the pages that were sent to the LLM.
 */
function extractCitedPages(text: string): CitedPage[] {
  const lastQueryPages = getLastQueryPages()
  const citedMatch = text.match(/<!--\s*cited:\s*(.+?)\s*-->/)
  if (citedMatch && lastQueryPages.length > 0) {
    const numbers = citedMatch[1]
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n) && n >= 1 && n <= lastQueryPages.length)

    const pages = numbers.map((n) => lastQueryPages[n - 1])
    if (pages.length > 0) return pages
  }

  // Fallback: if LLM used [1], [2] notation in text, try to match those
  if (lastQueryPages.length > 0) {
    const numberRefs = text.match(/\[(\d+)\]/g)
    if (numberRefs) {
      const numbers = [...new Set(numberRefs.map((r) => parseInt(r.slice(1, -1), 10)))]
        .filter((n) => n >= 1 && n <= lastQueryPages.length)
      if (numbers.length > 0) {
        return numbers.map((n) => lastQueryPages[n - 1])
      }
    }
  }

  // Fallback for persisted messages: extract [[wikilinks]] from the text
  // Try to resolve each wikilink to a real file path by checking common wiki subdirectories
  const wikilinks = text.match(/\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g)
  if (wikilinks) {
    const seen = new Set<string>()
    const pages: CitedPage[] = []
    const WIKI_DIRS = ["entities", "concepts", "sources", "queries", "synthesis", "comparisons"]

    for (const link of wikilinks) {
      const nameMatch = link.match(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/)
      if (nameMatch) {
        const id = nameMatch[1].trim()
        const display = nameMatch[2]?.trim() || id

        // Skip if id contains path separators (already a path like queries/xxx)
        if (seen.has(id)) continue
        seen.add(id)

        // Try to find the file in known wiki subdirectories
        let resolvedPath = ""
        if (id.includes("/")) {
          // Already has directory like "queries/my-query"
          resolvedPath = `wiki/${id}.md`
        } else {
          // Search in common directories
          for (const dir of WIKI_DIRS) {
            resolvedPath = `wiki/${dir}/${id}.md`
            // We can't do async file checking here, so try all known patterns
            // The click handler will try multiple paths
            break // Use first candidate, click handler resolves the rest
          }
          if (!resolvedPath) resolvedPath = `wiki/${id}.md`
        }

        pages.push({ title: display, path: resolvedPath })
      }
    }
    if (pages.length > 0) return pages
  }

  // No citations found
  return []
}

interface StreamingMessageProps {
  content: string
}

export function StreamingMessage({ content }: StreamingMessageProps) {
  const { thinking, answer } = useMemo(() => separateThinking(content), [content])
  const isThinking = thinking !== null && answer.length === 0

  return (
    <div className="flex gap-2 flex-row">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Bot className="h-4 w-4" />
      </div>
      <div className="max-w-[82%] overflow-hidden rounded-xl border border-border/60 bg-background text-sm text-foreground shadow-sm">
        <div className="border-b border-border/60 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          AI 正在生成
        </div>
        <div className="px-3 py-3">
          {isThinking ? (
            <StreamingThinkingBlock content={thinking} />
          ) : (
            <>
              {thinking && <ThinkingBlock content={thinking} defaultOpen={false} />}
              <MarkdownContent content={answer} />
              <span className="animate-pulse">▊</span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function AgentAwareContent({ content, projectPath }: { content: string; projectPath?: string | null }) {
  const [applied, setApplied] = useState(false)
  const [results, setResults] = useState<import("@/lib/novel/agent-tools").FileEditResult[]>([])
  const [dismissed, setDismissed] = useState(false)

  const parsed = useMemo(() => parseAgentResponse(content), [content])

  // 「创作依据说明」段与正文视觉区分：正文正常渲染，说明折叠为次要参考块
  //（不入章节库，见 handleSaveAsChapter 的剥离逻辑）。
  const { prose, note } = useMemo(
    () => splitCreativeBasisNote(parsed.textContent || content),
    [parsed.textContent, content],
  )

  const handleApply = useCallback(async (edits: import("@/lib/novel/agent-parser").FileEditAction[]) => {
    if (!projectPath) return []
    const { applyFileEdits } = await import("@/lib/novel/agent-tools")
    const editResults = await applyFileEdits(projectPath, edits)
    setResults(editResults)
    setApplied(true)
    // Refresh file tree
    const pp = normalizePath(projectPath)
    const tree = await listDirectory(pp)
    useWikiStore.getState().setFileTree(tree)
    useWikiStore.getState().bumpDataVersion()
    return editResults
  }, [projectPath])

  return (
    <>
      <MarkdownContent content={prose} />
      {note ? <CreativeBasisNoteBlock note={note} /> : null}
      {parsed.hasEdits && !dismissed && projectPath ? (
        <FileEditPreview
          edits={parsed.edits}
          onApply={handleApply}
          onDismiss={() => setDismissed(true)}
          applied={applied}
          results={results}
        />
      ) : null}
    </>
  )
}

function MarkdownContent({ content }: { content: string }) {
  // Strip hidden comments
  const cleaned = content.replace(/<!--.*?-->/gs, "").trimEnd()

  // Project path for resolving wiki-relative image src in chat
  // replies (LLM may surface images that came in via retrieved
  // chunks, e.g. when the chat answer cites a diagram from a wiki
  // page). Same convention the file-preview uses.
  const projectPath = useWikiStore((s) => s.project?.path ?? null)

  // Separate thinking blocks from main content
  const { thinking, answer } = useMemo(() => separateThinking(cleaned), [cleaned])
  const processed = useMemo(() => processContent(answer), [answer])
  const renderLanguage = useMemo(() => detectLanguage(answer), [answer])
  const direction = getTextDirection(renderLanguage)
  const htmlLang = getHtmlLang(renderLanguage)

  return (
    <div>
      {thinking && <ThinkingBlock content={thinking} defaultOpen={false} />}
      <div
        className="chat-markdown prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-headings:my-2 prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-pre:my-2 prose-code:text-xs prose-code:before:content-none prose-code:after:content-none"
        dir={direction}
        lang={htmlLang}
        style={{ textAlign: "start" }}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={[rehypeKatex]}
          components={{
            a: ({ href, children }) => {
              if (href?.startsWith("wikilink:")) {
                const pageName = href.slice("wikilink:".length)
                return <WikiLink pageName={pageName}>{children}</WikiLink>
              }
              return (
                <span className="text-primary underline cursor-default" title={href}>
                  {children}
                </span>
              )
            },
            img: ({ src, alt, ...props }) => (
              <img
                src={typeof src === "string" ? resolveMarkdownImageSrc(src, projectPath) : undefined}
                alt={alt ?? ""}
                className="my-2 max-w-full rounded border border-border/40"
                loading="lazy"
                {...props}
              />
            ),
            table: ({ children, ...props }) => (
              <div className="my-2 overflow-x-auto rounded border border-border">
                <table className="w-full border-collapse text-xs" {...props}>{children}</table>
              </div>
            ),
            thead: ({ children, ...props }) => (
              <thead className="bg-muted" {...props}>{children}</thead>
            ),
            th: ({ children, ...props }) => (
              <th className="border border-border/80 px-3 py-1.5 text-start font-semibold bg-muted" {...props}>{children}</th>
            ),
            td: ({ children, ...props }) => (
              <td className="border border-border/60 px-3 py-1.5" {...props}>{children}</td>
            ),
            pre: ({ children, ...props }) => {
              const mermaid = unwrapMermaidPre(children)
              if (mermaid) return <>{mermaid}</>
              return (
                <pre
                  dir="ltr"
                  className="rounded bg-background/50 p-2 text-xs overflow-x-auto"
                  style={{ textAlign: "left" }}
                  {...props}
                >
                  {children}
                </pre>
              )
            },
            code: ({ className, children, ...props }) => {
              const lang = className?.replace("language-", "")
              const codeText = String(children).replace(/\n$/, "")
              if (lang === "mermaid") {
                return <MermaidDiagram code={codeText} />
              }
              return <code dir="ltr" className={className} {...props}>{children}</code>
            },
          }}
        >
          {processed}
        </ReactMarkdown>
      </div>
    </div>
  )
}

/**
 * Separate <think>...</think> blocks from the main answer.
 * Handles multiple think blocks and partial (unclosed) thinking during streaming.
 */
function separateThinking(text: string): { thinking: string | null; answer: string } {
  // Match complete <think>...</think> and <thinking>...</thinking> blocks
  const thinkRegex = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi
  const thinkParts: string[] = []
  let answer = text

  let match: RegExpExecArray | null
  while ((match = thinkRegex.exec(text)) !== null) {
    thinkParts.push(match[1].trim())
  }
  answer = answer.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "").trim()

  // Handle unclosed <think> or <thinking> tag (streaming in progress)
  const unclosedMatch = answer.match(/<think(?:ing)?>([\s\S]*)$/i)
  if (unclosedMatch) {
    thinkParts.push(unclosedMatch[1].trim())
    answer = answer.replace(/<think(?:ing)?>[\s\S]*$/i, "").trim()
  }

  const thinking = thinkParts.length > 0 ? thinkParts.join("\n\n") : null
  return { thinking, answer }
}

/** Streaming thinking: show every stage so the user can inspect progress. */
function StreamingThinkingBlock({ content }: { content: string }) {
  const lines = content.split("\n").filter((l) => l.trim())

  return (
    <div className="rounded-md border border-dashed border-amber-500/30 bg-amber-50/50 dark:bg-amber-950/20 px-2.5 py-2">
      <div className="flex items-center gap-1.5 mb-1.5">
        <span className="text-sm animate-pulse">💭</span>
        <span className="text-xs font-medium text-amber-700 dark:text-amber-400">思考中...</span>
        <span className="text-[10px] text-amber-600/50 dark:text-amber-500/40">{lines.length} 行</span>
      </div>
      <div className="max-h-72 overflow-y-auto pr-1 text-xs text-amber-800/70 dark:text-amber-300/60 font-mono leading-relaxed whitespace-pre-wrap break-words">
        {lines.map((line, i) => (
          <div
            key={`${i}-${line}`}
          >
            {line}
          </div>
        ))}
        <span className="animate-pulse text-amber-500">▊</span>
      </div>
    </div>
  )
}

/** Completed thinking: keep it fully visible; the outer chat scroll owns scrolling. */
function ThinkingBlock({ content, defaultOpen = false }: { content: string; defaultOpen?: boolean }) {
  const lines = content.split("\n").filter((l) => l.trim())
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div className="mb-2 rounded-md border border-dashed border-amber-500/30 bg-amber-50/50 dark:bg-amber-950/20">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-xs text-amber-700 transition-colors hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-200"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span className="text-sm">💭</span>
        <span className="font-medium">思考过程</span>
        <span className="text-[10px] text-amber-600/60 dark:text-amber-500/60">{lines.length} 行</span>
      </button>
      {open && (
        <div className="max-h-72 overflow-y-auto border-t border-amber-500/20 px-2.5 py-2 pr-1 text-xs text-amber-800/80 dark:text-amber-300/70 whitespace-pre-wrap break-words font-mono leading-relaxed">
          {content}
        </div>
      )}
    </div>
  )
}

/**
 * Process content to create clickable links:
 * - [[wikilinks]] → markdown links with wikilink: protocol
 */
function processContent(text: string): string {
  let result = text

  // Wrap bare \begin{...}...\end{...} blocks with $$ for remark-math
  result = result.replace(
    /(?<!\$\$\s*)(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(?!\s*\$\$)/g,
    (_match, block: string) => `$$\n${block}\n$$`,
  )

  // Only apply Unicode conversion to text outside of math delimiters
  // Split on $$...$$ and $...$ blocks, only convert non-math parts
  const parts = result.split(/(\$\$[\s\S]*?\$\$|\$[^$\n]+?\$)/g)
  result = parts
    .map((part) => {
      if (part.startsWith("$")) return part // preserve math
      return convertLatexToUnicode(part)
    })
    .join("")

  // Fix malformed wikilinks like [[name] (missing closing bracket)
  result = result.replace(/\[\[([^\]]+)\](?!\])/g, "[[$1]]")

  // Convert [[wikilinks]] to markdown links
  result = result.replace(
    /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g,
    (_match, pageName: string, displayText?: string) => {
      const display = displayText?.trim() || pageName.trim()
      return `[${display}](wikilink:${pageName.trim()})`
    }
  )

  return result
}

function WikiLink({ pageName, children }: { pageName: string; children: React.ReactNode }) {
  const project = useWikiStore((s) => s.project)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [exists, setExists] = useState<boolean | null>(null)
  const resolvedPath = useRef<string | null>(null)

  useEffect(() => {
    if (!project) return
    const pp = normalizePath(project.path)
    const candidates = [
      `${pp}/wiki/entities/${pageName}.md`,
      `${pp}/wiki/concepts/${pageName}.md`,
      `${pp}/wiki/sources/${pageName}.md`,
      `${pp}/wiki/queries/${pageName}.md`,
      `${pp}/wiki/comparisons/${pageName}.md`,
      `${pp}/wiki/synthesis/${pageName}.md`,
      `${pp}/wiki/${pageName}.md`,
    ]

    let cancelled = false
    async function check() {
      for (const path of candidates) {
        try {
          await readFile(path)
          if (!cancelled) {
            resolvedPath.current = path
            setExists(true)
          }
          return
        } catch {
          // try next
        }
      }
      if (!cancelled) setExists(false)
    }
    check()
    return () => { cancelled = true }
  }, [project, pageName])

  const handleClick = useCallback(async () => {
    if (!resolvedPath.current) return
    try {
      const content = await readFile(resolvedPath.current)
      setSelectedFile(resolvedPath.current)
      setFileContent(content)
      setActiveView("wiki")
    } catch {
      // ignore
    }
  }, [setSelectedFile, setFileContent, setActiveView])

  if (exists === false) {
    return (
      <span className="inline text-muted-foreground" title={`Page not found: ${pageName}`}>
        {children}
      </span>
    )
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-primary underline decoration-primary/30 hover:bg-primary/10 hover:decoration-primary"
      title={`Open wiki page: ${pageName}`}
    >
      <FileText className="inline h-3 w-3" />
      {children}
    </button>
  )
}
