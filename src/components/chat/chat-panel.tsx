import { useRef, useEffect, useCallback, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, Brain, PencilLine, Plus, Trash2, MessageSquare, FileEdit, FileText } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { ChatMessage, StreamingMessage } from "./chat-message"
import { ChatDockControls } from "./chat-dock-controls"
import { setLastQueryPages, useSourceFiles } from "./chat-shared"
import { ChatInput } from "./chat-input"
import { useChatStore, chatMessagesToLLM, type DisplayMessage } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { resolveChapterLengthSpec } from "@/lib/novel/deep-chapter-prompts"
import { streamChat, type ChatMessage as LLMMessage } from "@/lib/llm-client"
import { executeIngestWrites } from "@/lib/ingest"
import { routeTask, buildTaskDirective } from "@/lib/novel/task-router"
import { listDirectory, readFile, writeFile, createDirectory, deleteFile } from "@/commands/fs"
import { searchWiki, tokenizeQuery } from "@/lib/search"
import { detectLastGeneratedChapterNumber, findChapterFileByNumber, getNextChapterNumber, readChapterOutlineTitle, readSelectedChapterNumberForFile, resolveTargetChapterNumberForChat } from "@/lib/novel/chapter-utils"
import { buildQmQuaiSystemPrompt, injectDeAiDirective, loadCustomDeAiSkill } from "@/lib/novel/de-ai-adapter"
import { isProseWritingRequest } from "@/lib/writing/human-writing"
import { cleanGeneratedChapterContentForSave } from "@/lib/novel/chapter-content-cleanup"
import { buildChapterDraftContent } from "@/lib/novel/chapter-draft"
import { normalizePath, getFileName, getRelativePath } from "@/lib/path-utils"
import { getOutputLanguage, buildLanguageReminder } from "@/lib/output-language"
import { isGreeting } from "@/lib/greeting-detector"
import { computeContextBudget } from "@/lib/context-budget"
import { getConversationTabTitle, sortConversationsByUpdatedAt } from "@/lib/workspace-layout"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import {
  createDeepThinkingStreamRenderer,
  formatDeepChapterFailureSummary,
  formatDeepChapterStageOutput,
} from "@/lib/deep-thinking-stream"
import { resolveNovelModel } from "@/lib/novel/model-resolver"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { saveAiChatModel } from "@/lib/project-store"
import {
  buildGoldenThreeChapterDirective,
  detectGoldenThreeChapterRequest,
} from "@/lib/novel/golden-three-chapters"
import { createStreamSessionGuard } from "./stream-session"
import {
  appendContinueUnfinishedDeepChapterContext,
  buildContinueUnfinishedDeepChapterPrompt,
  extractContinueUnfinishedDeepChapterContext,
  stripContinueUnfinishedDeepChapterContext,
  resolveDeepChapterResumeCheckpoint,
  getContinueUnfinishedDeepChapterNotice,
  getUnfinishedDeepChapterProse,
  isFailedDeepChapterMessage,
} from "./chat-resume"
import { getCopyableAssistantContent, extractChapterRewriteContent, extractChapterTitle, splitCreativeBasisNote } from "@/lib/chat-copy-content"
import { buildModelSelectOptions } from "@/components/settings/model-select-input"
import { buildChapterWriteSuccessMessage, resolveChatEditTarget } from "@/lib/novel/chat-edit-mode"
import { buildEditSearchQuery } from "@/lib/novel/chat-edit-mode"
import { backupChapterFile } from "@/lib/novel/chapter-backup"
import { saveNovelConfig } from "@/lib/project-store"
import { ChapterEditConfirmDialog, type ChapterEditConfirmItem } from "./chapter-edit-confirm-dialog"
import { decideChapterSaveStrategy, detectGeneratedTargetChapterNumber } from "@/lib/novel/chapter-save-strategy"
import { normalizeChapterEditFile } from "@/lib/novel/chapter-edit-file"
import { validateChapterEdit, validateChapterWriteBaseline } from "@/lib/novel/chapter-edit-validation"
import {
  resolveChapterWorkflow,
  type ChapterTaskType,
  type ChapterWorkflowMode,
} from "@/lib/novel/chapter-workflow"

function formatDate(timestamp: number): string {
  const d = new Date(timestamp)
  const now = new Date()
  const isToday = d.toDateString() === now.toDateString()
  if (isToday) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" })
}

export function getDeepChapterToggleButtonClass(enabled: boolean): string {
  return enabled
    ? "border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90 hover:text-primary-foreground"
    : "text-muted-foreground hover:text-foreground"
}

function buildModeSummary(taskType: ChapterTaskType, workflow: ChapterWorkflowMode): string {
  const taskLabel = taskType === "edit_chapter" ? "改章节" : "写章节"
  const workflowLabel = workflow === "deep" ? "深度" : "标准"
  return `当前任务：${taskLabel} · ${workflowLabel}处理`
}

function extractGeneratedChapterProse(content: string): { prose: string; rewriteExtracted: string | null } {
  const rewriteExtracted = extractChapterRewriteContent(content)
  const rawContent = isFailedDeepChapterMessage(content)
    ? getUnfinishedDeepChapterProse(content)
    : rewriteExtracted ?? getCopyableAssistantContent(content)
  return { prose: splitCreativeBasisNote(rawContent).prose, rewriteExtracted }
}

function findPreviousUserRequest(messages: DisplayMessage[], assistantMessageId: string): string | undefined {
  const assistantIndex = messages.findIndex((message) => message.id === assistantMessageId)
  const searchRange = assistantIndex >= 0 ? messages.slice(0, assistantIndex) : messages
  const userMessages = [...searchRange].reverse().filter((message) => message.role === "user")
  return userMessages.find((message) => message.content.trim() !== "继续未完成")?.content ?? userMessages[0]?.content
}

async function loadEnabledDismantlingDirective(projectPath: string): Promise<string> {
  void projectPath
  return ""
}

function ConversationTabs() {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const conversations = useChatStore((s) => s.conversations)
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const messages = useChatStore((s) => s.messages)
  const createConversation = useChatStore((s) => s.createConversation)
  const deleteConversation = useChatStore((s) => s.deleteConversation)
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)

  const [hoveredId, setHoveredId] = useState<string | null>(null)

  const sorted = sortConversationsByUpdatedAt(conversations)

  function getMessageCount(convId: string): number {
    return messages.filter((m) => m.conversationId === convId).length
  }

  return (
    <div className="shrink-0 border-b bg-muted/20 px-2 py-2">
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 gap-2 rounded-full"
          onClick={() => createConversation()}
        >
          <Plus className="h-3.5 w-3.5" />
          {t(novelMode ? "novel.chat.newChat" : "chat.newChat")}
        </Button>

        {sorted.length === 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {t(novelMode ? "novel.chat.noConversationsYet" : "chat.noConversationsYet")}
          </span>
        ) : (
          sorted.map((conv) => {
            const isActive = conv.id === activeConversationId
            const msgCount = getMessageCount(conv.id)
            return (
              <button
                key={conv.id}
                type="button"
                className={`group flex shrink-0 items-center gap-2 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                  isActive
                    ? "border-primary/40 bg-background text-foreground shadow-sm"
                    : "border-border bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
                onClick={() => setActiveConversation(conv.id)}
                onMouseEnter={() => setHoveredId(conv.id)}
                onMouseLeave={() => setHoveredId(null)}
                title={conv.title}
              >
                <span className="max-w-[140px] truncate font-medium">
                  {getConversationTabTitle(conv.title, 10)}
                </span>
                <span className="text-[10px] opacity-70">{msgCount}</span>
                <span className="text-[10px] opacity-70">{formatDate(conv.updatedAt)}</span>
                {hoveredId === conv.id && (
                  <span
                    className="rounded p-0.5 text-muted-foreground hover:text-destructive"
                    onClick={(e) => {
                      e.stopPropagation()
                      deleteConversation(conv.id)
                      const proj = useWikiStore.getState().project
                      if (proj) {
                        deleteFile(`${proj.path}/.qmai/chats/${conv.id}.json`).catch(() => {})
                      }
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </span>
                )}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

export function ChatPanel() {
  const { t } = useTranslation()
  useSourceFiles() // Keep source file cache warm
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingContent = useChatStore((s) => s.streamingContent)
  const mode = useChatStore((s) => s.mode)
  const addMessage = useChatStore((s) => s.addMessage)
  const setStreaming = useChatStore((s) => s.setStreaming)
  const setStreamingContent = useChatStore((s) => s.setStreamingContent)
  const appendStreamToken = useChatStore((s) => s.appendStreamToken)
  const finalizeStream = useChatStore((s) => s.finalizeStream)
  const createConversation = useChatStore((s) => s.createConversation)
  const removeLastAssistantMessage = useChatStore((s) => s.removeLastAssistantMessage)
  const maxHistoryMessages = useChatStore((s) => s.maxHistoryMessages)
  // 跨面板预填（章纲面板“去写正文”跳转）：传给 ChatInput 填入后清空
  const pendingInput = useChatStore((s) => s.pendingInput)
  const setPendingInput = useChatStore((s) => s.setPendingInput)
  const consumePendingInput = useCallback(() => setPendingInput(null), [setPendingInput])

  // Derive active messages via selector to re-render on message changes
  const allMessages = useChatStore((s) => s.messages)
  const activeMessages = activeConversationId
    ? allMessages.filter((m) => m.conversationId === activeConversationId)
    : []

  const project = useWikiStore((s) => s.project)
  const novelMode = useWikiStore((s) => s.novelMode)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const setAiChatModel = useWikiStore((s) => s.setAiChatModel)
  const chatEditModeEnabled = useWikiStore((s) => s.chatEditModeEnabled)
  const setChatEditModeEnabled = useWikiStore((s) => s.setChatEditModeEnabled)
  const deepChapterEnabled = useWikiStore((s) => s.novelConfig.deepChapterEnabled)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const selectedFile = useWikiStore((s) => s.selectedFile)

  const abortRef = useRef<AbortController | null>(null)
  const streamSessionGuardRef = useRef(createStreamSessionGuard())
  const activeStreamSessionRef = useRef<number | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const soulDialogResolverRef = useRef<((confirmed: boolean) => void) | null>(null)
  const userScrolledUpRef = useRef(false)
  const lastScrollTopRef = useRef(0)

  const [chapterSaveStatus, setChapterSaveStatus] = useState<string>("")
  const [isSavingChapter, setIsSavingChapter] = useState(false)
  const [reviewingMessageId, setReviewingMessageId] = useState<string | null>(null)
  const [pendingSoulDialog, setPendingSoulDialog] = useState({ open: false, summary: "" })
  const [aiChatModelOptions, setAiChatModelOptions] = useState<string[]>([])
  const [showChapterComposer, setShowChapterComposer] = useState(false)
  const [composerChapterNumber, setComposerChapterNumber] = useState("")
  const [composerChapterTitle, setComposerChapterTitle] = useState("")
  const [composerStoryGoal, setComposerStoryGoal] = useState("")
  const [composerPerspectiveChar, setComposerPerspectiveChar] = useState("")
  const [composerIncludeElements, setComposerIncludeElements] = useState("")
  const [composerExcludeElements, setComposerExcludeElements] = useState("")
  const [composerStyleReq, setComposerStyleReq] = useState("")
  const [composerOutline, setComposerOutline] = useState("")
  const composerOutlineEditRef = useRef(false)
  const lastAutoLoadedChapterRef = useRef<number | null>(null)
  const [composerModificationReq, setComposerModificationReq] = useState("")
  const closeSoulDialog = useCallback((confirmed: boolean) => {
    const resolver = soulDialogResolverRef.current
    soulDialogResolverRef.current = null
    setPendingSoulDialog({ open: false, summary: "" })
    resolver?.(confirmed)
  }, [])

  const requestSoulDialog = useCallback((summary: string) => {
    setPendingSoulDialog({ open: true, summary })
    return new Promise<boolean>((resolve) => {
      soulDialogResolverRef.current = resolve
    })
  }, [])

  // —— 编辑章节写回确认弹窗（避免 AI 直接覆盖正式章节）——
  // payload 是一个或多个章节的"原内容 vs 修改稿"对照
  const chapterEditConfirmResolverRef = useRef<((confirmed: boolean) => void) | null>(null)
  const [pendingChapterEditConfirm, setPendingChapterEditConfirm] = useState<{
    open: boolean
    items: ChapterEditConfirmItem[]
  }>({ open: false, items: [] })

  const closeChapterEditConfirm = useCallback((confirmed: boolean) => {
    const resolver = chapterEditConfirmResolverRef.current
    chapterEditConfirmResolverRef.current = null
    setPendingChapterEditConfirm({ open: false, items: [] })
    resolver?.(confirmed)
  }, [])

  const requestChapterEditConfirm = useCallback((items: ChapterEditConfirmItem[]) => {
    setPendingChapterEditConfirm({ open: true, items })
    return new Promise<boolean>((resolve) => {
      chapterEditConfirmResolverRef.current = resolve
    })
  }, [])

  const handleToggleDeepChapter = useCallback(async (nextValue: boolean) => {
    const nextConfig = { ...novelConfig, deepChapterEnabled: nextValue }
    setNovelConfig({ deepChapterEnabled: nextValue })
    const proj = useWikiStore.getState().project
    if (proj) {
      try {
        await saveNovelConfig(nextConfig, proj.id, proj.path)
      } catch (err) {
        console.error("保存深度思考模式失败：", err)
      }
    }
  }, [novelConfig, setNovelConfig])

  const handleOpenChapterComposer = useCallback(async () => {
    setComposerChapterNumber("")
    setComposerChapterTitle("")
    setComposerStoryGoal("")
    setComposerPerspectiveChar("")
    setComposerIncludeElements("")
    setComposerExcludeElements("")
    setComposerStyleReq("")
    setComposerOutline("")
    setComposerModificationReq("")
    composerOutlineEditRef.current = false
    lastAutoLoadedChapterRef.current = null
    let detectedChapterNumber: number | undefined
    if (selectedFile) {
      try {
        const outNum = await readSelectedChapterNumberForFile(selectedFile)
        if (outNum) {
          detectedChapterNumber = outNum
          setComposerChapterNumber(String(outNum))
        }
      } catch {}
      try {
        const content = await readFile(selectedFile)
        if (content) {
          const titleMatch = content.match(/^title:\s*["']?(.+?)["']?\s*$/m) ?? content.match(/^#\s+(.+)$/m)
          if (titleMatch?.[1]) setComposerChapterTitle(titleMatch[1].trim())
        }
      } catch {}
    }
    if (project) {
      try {
        const { readChapterOutlineContent } = await import("@/lib/novel/context-engine")
        const chapterOutline = detectedChapterNumber
          ? await readChapterOutlineContent(project.path, detectedChapterNumber)
          : ""
        if (chapterOutline.trim()) {
          setComposerOutline(chapterOutline)
          lastAutoLoadedChapterRef.current = detectedChapterNumber ?? null
        }
      } catch {}
    }
    setShowChapterComposer(true)
  }, [project, selectedFile])

  // 章号变化时自动重载对应章纲细纲（仅当用户未手动编辑大纲字段时）
  useEffect(() => {
    if (!showChapterComposer) return
    const parsedChapterNumber = Number.parseInt(composerChapterNumber.trim(), 10)
    if (!Number.isFinite(parsedChapterNumber) || parsedChapterNumber <= 0) {
      if (lastAutoLoadedChapterRef.current !== null) {
        setComposerOutline("")
        lastAutoLoadedChapterRef.current = null
      }
      return
    }
    if (lastAutoLoadedChapterRef.current === parsedChapterNumber) return
    void (async () => {
      try {
        const { readChapterOutlineContent } = await import("@/lib/novel/context-engine")
        const chapterOutline = project
          ? await readChapterOutlineContent(project.path, parsedChapterNumber)
          : ""
        if (!composerOutlineEditRef.current) {
          setComposerOutline(chapterOutline)
        }
        lastAutoLoadedChapterRef.current = parsedChapterNumber
      } catch {}
    })()
  }, [composerChapterNumber, showChapterComposer, project])

  useEffect(() => {
    let cancelled = false
    void fetchLlmModelList(llmConfig)
      .then((result) => {
        if (!cancelled) setAiChatModelOptions(result.models)
      })
      .catch(() => {
        if (!cancelled) setAiChatModelOptions([])
      })
    return () => {
      cancelled = true
    }
  }, [llmConfig])

  const handleSaveAsChapter = useCallback(async (content: string) => {
    if (!project) return
    const pp = normalizePath(project.path)
    setIsSavingChapter(true)
    setChapterSaveStatus("")
    try {
      // 深度改稿失败消息会把「中断前已生成的内容（如分析阶段的修改计划）」附在错误说明里，
      // 这类内容不是章节正文；即使超过 50 字也不能保存，否则会把计划文字写进章节文件。
      if (/以上是中断前已生成的内容/.test(content)) {
        window.alert("这是中断失败的改稿记录，里面是分析/过程内容，不是章节正文，已取消保存。\n\n请点「重新生成」重跑改稿，成功后会提供确认写回入口。")
        setChapterSaveStatus("未保存：这是中断的改稿记录，不是章节正文")
        return
      }
      // 保存与独立重试审稿共用同一正文提取口径，避免标题/创作依据处理漂移。
      const { prose: textForSave, rewriteExtracted } = extractGeneratedChapterProse(content)
      // 提取 AI 给出的章节名称（只认 # 第N章 标题 行,已剥离 <think> 思考块,
      // 不会把"章节人物书"等思考过程带进名称）。preserveLeadingChapterTitle 与
      // 标题提取保持一致:只要检测到了标题,就保留正文里的 # 第N章 标题 行。
      const extractedTitle = extractChapterTitle(textForSave)
      const preserveTitle = rewriteExtracted != null || extractedTitle != null
      const cleanedContent = cleanGeneratedChapterContentForSave(textForSave, {
        preserveLeadingChapterTitle: preserveTitle,
      })
      // 空正文守卫：去掉 frontmatter 与章节标题行后几乎没有文字时，说明 AI 没有产出正文
      //（例如深度生成只返回了“# 第N章 标题”）。此时照常保存只会写入 0 字章节还提示
      // “已更新第N章内容”，误导用户以为正文已生成。直接拒绝保存并给出可操作指引。
      const proseBodyChars = cleanedContent
        .replace(/^---\n[\s\S]*?\n---\n?/, "")
        .replace(/^#{1,6}\s*第\s*\d+\s*章[^\n]*\n?/m, "")
        .replace(/\s+/g, "")
        .length
      if (proseBodyChars < 50) {
        window.alert("生成内容为空或只有章节标题，没有可用正文，已取消保存。\n\n请等 AI 输出完整正文后再点「保存到章节库」；若生成失败或内容过短，请点击「重新生成」，或在设置中更换写作任务模型。")
        setChapterSaveStatus("未保存：生成内容为空或只有章节标题")
        return
      }
      const cleanedHasChapterTitle = /^#{1,6}\s+\S/.test(cleanedContent.trim())
      const selectedChapterNumberRaw = await readSelectedChapterNumberForFile(selectedFile)
      // 优先用「章节写作」面板里用户显式填写的章号；只有没填时才回退到当前选中的章节文件。
      // 否则当 selectedFile 指向细纲/outline 或为空时，readSelectedChapterNumberForFile
      // 返回 undefined，策略会误判为「没有选中章节」而新建下一章（如错误地存到第10章）。
      const composerNum = composerChapterNumber ? Number.parseInt(composerChapterNumber.trim(), 10) : NaN
      const composerExplicit = Number.isFinite(composerNum) && composerNum > 0
      const selectedChapterNumber = (composerExplicit ? composerNum : selectedChapterNumberRaw) ?? null
      const generatedTargetChapterNumber = detectGeneratedTargetChapterNumber(cleanedContent)
      const explicitTargetPath = generatedTargetChapterNumber ? await findChapterFileByNumber(pp, generatedTargetChapterNumber) : null

      // 解析「当前选中的章节文件路径」，用于 direct_overwrite_selected 直接回写。
      // 注意：策略层已不再依赖「选中章节是否已有正文」——
      // 用户场景是「先创建章节占位（可能没有正文）→ 写完后保存到这一章」，
      // 因此只要选中的是一个有效章节（章号 > 0），就回写到这个章节文件，
      // 不再用 body 长度去 gate。
      let selectedChapterPath: string | null = null
      if (selectedChapterNumber != null && selectedChapterNumber > 0) {
        selectedChapterPath = await findChapterFileByNumber(pp, selectedChapterNumber).catch(() => null)
      }

      const strategy = decideChapterSaveStrategy({
        selectedChapterNumber,
        selectedChapterHasBody: false,
        // 用户显式指定章号时，忽略正文里探测到的章号，避免正文里提到别的章号导致新建/跳章。
        generatedTargetChapterNumber: composerExplicit ? null : generatedTargetChapterNumber,
        generatedTargetExists: Boolean(explicitTargetPath),
      })

      const buildDraftContent = (chapterNumber: number) =>
        buildChapterDraftContent({ chapterNumber, cleanedContent, extractedTitle })

      // Bug2-A 修复：保存后显式同步 fileContent，
      // 否则当 saved 路径与当前 selectedFile 相同时 preview-panel 的 selectedFile useEffect 不会触发，
      // 章节 内容框不刷新（必须切到别的章再切回来才会重读）。
      // 与"手动修改章节文字不要乱跳位置"兼容：lastLoadedRef 会比对内容，相同时不重置滚动。
      let savedChapterPath = ""
      let savedChapterContent = ""

      if (strategy.action === "direct_explicit_target_new") {
        const chapterDir = `${pp}/wiki/chapters`
        await createDirectory(chapterDir)
        const chapterPath = `${chapterDir}/chapter-${String(strategy.targetChapterNumber).padStart(3, "0")}.md`
        const draft = buildDraftContent(strategy.targetChapterNumber)
        await writeFile(chapterPath, draft)
        setChapterSaveStatus(`已创建并保存到第${strategy.targetChapterNumber}章`)
        savedChapterPath = chapterPath
        savedChapterContent = draft
        useWikiStore.getState().setSelectedFile(chapterPath)
      } else if (strategy.action === "direct_overwrite_selected") {
        // 用户已经预先建好第 N 章并关联了章纲，深度写作完成后直接回写到该章节文件。
        // 使用已存在的 selectedChapterPath 直接覆盖；不重新生成 frontmatter，
        // 保留原章节文件里用户自定义的标题、created 等元数据。
        const chapterPath = selectedChapterPath ?? `${pp}/wiki/chapters/chapter-${String(strategy.targetChapterNumber).padStart(3, "0")}.md`
        try {
          const original = await readFile(chapterPath).catch(() => "")
          // 保留原 frontmatter，只替换正文部分；若原文件无 frontmatter,则用 buildDraftContent 兜底。
          const frontmatterEnd = original.indexOf("---", 4)
          const hasFrontmatter = original.startsWith("---") && frontmatterEnd > 0
          const merged = hasFrontmatter
            ? cleanedHasChapterTitle
              ? // 整章重写：cleanedContent 已含 `# 第N章 细纲标题`，原样拼接，避免双标题
                `${original.slice(0, frontmatterEnd + 3).trimEnd()}\n\n${cleanedContent}\n`
              : // 局部修改：cleanedContent 无标题，用 frontmatter title 兜底补
                `${original.slice(0, frontmatterEnd + 3).trimEnd()}\n\n# ${(() => {
                  const m = original.slice(0, frontmatterEnd).match(/^title:\s*["']?(.+?)["']?\s*$/m)
                  return m?.[1] ?? `第${strategy.targetChapterNumber}章`
                })()}\n\n${cleanedContent}\n`
            : buildDraftContent(strategy.targetChapterNumber)
          await writeFile(chapterPath, merged)
          setChapterSaveStatus(`已更新第${strategy.targetChapterNumber}章内容`)
          savedChapterPath = chapterPath
          savedChapterContent = merged
          useWikiStore.getState().setSelectedFile(chapterPath)
        } catch {
          // 意外在覆盖中失败时回退到新建下一章
          const nextNum = await getNextChapterNumber(pp)
          const chapterDir = `${pp}/wiki/chapters`
          await createDirectory(chapterDir)
          const fallbackPath = `${chapterDir}/chapter-${String(nextNum).padStart(3, "0")}.md`
          const fallbackDraft = buildDraftContent(nextNum)
          await writeFile(fallbackPath, fallbackDraft)
          setChapterSaveStatus(`已保存为第${nextNum}章草稿`)
          savedChapterPath = fallbackPath
          savedChapterContent = fallbackDraft
          useWikiStore.getState().setSelectedFile(fallbackPath)
        }
      } else {
        const nextNum = await getNextChapterNumber(pp)
        const chapterDir = `${pp}/wiki/chapters`
        await createDirectory(chapterDir)
        const chapterPath = `${chapterDir}/chapter-${String(nextNum).padStart(3, "0")}.md`
        const draft = buildDraftContent(nextNum)
        await writeFile(chapterPath, draft)
        setChapterSaveStatus(`已保存为第${nextNum}章草稿`)
        savedChapterPath = chapterPath
        savedChapterContent = draft
        useWikiStore.getState().setSelectedFile(chapterPath)
      }

      // Bug2-A：如果 saved 路径===当前 selectedFile（同章回写），useEffect 不会触发重读；
      // 显式 setFileContent 让 preview panel 章节内容框即时刷新。
      // selectedFile !== savedChapterPath 时也会触发 preview useEffect 重读，结果应与 savedChapterContent 一致；显式 set 加快首次渲染、避免空白闪烁。
      if (savedChapterPath && savedChapterContent) {
        useWikiStore.getState().setFileContent(savedChapterContent)
      }

      const tree = await listDirectory(pp)
      useWikiStore.getState().setFileTree(tree)
      useWikiStore.getState().bumpDataVersion()
      useWikiStore.getState().setActiveView("wiki")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setChapterSaveStatus(t("chat.saveFailed", { message }))
    } finally {
      setIsSavingChapter(false)
    }
  }, [project, selectedFile, t, composerChapterNumber])

  const handleRetryChapterReview = useCallback(async (assistantMessage: DisplayMessage) => {
    if (!project || reviewingMessageId) return
    const reviewContent = extractGeneratedChapterProse(assistantMessage.content).prose.trim()
    if (reviewContent.replace(/\s+/g, "").length < 50) {
      setChapterSaveStatus("未开始审稿：当前消息没有足够的章节正文。")
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    setReviewingMessageId(assistantMessage.id)
    setChapterSaveStatus("正在重新审稿，正文保持不变。")
    try {
      const [{ reviewChapterWithStatus }, { formatReviewIssueSummary, saveIndependentReviewHistory }] = await Promise.all([
        import("@/lib/novel/review-adapter"),
        import("@/lib/novel/review-result-share"),
      ])
      const chapterNumber = detectGeneratedTargetChapterNumber(reviewContent) ?? undefined
      const result = await reviewChapterWithStatus(
        normalizePath(project.path),
        reviewContent,
        chapterNumber,
        {
          onThinking: (note) => {
            if (note.includes("模型仍在思考") || note.includes("精简硬约束") || note.includes("正在审稿") || note.includes("连接中断") || note.includes("自动重试")) {
              setChapterSaveStatus(note)
            }
          },
        },
        controller.signal,
      )
      const issueSummary = formatReviewIssueSummary(result.status === "completed" ? result.issues : [])
      const blockingIssueCount = issueSummary.blockingIssueCount
      const chapterQuality: import("@/lib/novel/chapter-quality").ChapterQualityStatus = {
        initialReview: result.status,
        finalReview: result.status,
        initialReviewMode: result.status === "completed" && result.mode === "compact" ? "compact" : "full",
        finalReviewMode: result.status === "completed" && result.mode === "compact" ? "compact" : "full",
        requiresManualReview: result.status === "failed" || blockingIssueCount > 0,
        polishCompleted: assistantMessage.chapterQuality?.polishCompleted,
        chapterTitle: assistantMessage.chapterQuality?.chapterTitle,
        ...(result.status === "failed"
          ? {
              initialReviewReason: `独立全文复核未完成：${result.reason}`,
              finalReviewReason: `独立全文复核未完成：${result.reason}；未重跑原润色差异复核。`,
            }
          : {
              initialReviewReason: "以本次独立全文复核更新初审状态。",
              finalReviewReason: "以本次独立全文复核更新终审状态；未重跑原润色差异复核。",
            }),
        blockingIssueCount,
        reviewIssues: result.status === "completed" ? result.issues : [],
        reviewIssueSource: "independent",
      }
      useChatStore.getState().setMessages(
        useChatStore.getState().messages.map((item) => item.id === assistantMessage.id ? { ...item, chapterQuality } : item),
      )
      let historySyncNote = ""
      if (result.status === "completed") {
        try {
          const historySourcePath = chapterNumber
            ? await findChapterFileByNumber(normalizePath(project.path), chapterNumber).catch(() => null)
            : null
          await saveIndependentReviewHistory({
            projectPath: normalizePath(project.path),
            chapterNumber,
            sourcePath: historySourcePath ?? undefined,
            results: result.issues,
          })
          historySyncNote = "；已同步审查中心"
        } catch (error) {
          historySyncNote = `；审查中心历史同步失败（${error instanceof Error ? error.message : String(error)}）`
        }
      }
      setChapterSaveStatus(result.status === "completed"
        ? `独立全文复核完成${result.mode === "compact" ? "（精简硬约束）" : ""}：${issueSummary.text}；已更新初审与终审状态，未重新生成正文，未重跑原润色差异复核${historySyncNote}。`
        : `独立全文复核仍未完成：${result.reason}；未重跑原润色差异复核。`)
    } catch (error) {
      setChapterSaveStatus(`独立全文复核失败：${error instanceof Error ? error.message : String(error)}；未重跑原润色差异复核。`)
    } finally {
      setReviewingMessageId(null)
      abortRef.current = null
    }
  }, [project, reviewingMessageId])

  // Auto-scroll to bottom when messages change or streaming content updates
  // But stop if user manually scrolled up
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    if (!userScrolledUpRef.current) {
      container.scrollTop = container.scrollHeight
      lastScrollTopRef.current = container.scrollTop
    }
  }, [activeMessages, streamingContent])

  // Detect user scroll: if user scrolls up, stop auto-scroll; if at bottom, resume
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    lastScrollTopRef.current = container.scrollTop
    const handleScroll = () => {
      const threshold = 50
      const currentScrollTop = container.scrollTop
      const atBottom = container.scrollHeight - currentScrollTop - container.clientHeight < threshold
      if (currentScrollTop < lastScrollTopRef.current - 1) {
        userScrolledUpRef.current = true
      } else if (atBottom) {
        userScrolledUpRef.current = false
      }
      lastScrollTopRef.current = currentScrollTop
    }
    container.addEventListener("scroll", handleScroll)
    return () => container.removeEventListener("scroll", handleScroll)
  }, [])

  // Reset scroll lock when streaming ends or conversation changes
  useEffect(() => {
    if (!isStreaming) {
      userScrolledUpRef.current = false
    }
  }, [isStreaming])

  useEffect(() => {
    userScrolledUpRef.current = false
  }, [activeConversationId])

  const handleSend = useCallback(
    async (text: string, options?: { taskLabel?: string; taskType?: ChapterTaskType }) => {
      // Auto-create a conversation if none is active
      let convId = useChatStore.getState().activeConversationId
      if (!convId) {
        convId = createConversation()
      }

      addMessage("user", text, { taskLabel: options?.taskLabel })
      setStreaming(true)
      const sessionId = streamSessionGuardRef.current.start()
      activeStreamSessionRef.current = sessionId

      // Build system prompt with wiki context using graph-enhanced retrieval
      const systemMessages: LLMMessage[] = []
      let queryRefs: { title: string; path: string }[] = []
      let messageContextReport: import("@/stores/chat-store").MessageContextReport | undefined
      let finalNovelContextPreamble = ""
      let contextPackBuildFailed = false
      let contextResultMissingTaskGoal = false
      let langReminder: string | undefined
      const taskRoute = novelMode ? routeTask(text) : null
      const pp = project ? normalizePath(project.path) : ""
      // 会话内上次生成的章节号：未保存到章节库时也能正确推进“下一章”
      const lastGeneratedChapterNumber = novelMode && project
        ? detectLastGeneratedChapterNumber(
          useChatStore.getState().getActiveMessages()
            .filter((m) => m.role === "assistant" && !m.discarded)
            .map((m) => m.content),
        )
        : undefined
      const targetChapterNumber = novelMode && project && taskRoute
        ? await resolveTargetChapterNumberForChat({
          projectPath: pp,
          userRequest: text,
          routeIntent: taskRoute.intent,
          routeChapterNumber: taskRoute.chapterNumber,
          selectedFile,
          lastGeneratedChapterNumber,
        })
        : undefined
      const effectiveTaskRoute = taskRoute && targetChapterNumber
        ? {
          ...taskRoute,
          chapterNumber: targetChapterNumber,
          extractedParams: {
            ...taskRoute.extractedParams,
            chapterNumber: String(targetChapterNumber),
          },
        }
        : taskRoute
      const effectiveChatLlmConfig = aiChatModel.trim()
        ? { ...llmConfig, model: aiChatModel.trim() }
        : llmConfig
      const chapterTaskType: ChapterTaskType = options?.taskType
        ?? (chatEditModeEnabled ? "edit_chapter" : "write_chapter")
      const chapterWorkflowMode: ChapterWorkflowMode = deepChapterEnabled ? "deep" : "standard"
      const chapterWorkflow = resolveChapterWorkflow({ taskType: chapterTaskType, workflow: chapterWorkflowMode })
      const shouldUseEditMode = novelMode && (chapterWorkflow === "standard-edit" || chapterWorkflow === "deep-edit")
      const isDeepChapterWrite = novelMode && chapterWorkflow === "deep-write"
      // 小说写作类任务（深度/标准写作、标准/深度编辑）统一使用写作任务的独立模型配置：
      // 此前这些路径直接用对话模型配置（effectiveChatLlmConfig），导致“小说 → 写作模型”独立配置不生效。
      const isNovelProseTask = novelMode && (
        isDeepChapterWrite
        || shouldUseEditMode
        || effectiveTaskRoute?.intent === "write_chapter"
        || effectiveTaskRoute?.intent === "continue_chapter"
        || effectiveTaskRoute?.intent === "rewrite_chapter"
        || effectiveTaskRoute?.intent === "polish_chapter"
      )
      const writingTaskLlmConfig = isNovelProseTask
        ? resolveNovelModel(llmConfig, novelConfig, "writing")
        : effectiveChatLlmConfig
      const shouldUseQmQuaiSkill = isProseWritingRequest(text) || (effectiveTaskRoute != null && (
        effectiveTaskRoute.intent === "write_chapter" ||
        effectiveTaskRoute.intent === "continue_chapter" ||
        effectiveTaskRoute.intent === "rewrite_chapter"
      ))
      const qmQuaiSystemPrompt = shouldUseQmQuaiSkill && !shouldUseEditMode
        ? buildQmQuaiSystemPrompt((await loadCustomDeAiSkill(pp)) || undefined)
        : ""
      const goldenThreeChapter = novelMode
        ? detectGoldenThreeChapterRequest(text, effectiveTaskRoute?.chapterNumber)
        : undefined
      const dismantlingDirective = novelMode && project
        ? await loadEnabledDismantlingDirective(pp).catch(() => "")
        : ""
      if (shouldUseEditMode) {
        const resolvedTarget = resolveChatEditTarget({
          userRequest: text,
          selectedChapterNumber: await readSelectedChapterNumberForFile(selectedFile) ?? null,
        })
        if (!resolvedTarget.ok) {
          finalizeStream(resolvedTarget.message, [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        const chapterPayloads = await Promise.all(
          resolvedTarget.target.chapterNumbers.map(async (chapterNumber) => {
            const chapterPath = await findChapterFileByNumber(pp, chapterNumber)
            if (!chapterPath) {
              return { chapterNumber, chapterPath: null, content: "" }
            }
            const original = await readFile(chapterPath).catch(() => "")
            return { chapterNumber, chapterPath, content: original }
          }),
        )

        if (chapterPayloads.some((item) => !item.chapterPath)) {
          const missing = chapterPayloads.filter((item) => !item.chapterPath).map((item) => item.chapterNumber).join("、")
          finalizeStream(`未找到以下章节，暂时无法执行修改：第${missing}章`, [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        const controller = new AbortController()
        abortRef.current = controller
        type ValidatedEdits =
          | { ok: true; files: { chapterNumber: number; content: string }[]; usedDocuments?: { title: string; path: string }[]; rewriteMode?: boolean }
          | { ok: false; message: string; usedDocuments?: { title: string; path: string }[] }
          | undefined
        let validatedEdits: ValidatedEdits

        // ── Phase R: 收集本次 deep-edit 的参考资料 + 邻章（方案 B） ──
        // 复用 standard-edit 的 Phase 1/2/3 检索流程，让 deep-edit 也能在 UI
        // 底部显示"📎 参考资料"，并把命中页面的内容一并交给 AI。
        // 同时读取目标章节的上一章/下一章作为 adjacentChapters，让 AI 有连续性上下文。
        // A1：不仅记录 {title, path} 用作 UI 展示，还把每页正文按预算拼成 referenceContext，
        //     传给 runDeepChapterEdit，让模型真读到资料页内容（之前只挂展示，模型其实没看到）。
        // A2：检索查询从纯用户原话改为「用户原话 | 抽取关键词」，提升召回相关性。
        let deepEditRefs: { title: string; path: string }[] = []
        let deepEditReferenceContext: string = ""
        let deepAdjacentChapters: { chapterNumber: number; content: string }[] = []
        if (project && pp) {
          // 1) 邻章读取（按章号 -1 / +1 找文件）
          for (const target of chapterPayloads) {
            const n = target.chapterNumber
            for (const offset of [-1, +1]) {
              const adjN = n + offset
              if (adjN <= 0) continue
              if (deepAdjacentChapters.some((c) => c.chapterNumber === adjN)) continue
              if (chapterPayloads.some((c) => c.chapterNumber === adjN)) continue
              try {
                const adjPath = await findChapterFileByNumber(pp, adjN)
                if (!adjPath) continue
                const adjContent = await readFile(adjPath).catch(() => "")
                if (!adjContent.trim()) continue
                const MAX_ADJ = 4000
                const trimmed = adjContent.length > MAX_ADJ
                  ? `${adjContent.slice(0, Math.floor(MAX_ADJ * 0.3))}\n\n[...中段省略...]\n\n${adjContent.slice(-Math.floor(MAX_ADJ * 0.3))}`
                  : adjContent
                deepAdjacentChapters.push({ chapterNumber: adjN, content: trimmed })
              } catch { /* 邻章读不到就跳过 */ }
            }
          }

          // 2) 资料页检索（复用 standard-edit 的 Phase 1/2/3 逻辑）
          try {
            const { pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE } = computeContextBudget(llmConfig.maxContextSize)
            const editSearchQuery = buildEditSearchQuery(text)
            const searchResults = await searchWiki(pp, editSearchQuery, {
              rerank: true,
              topK: 10,
              rerankPurpose: "用于改章节时挑选最值得注入上下文的知识页面。",
            })
            const topSearchResults = searchResults.slice(0, 10)

            const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
            const dataVersion = useWikiStore.getState().dataVersion
            const graph = await buildRetrievalGraph(pp, dataVersion)
            const searchHitPaths = new Set(topSearchResults.map((r) => r.path))
            const expandedIds = new Set<string>()
            const graphExpansions: { title: string; path: string; relevance: number }[] = []
            for (const result of topSearchResults) {
              const fileName = getFileName(result.path)
              const nodeId = fileName.replace(/\.md$/, "")
              const related = getRelatedNodes(nodeId, graph, 3)
              for (const { node, relevance } of related) {
                if (relevance < 2.0) continue
                if (searchHitPaths.has(node.path)) continue
                if (expandedIds.has(node.id)) continue
                expandedIds.add(node.id)
                graphExpansions.push({ title: node.title, path: node.path, relevance })
              }
            }
            graphExpansions.sort((a, b) => b.relevance - a.relevance)

            // A1：吸收预算限制到单独预算（≤ PAGE_BUDGET 的 40%）作为
            //     referenceContext，避免挤占章节正文 prompt 空间。
            const REF_CONTEXT_BUDGET = Math.max(2048, Math.floor(PAGE_BUDGET * 0.4))
            let refUsedChars = 0
            const refSections: string[] = []
            let usedChars = 0
            const tryCollect = async (title: string, filePath: string): Promise<void> => {
              if (usedChars >= PAGE_BUDGET) return
              try {
                const raw = await readFile(filePath)
                const truncated = raw.length > MAX_PAGE_SIZE
                  ? raw.slice(0, MAX_PAGE_SIZE) + "\n\n[...truncated...]"
                  : raw
                if (usedChars + truncated.length > PAGE_BUDGET) return
                usedChars += truncated.length
                deepEditRefs.push({ title, path: getRelativePath(filePath, pp) })
                // A1：累加到 referenceContext（独立预算），格式：## 标题
                if (refUsedChars < REF_CONTEXT_BUDGET) {
                  const remaining = REF_CONTEXT_BUDGET - refUsedChars
                  const body = truncated.length <= remaining
                    ? truncated
                    : `${truncated.slice(0, remaining - 16)}\n[...truncated...]`
                  refSections.push(`## ${title}\n${body}`)
                  refUsedChars += body.length
                }
              } catch { /* 文件不存在则跳过 */ }
            }
            for (const r of topSearchResults.filter((r) => r.titleMatch)) await tryCollect(r.title, r.path)
            for (const r of topSearchResults.filter((r) => !r.titleMatch)) await tryCollect(r.title, r.path)
            for (const exp of graphExpansions) await tryCollect(exp.title, exp.path)
            if (deepEditRefs.length === 0) {
              await tryCollect("Overview", `${pp}/wiki/overview.md`)
            }
            deepEditReferenceContext = refSections.join("\n\n")
          } catch (err) {
            console.warn("[deep-edit-refs] 收集参考资料失败：", err)
          }
        }

        if (chapterWorkflow === "deep-edit") {
          // 清除上一次保存留下的「已更新第N章内容」，避免本次改稿失败时用户误以为已写回
          setChapterSaveStatus("")
          // 透明化阶段：分析阶段 / 补丁阶段；每个阶段都有 start / token / reasoning / end / timeout / error / retry 实时回传，
          // 让用户不再面对"卡 20 分钟后失败"的黑盒。renderer 负责把思考块和正文统一渲染为流式内容。
          const deepEdit = await import("@/lib/novel/deep-chapter-edit")
          const { createDeepThinkingStreamRenderer, formatDeepChapterStageOutput } =
            await import("@/lib/deep-thinking-stream")
          type DeepEditDeps = NonNullable<Parameters<typeof deepEdit.runDeepChapterEdit>[2]>
          type StageStatus = DeepEditDeps extends { onStage?: (status: infer S) => void } ? S : never
          const renderer = createDeepThinkingStreamRenderer()
          let currentReasoningBlock = ""

          // 每个阶段最终保留的横幅（start/end/timeout/error/retry 中最后一次的 detail）
          const stageLastChunk: Record<string, string> = {
            analysis: formatDeepChapterStageOutput("分析阶段·start", "开始分析修改要求…"),
          }
          const stagePhaseTitle: Record<string, string> = {
            analysis: "分析阶段",
            patch: "补丁阶段",
          }

          // 渲染顺序：阶段横幅 → 当前推理块 → 正文；
          // 用 setStreamingContent 写回 chat store，UI 立即更新。
          const render = () => {
            const banners = Object.values(stageLastChunk).filter(Boolean).join("\n\n")
            const thinkingContent = banners + (currentReasoningBlock ? `\n\n${currentReasoningBlock}` : "")
            setStreamingContent(renderer.updateThinking(thinkingContent))
          }

          const pushStageBanner = (status: StageStatus) => {
            const phase = stagePhaseTitle[status.stage] ?? status.stage
            const detail = status.detail?.trim()
            if (!detail) return
            const title = `${phase}·${status.event}`
            stageLastChunk[status.stage] = formatDeepChapterStageOutput(title, detail)
            render()
          }

          setStreamingContent(renderer.updateThinking(stageLastChunk.analysis))

          try {
            const chapterTitles = await Promise.all(
              chapterPayloads.map((item) => readChapterOutlineTitle(pp, item.chapterNumber)),
            )
            const result = await deepEdit.runDeepChapterEdit({
              userRequest: text,
              chapters: chapterPayloads.map((item, index) => ({
                chapterNumber: item.chapterNumber,
                content: item.content,
                title: chapterTitles[index],
              })),
              llmConfig: writingTaskLlmConfig,
              adjacentChapters: deepAdjacentChapters,
              usedDocuments: deepEditRefs,
              referenceContext: deepEditReferenceContext,
              customWritingSkill: (await loadCustomDeAiSkill(pp)) || undefined,
            }, controller.signal, {
              streamChat,
              onStage: (status) => {
                if (status.event === "start" || status.event === "end" || status.event === "timeout" || status.event === "error" || status.event === "retry" || status.event === "progress") {
                  pushStageBanner(status)
                }
                if (status.event === "end") {
                  currentReasoningBlock = ""
                  render()
                }
              },
              onReasoningToken: (token) => {
                // 推理 token 实时累积到当前思考块；end 时清空。这里不直接 appendFinal，
                // 而是把"当前推理块"作为单独 thinking-block 跟在阶段横幅后面，
                // 阶段 end 时清除，避免下一阶段又重复出现。
                currentReasoningBlock += token
                render()
              },
              onToken: (token) => {
                renderer.appendFinal(token)
                render()
              },
            })
            validatedEdits = {
              ok: true,
              files: result.chapters,
              usedDocuments: result.usedDocuments,
              rewriteMode: result.rewriteMode,
            }
          } catch (error) {
            // 层2 修复：保留 streaming 期间已渲染到 renderer 的所有内容（thinking 块 + final token）。
            // 旧版直接 `message: error.message` +  line 972 的 finalizeStream(message) 会把
            // 已通过 onToken→appendFinal→render→setStreamingContent 显示给用户的成果整段覆盖掉，
            // 用户看到的就是一行冰冷的报错，前面 AI 的输出成果被"吞掉"。
            // 现在把已渲染内容拼到错误说明前，让用户既看得到失败原因，也看得到失败前的产出。
            const alreadyRendered = renderer.getContent().trim()
            const failureReason = error instanceof Error ? error.message : String(error)
            validatedEdits = {
              ok: false,
              message: alreadyRendered
                ? `${alreadyRendered}\n\n---\n\n⚠️ ${failureReason}\n\n（以上是中断前已生成的内容，供你参考。）`
                : failureReason,
              usedDocuments: deepEditRefs,
            }
          }
        } else {
          // 改章节 + 标准 = 普通对话流（带完整上下文增强）：
          // 用户在对话框指明要改的局部，AI 仅在聊天回复窗口输出修改后的片段，
          // 不解析成结构化修改稿、不写回编辑文件、不弹确认弹窗。
          // 复用写章节+标准的检索流程（Phase 1/2/3），把命中的资料页作为
          // queryRefs 传给 finalizeStream，让聊天界面下方显示"参考资料"标签
          // 可以点开查看 AI 实际读了哪些资料。
          let contextPackPrompt = ""
          let editRefs: { title: string; path: string }[] = []
          const editReferencePages: string[] = []
          let editQmQuaiPrompt = ""
          let editContextBuildFailed = false
          let editReferenceCollectionFailed = false
          // 上下文预算（章节原文截断 + 检索页面吸收共用）。提前到外面声明，
          // 供下方 editPrompt 章节原文裁剪 和 检索流程 pageBudget 吸收共用。
          const { pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE } = computeContextBudget(llmConfig.maxContextSize)
          if (project && pp) {
            try {
              const { buildContextPack } = await import("@/lib/novel/context-engine")
              const primaryChapNum = resolvedTarget.target.chapterNumbers[0]
              const contextPack = await buildContextPack(pp, text, primaryChapNum).catch(() => {
                editContextBuildFailed = true
                return null
              })
              if (contextPack) {
                const { contextPackToPromptWithReport } = await import("@/lib/novel/context-engine")
                const contextResult = contextPackToPromptWithReport(contextPack)
                contextPackPrompt = contextResult.prompt
                const customDeAiSkill = await loadCustomDeAiSkill(pp).catch(() => "")
                editQmQuaiPrompt = buildQmQuaiSystemPrompt(customDeAiSkill || undefined)
                messageContextReport = {
                  title: "本轮改章节材料",
                  items: [
                    ...contextResult.items.map((item) => ({ title: item.title, status: item.status, chars: item.chars })),
                    { title: "Human Writing 写作风格规则", status: "style", chars: 0, detail: "常驻 Human Writing 规则已包含在改章节 prompt 中" },
                    { title: "QM-QUAI 项目写作规则", status: editQmQuaiPrompt ? "injected" : "not-injected", chars: editQmQuaiPrompt.length, detail: editQmQuaiPrompt ? "已包含在改章节 prompt 中" : "未加载项目级 QM-QUAI 规则" },
                    ...(contextPack.outline.trim() ? [{ title: "大纲及章纲", status: "injected" as const, chars: contextPack.outline.length }] : [{ title: "大纲及章纲", status: "missing" as const, chars: 0 }]),
                    ...(editContextBuildFailed ? [{ title: "上下文包构建", status: "failed" as const, chars: 0, detail: "上下文读取失败" }] : []),
                  ],
                  humanWritingEnabled: true,
                  promptChars: editQmQuaiPrompt.length + contextResult.prompt.length,
                }
              }
            } catch {}

            // 检索流程：与 constructChatRequest 的 Phase 1/2/3 对齐，
            // 仅收集命中页面清单（不构造 systemMessages，不重复 buildContextPack）
            try {
              const dataVersion = useWikiStore.getState().dataVersion

              // Phase 1: 检索 Top10（standard-edit 不改 query，保持与现有 spec 断言一致）
              const searchResults = await searchWiki(pp, text, {
                rerank: true,
                topK: 10,
                rerankPurpose: "用于改章节时挑选最值得注入上下文的知识页面。",
              })
              const topSearchResults = searchResults.slice(0, 10)

              // Phase 2: 图谱 1 跳扩展
              const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
              const graph = await buildRetrievalGraph(pp, dataVersion)
              const searchHitPaths = new Set(topSearchResults.map((r) => r.path))
              const expandedIds = new Set<string>()
              const graphExpansions: { title: string; path: string; relevance: number }[] = []
              for (const result of topSearchResults) {
                const fileName = getFileName(result.path)
                const nodeId = fileName.replace(/\.md$/, "")
                const related = getRelatedNodes(nodeId, graph, 3)
                for (const { node, relevance } of related) {
                  if (relevance < 2.0) continue
                  if (searchHitPaths.has(node.path)) continue
                  if (expandedIds.has(node.id)) continue
                  expandedIds.add(node.id)
                  graphExpansions.push({ title: node.title, path: node.path, relevance })
                }
              }
              graphExpansions.sort((a, b) => b.relevance - a.relevance)

              // Phase 3: 按预算顺序吸收页面，仅记录 {title, path}
              let usedChars = 0
              const tryCollect = async (title: string, filePath: string): Promise<void> => {
                if (usedChars >= PAGE_BUDGET) return
                try {
                  const raw = await readFile(filePath)
                  const truncated = raw.length > MAX_PAGE_SIZE
                    ? raw.slice(0, MAX_PAGE_SIZE) + "\n\n[...truncated...]"
                    : raw
                  if (usedChars + truncated.length > PAGE_BUDGET) return
                  usedChars += truncated.length
                  editRefs.push({ title, path: getRelativePath(filePath, pp) })
                  editReferencePages.push(`## ${title}\n${truncated}`)
                } catch { /* 文件不存在则跳过 */ }
              }
              // P0 标题命中 → P1 内容命中 → P2 图普扩展 → P3 Overview 兜底
              for (const r of topSearchResults.filter((r) => r.titleMatch)) {
                await tryCollect(r.title, r.path)
              }
              for (const r of topSearchResults.filter((r) => !r.titleMatch)) {
                await tryCollect(r.title, r.path)
              }
              for (const exp of graphExpansions) {
                await tryCollect(exp.title, exp.path)
              }
              if (editRefs.length === 0) {
                await tryCollect("Overview", `${pp}/wiki/overview.md`)
              }
            } catch (err) {
              editReferenceCollectionFailed = true
              console.warn("[edit-chapter-refs] 收集参考资料失败：", err)
            }
          }

          const editPrompt = [
            editQmQuaiPrompt,
            contextPackPrompt ? `【项目背景与参考资料】\n${contextPackPrompt}\n` : "",
            editReferencePages.length ? `【本次检索的参考资料正文】\n${editReferencePages.join("\n\n")}` : "",
            "你正在协助用户修改小说章节。",
            "请基于用户指定的修改内容、参考资料和参考原文，只输出用户要求修改的那部分修改后的文字，不要整章重写。",
            "不要输出未要求修改的段落。",
            "请直接定位到需要修改的段落并输出修改后的文字，不要在大脑里逐字比对整章原文，不要输出推理过程。",
            "",
            `用户要求：${text}`,
            "",
            "作为参考，以下是相关章节原文（过长章节已按尾部截断，仅保留结尾片段以匹配上下文预算）：",
            ...(() => {
              // 按 computeContextBudget 控制 chapter 原文总长度，避免注入超长上下文
              // 导致思考型模型（DeepSeek-R1 / QwQ / GLM-Zero 等）CoT 失控卡死。
              // 给原文预留 PAGE_BUDGET 的 50%（其余留给 contextPack + 参考资料）。
              const chapterBudget = Math.max(2048, Math.floor(PAGE_BUDGET * 0.5))
              const perChapter = Math.max(1024, Math.floor(chapterBudget / chapterPayloads.length))
              return chapterPayloads.map((item) => {
                const original = item.content ?? ""
                if (original.length <= perChapter) {
                  return `【第${item.chapterNumber}章原文】\n${original}`
                }
                // 优先保留结尾（修改常涉及章节后段），开头仅保留一小段作为场景上下文
                const head = Math.floor(perChapter * 0.2)
                const tail = perChapter - head - 200 /* 截断标记预留 */
                return `【第${item.chapterNumber}章原文·已截断】\n${original.slice(0, head)}\n\n[...章节中段已省略以节省上下文预算，请基于上方资料/章纲补全语义...]\n\n${original.slice(-tail)}`
              })
            })(),
          ].filter(Boolean).join("\n")
          if (!messageContextReport) {
            messageContextReport = {
              title: "本轮改章节材料",
              items: [],
            }
          }
          {
            const chapterBudget = Math.max(2048, Math.floor(PAGE_BUDGET * 0.5))
            const perChapter = Math.max(1024, Math.floor(chapterBudget / chapterPayloads.length))
            const chapterTruncated = chapterPayloads.some((item) => (item.content?.length ?? 0) > perChapter)
            const finalReportItems = messageContextReport?.items.filter((item) => item.title !== "章节检索页面") ?? []
            if (editContextBuildFailed && !finalReportItems.some((item) => item.title === "上下文包构建")) {
              finalReportItems.push({ title: "上下文包构建", status: "failed", chars: 0, detail: "上下文读取失败，未注入上下文包" })
            }
            messageContextReport = {
              title: "本轮改章节材料",
              items: [
                ...finalReportItems,
                { title: "章节检索页面", status: editReferencePages.length ? "injected" : "missing", chars: editReferencePages.join("\n\n").length, detail: `${editRefs.length} 篇实际注入；页面预算 ${PAGE_BUDGET} 字` },
                ...(editReferenceCollectionFailed ? [{ title: "章节检索流程", status: "failed" as const, chars: 0, detail: "检索或页面收集失败" }] : []),
                { title: "目标章节原文", status: chapterTruncated ? "truncated" : "injected", chars: chapterPayloads.reduce((sum, item) => sum + Math.min(item.content?.length ?? 0, perChapter), 0), detail: chapterTruncated ? `按每章 ${perChapter} 字预算保留头尾，中段省略` : undefined },
              ],
              humanWritingEnabled: true,
              promptChars: editPrompt.length,
            }
          }

          let accumulated = ""
          let editError: Error | null = null

          await streamChat(
            writingTaskLlmConfig,
            [{ role: "user", content: editPrompt }],
            {
              onToken: (token) => {
                if (!streamSessionGuardRef.current.isActive(sessionId)) return
                accumulated += token
                appendStreamToken(token)
              },
              onDone: () => {},
              onError: (error) => {
                editError = error
              },
            },
            controller.signal,
            { reasoning: resolveUserVisibleReasoning(writingTaskLlmConfig.reasoning) },
          )

          streamSessionGuardRef.current.finish(sessionId, () => {
            finalizeStream(
              editError
                ? `修改失败：${String(editError)}`
                : (accumulated || "未生成修改内容。"),
              editRefs,
            )
            activeStreamSessionRef.current = null
          })
          return
        }

        if (!validatedEdits || !validatedEdits.ok) {
          setChapterSaveStatus("改稿未完成，未写回任何章节")
          finalizeStream(validatedEdits ? validatedEdits.message : "未获取到修改结果。", validatedEdits?.usedDocuments ?? [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        // ── 整章重写降级：把重写稿作为聊天回复显示，用户手动确认后才保存 ──
        // 当 patch 阶段无法用 SEARCH/REPLACE 精确定位原文（模型输出整章重写）时，
        // 不走 patch 写回 + 确认弹窗流程，而是把重写稿显示在聊天回复中，
        // 用户阅读后点击"保存为章节"按钮手动保存（走已有 handleSaveAsChapter 逻辑）。
        //
        // 注意：引导语用 HTML 注释包起来，这样 getCopyableAssistantContent 的
        // stripHiddenAssistantBlocks 会剥掉它，只留下含 `# 第N章 标题` 的纯章节
        // 正文给 cleanGeneratedChapterContentForSave，再由后者通过
        // preserveLeadingChapterTitle 信号保留细纲标题。
        if (validatedEdits.rewriteMode) {
          const rewriteContent = validatedEdits.files[0]?.content ?? ""
          const rewriteChapterNumber = validatedEdits.files[0]?.chapterNumber
          const rewriteMessage = rewriteContent
            ? `第${rewriteChapterNumber ?? ""}章修改已完成，以下是修改后的完整正文，请阅读确认后点击下方"保存为章节"按钮写入（未自动写回，原章节未改动）：\n\n${rewriteContent}`
            : "未返回有效的完整章节内容。"
          finalizeStream(rewriteMessage, validatedEdits.usedDocuments ?? [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        // —— 阶段 A：先规范化每个章节的修改稿并计算行数差，不写盘 ——
        const plannedWrites: {
          chapterNumber: number
          chapterPath: string
          originalContent: string
          modifiedContent: string
          addedLines: number
          removedLines: number
        }[] = []
        const chaptersToPlan = chapterWorkflow === "deep-edit"
          ? chapterPayloads.filter((chapter) => (
            validatedEdits.files.some((edit) => edit.chapterNumber === chapter.chapterNumber)
          ))
          : chapterPayloads
        for (const chapter of chaptersToPlan) {
          if (!chapter.chapterPath) continue
          const rawResult = validatedEdits.files.find((item) => item.chapterNumber === chapter.chapterNumber)?.content
          if (!rawResult) {
            finalizeStream(`第${chapter.chapterNumber}章缺少修改结果，已停止写回。`, [])
            setStreaming(false)
            activeStreamSessionRef.current = null
            return
          }
          const normalizedResult = normalizeChapterEditFile({
            targetChapterNumber: chapter.chapterNumber,
            content: rawResult,
            originalContent: chapter.content,
          })
          if (!normalizedResult.ok) {
            finalizeStream(normalizedResult.message, [])
            setStreaming(false)
            activeStreamSessionRef.current = null
            return
          }
          const validation = validateChapterEdit({
            chapterNumber: chapter.chapterNumber,
            originalContent: chapter.content,
            modifiedContent: normalizedResult.content,
          })
          if (!validation.ok) {
            finalizeStream(validation.message, [])
            setStreaming(false)
            activeStreamSessionRef.current = null
            return
          }
          plannedWrites.push({
            chapterNumber: chapter.chapterNumber,
            chapterPath: chapter.chapterPath,
            originalContent: chapter.content,
            modifiedContent: normalizedResult.content,
            addedLines: validation.addedLines,
            removedLines: validation.removedLines,
          })
        }

        if (plannedWrites.length === 0) {
          finalizeStream("深度编辑未生成可写回的章节修改，已停止写回。", [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        // —— 阶段 B：用户确认后，才执行备份 + 写盘 ——
        const confirmed = await requestChapterEditConfirm(
          plannedWrites.map((item) => ({
            chapterNumber: item.chapterNumber,
            originalContent: item.originalContent,
            modifiedContent: item.modifiedContent,
            addedLines: item.addedLines,
            removedLines: item.removedLines,
          })),
        )
        if (!confirmed) {
          finalizeStream("已取消写回，原章节未改动。", [])
          setStreaming(false)
          activeStreamSessionRef.current = null
          return
        }

        const currentChapterContents = await Promise.all(
          plannedWrites.map(async (item) => ({
            ...item,
            currentContent: await readFile(item.chapterPath).catch(() => ""),
          })),
        )
        if (resolvedTarget.ok && !chapterPayloads.some((item) => !item.chapterPath)) {
          messageContextReport = { title: "本轮改章节材料", items: [] }
        }
        // 2026-11-21 修复（草稿态"确认写回"无效）：
        // 旧逻辑把"确认时重读的磁盘内容"与"生成时读到的原文"做严格比对，不一致就直接中止写回。
        // 但草稿章节在用户查看确认弹窗期间，会被编辑器自动 flush 规范化（补 frontmatter、加缩进、
        // 迁移到规范路径），必然造成假不一致——于是高亮正常、点了确认，正文却没被替换。
        // 产品要求：无论原文是草稿还是正式章节，确认写回后都要覆盖原文。因此这里把基线差异
        // 降级为"软提示"（仅记录、仍继续写回），并用覆盖前的磁盘真实内容做备份，保证可恢复。
        const changedDuringConfirm: number[] = []
        for (const item of currentChapterContents) {
          const baseline = validateChapterWriteBaseline({
            chapterNumber: item.chapterNumber,
            expectedContent: item.originalContent,
            currentContent: item.currentContent,
          })
          if (!baseline.ok) changedDuringConfirm.push(item.chapterNumber)
        }

        const resolvedWritePaths = new Map<number, string>()
        for (const item of currentChapterContents) {
          await backupChapterFile({
            projectPath: pp,
            chapterPath: item.chapterPath,
            chapterNumber: item.chapterNumber,
            // 备份覆盖前磁盘上的真实内容（草稿可能已被编辑器规范化改动过），读不到时回退到生成时原文
            content: item.currentContent || item.originalContent,
          })
          // 按章号重新定位当前真实路径：草稿章节在确认期间可能被编辑器规范化迁移到新路径、
          // 旧路径被删除。若仍写旧路径，改写内容就写到失效文件上，用户看到的正文不会变化。
          const livePath = await findChapterFileByNumber(pp, item.chapterNumber).catch(() => null)
          const targetPath = livePath ?? item.chapterPath
          resolvedWritePaths.set(item.chapterNumber, targetPath)
          await writeFile(targetPath, item.modifiedContent)
        }

        const tree = await listDirectory(pp)
        useWikiStore.getState().setFileTree(tree)
        useWikiStore.getState().bumpDataVersion()
        // 写回后通知预览面板从磁盘重载当前章节：若写回目标正是当前选中文件，
        // setSelectedFile(同路径) 不会触发重载，编辑器内存滞留旧内容——用户看到的
        // 就是旧文，且后续 flush/re-emit 还可能用旧内存覆盖新文件（用户实测）。
        useWikiStore.getState().bumpChapterFileReload()
        const firstTargetPath = chapterPayloads[0]
          ? resolvedWritePaths.get(chapterPayloads[0].chapterNumber) ?? chapterPayloads[0].chapterPath
          : null
        if (firstTargetPath) {
          useWikiStore.getState().setSelectedFile(firstTargetPath)
        }
        const driftNote = changedDuringConfirm.length > 0
          ? `（第${changedDuringConfirm.join("、")}章正文在确认期间有变化，已按改写内容覆盖，覆盖前内容已备份）`
          : ""
        finalizeStream(
          buildChapterWriteSuccessMessage({
            mode: resolvedTarget.target.mode,
            chapterNumbers: resolvedTarget.target.chapterNumbers,
            writes: plannedWrites,
            driftNote,
          }),
          validatedEdits?.usedDocuments ?? [],
        )
        setStreaming(false)
        activeStreamSessionRef.current = null
        return
      }
      if (novelMode && project && chapterWorkflow === "deep-write") {
        const { runDeepChapterGeneration } = await import("@/lib/novel/deep-chapter-generation")
        const controller = new AbortController()
        abortRef.current = controller
        const deepStream = createDeepThinkingStreamRenderer()
        const deepCustomDeAiSkill = (await loadCustomDeAiSkill(pp).catch(() => "")) || ""
        const deepQmQuaiPrompt = buildQmQuaiSystemPrompt(deepCustomDeAiSkill || undefined)
        let accumulated = ""
        const completedStageTitles: string[] = []
        let latestCheckpoint: import("@/lib/novel/deep-chapter-generation").DeepChapterGenerationResumeCheckpoint | undefined
        let previousAnalysisReport = { injected: false, detail: "未启动：尚未返回前情分析状态。" }
        const appendThinkingBlock = (content: string) => {
          if (!streamSessionGuardRef.current.isActive(sessionId)) return
          accumulated = deepStream.updateThinking(content)
          setStreamingContent(accumulated)
        }

        try {
          const deepResult = await runDeepChapterGeneration(
            {
              projectPath: pp,
              userRequest: text,
              chapterNumber: effectiveTaskRoute?.chapterNumber,
              goldenThreeChapter: goldenThreeChapter?.enabled ? goldenThreeChapter : undefined,
              dismantlingReferenceDirective: dismantlingDirective,
              llmConfig: writingTaskLlmConfig,
            },
            {
              onThinking: appendThinkingBlock,
              onStageOutput: (_stage, title, content) => {
                if (!streamSessionGuardRef.current.isActive(sessionId)) return
                completedStageTitles.push(title)
                accumulated = deepStream.updateThinking(formatDeepChapterStageOutput(title, content))
                setStreamingContent(accumulated)
              },
              onFinalContent: (content) => {
                if (!streamSessionGuardRef.current.isActive(sessionId)) return
                accumulated = deepStream.appendFinal(content)
                setStreamingContent(accumulated)
              },
              onCheckpoint: (checkpoint) => {
                latestCheckpoint = checkpoint
              },
              onPreviousChaptersAnalysisStatus: (status) => {
                previousAnalysisReport = status
              },
              onContextReport: (contextResult) => {
                const items: import("@/stores/chat-store").MessageContextReportItem[] = contextResult.items.map((item) => ({
                  title: item.title,
                  status: item.status,
                  chars: item.chars,
                  detail: item.status === "not-injected" ? "上下文预算不足，未进入阶段 prompt" : item.status === "truncated" ? "资料源内容在加载阶段已裁剪" : undefined,
                }))
                if (contextResult.taskGoalMissing) items.push({ title: "当前章节目标/章纲", status: "missing", chars: 0 })
                items.push(
                  { title: "前情分析", status: previousAnalysisReport.injected ? "injected" : "not-injected", chars: 0, detail: previousAnalysisReport.detail },
                  { title: "拆文参考规则", status: contextResult.prompt.includes(dismantlingDirective) && Boolean(dismantlingDirective) ? "injected" : "not-injected", chars: contextResult.prompt.includes(dismantlingDirective) && dismantlingDirective ? dismantlingDirective.length : 0, detail: contextResult.prompt.includes(dismantlingDirective) && dismantlingDirective ? "已并入阶段 context prompt" : "未启用：当前版本未加载拆文参考规则" },
                  { title: "QM-QUAI 项目写作规则", status: deepCustomDeAiSkill ? "injected" : "not-injected", chars: deepCustomDeAiSkill.length, detail: deepCustomDeAiSkill ? "已传入生成器并并入正文阶段" : "未配置：项目级 QM-QUAI 规则文件未创建或为空" },
                  { title: "Human Writing 写作风格规则", status: "style", chars: deepQmQuaiPrompt.length - deepCustomDeAiSkill.length, detail: "深度章节正文阶段的常驻写作规则；项目规则独立列示" },
                )
                messageContextReport = { title: "本轮深度写章节材料", items, humanWritingEnabled: true, promptChars: contextResult.prompt.length }
              },
            },
            undefined,
            controller.signal,
          )
          streamSessionGuardRef.current.finish(sessionId, () => {
            finalizeStream(accumulated, [], messageContextReport, deepResult.qualityStatus)
            activeStreamSessionRef.current = null
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const existing = deepStream.getContent()
          if (controller.signal.aborted || message === "已停止生成") {
            streamSessionGuardRef.current.finish(sessionId, () => {
              finalizeStream(`${existing ? `${existing}\n\n` : ""}已停止生成。`, [], messageContextReport)
              activeStreamSessionRef.current = null
            })
          } else {
            streamSessionGuardRef.current.finish(sessionId, () => {
              const stageSummary = formatDeepChapterFailureSummary(completedStageTitles)
              const visibleFailure = `${existing ? `${existing}\n\n` : ""}${stageSummary}\n\n出错：深度生成章节失败：${message}`
              finalizeStream(
                appendContinueUnfinishedDeepChapterContext(visibleFailure, {
                  originalRequest: text,
                  resumeContext: visibleFailure,
                  rootResumeContext: visibleFailure,
                  checkpoint: latestCheckpoint,
                }),
                undefined,
                messageContextReport,
              )
              activeStreamSessionRef.current = null
            })
          }
        } finally {
          if (activeStreamSessionRef.current === sessionId) {
            activeStreamSessionRef.current = null
          }
          if (abortRef.current === controller) {
            abortRef.current = null
          }
        }
        return
      }
      // Pure greetings ("hi", "你好", "嗨") don't warrant running the whole
      // retrieval pipeline — it's slow, costs context, and drags in random
      // wiki pages the user clearly didn't ask about. Short-circuit with a
      // minimal system prompt and let the model reply conversationally.
      const greetingOnly = isGreeting(text)
      if (project && greetingOnly) {
        const outLang = getOutputLanguage(text)
        systemMessages.push({
          role: "system",
          content: [
            `你是项目「${project.name}」的资料库问答助手。`,
            "用户只是打了一个招呼，请用一两句话自然简短地回应。",
            "不要编造资料库内容，也不要假装已经检索过页面。如果用户想查询资料，请引导用户提出一个具体问题。",
            "",
            `请使用 ${outLang} 回复。`,
          ].join("\n"),
        })
        // Skip retrieval; queryRefs stays empty so no "Sources" chip is shown.
      } else if (project) {
        const pp = normalizePath(project.path)
        const dataVersion = useWikiStore.getState().dataVersion

        // ── Budget allocation (see context-budget.ts) ─────────
        // Page budget scales with the LLM's context window; we now
        // also reserve ~15% as headroom for the response so the
        // model isn't truncated mid-sentence on a packed prompt.
        const {
          indexBudget: INDEX_BUDGET,
          pageBudget: PAGE_BUDGET,
          maxPageSize: MAX_PAGE_SIZE,
        } = computeContextBudget(llmConfig.maxContextSize)

        const [rawIndex, purpose] = await Promise.all([
          readFile(`${pp}/wiki/index.md`).catch(() => ""),
          readFile(`${pp}/purpose.md`).catch(() => ""),
        ])

        // ── Phase 1: Tokenized search → top 10 ────────────────
        const searchResults = await searchWiki(pp, text, {
          rerank: true,
          topK: 10,
          rerankPurpose: "用于聊天问答时挑选最值得注入上下文的知识页面。",
        })
        const topSearchResults = searchResults.slice(0, 10)

        // ── Trim index by relevance if over budget ─────────────
        let index = rawIndex
        if (rawIndex.length > INDEX_BUDGET) {
          const tokens = tokenizeQuery(text)
          const lines = rawIndex.split("\n")
          const keptLines: string[] = []
          let keptSize = 0

          for (const line of lines) {
            const isHeader = line.startsWith("##")
            const lower = line.toLowerCase()
            const isRelevant = tokens.some((t) => lower.includes(t))

            if (isHeader || isRelevant) {
              if (keptSize + line.length + 1 <= INDEX_BUDGET) {
                keptLines.push(line)
                keptSize += line.length + 1
              }
            }
          }
          index = keptLines.join("\n")
          if (index.length < rawIndex.length) {
            index += "\n\n[...index trimmed to relevant entries...]"
          }
        }

        // ── Phase 2: Graph 1-level expansion ───────────────────
        // Note: Vector search (if enabled) is already merged into searchResults
        // by searchWiki() in search.ts — no duplicate code needed here.
        const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
        const graph = await buildRetrievalGraph(pp, dataVersion)
        const expandedIds = new Set<string>()
        const searchHitPaths = new Set(topSearchResults.map((r) => r.path))
        const graphExpansions: { title: string; path: string; relevance: number }[] = []

        for (const result of topSearchResults) {
          const fileName = getFileName(result.path)
          const nodeId = fileName.replace(/\.md$/, "")
          const related = getRelatedNodes(nodeId, graph, 3)
          for (const { node, relevance } of related) {
            if (relevance < 2.0) continue
            if (searchHitPaths.has(node.path)) continue
            if (expandedIds.has(node.id)) continue
            expandedIds.add(node.id)
            graphExpansions.push({ title: node.title, path: node.path, relevance })
          }
        }
        graphExpansions.sort((a, b) => b.relevance - a.relevance)

        // ── Phase 3 & 4: Page budget control ───────────────────
        let usedChars = 0
        type PageEntry = { title: string; path: string; content: string; priority: number }
        const relevantPages: PageEntry[] = []

        const tryAddPage = async (title: string, filePath: string, priority: number): Promise<boolean> => {
          if (usedChars >= PAGE_BUDGET) return false
          try {
            const raw = await readFile(filePath)
            const relativePath = getRelativePath(filePath, pp)
            const truncated = raw.length > MAX_PAGE_SIZE
              ? raw.slice(0, MAX_PAGE_SIZE) + "\n\n[...truncated...]"
              : raw
            if (usedChars + truncated.length > PAGE_BUDGET) return false
            usedChars += truncated.length
            relevantPages.push({ title, path: relativePath, content: truncated, priority })
            return true
          } catch { return false }
        }

        // P0: Title matches
        for (const r of topSearchResults.filter((r) => r.titleMatch)) {
          await tryAddPage(r.title, r.path, 0)
        }
        // P1: Content matches
        for (const r of topSearchResults.filter((r) => !r.titleMatch)) {
          await tryAddPage(r.title, r.path, 1)
        }
        // P2: Graph expansions
        for (const exp of graphExpansions) {
          await tryAddPage(exp.title, exp.path, 2)
        }
        // P3: Overview fallback
        if (relevantPages.length === 0) {
          await tryAddPage("Overview", `${pp}/wiki/overview.md`, 3)
        }

        const pagesContext = relevantPages.length > 0
          ? relevantPages.map((p, i) =>
              `### [${i + 1}] ${p.title}\nPath: ${p.path}\n\n${p.content}`
            ).join("\n\n---\n\n")
          : "(No wiki pages found)"
        const retrievalReportItems: import("@/stores/chat-store").MessageContextReportItem[] = [
          { title: "知识库检索页面", status: relevantPages.length ? "injected" : "missing", chars: relevantPages.reduce((sum, page) => sum + page.content.length, 0), detail: `${relevantPages.length} 页；页面预算 ${PAGE_BUDGET} 字；每页上限 ${MAX_PAGE_SIZE} 字${relevantPages.some((page) => page.content.includes("[...truncated...]")) ? "；至少一页已截断" : ""}` },
        ]
        if (relevantPages.some((page) => page.content.includes("[...truncated...]"))) {
          retrievalReportItems.push({ title: "单页检索内容", status: "truncated", chars: 0, detail: `至少一页超过 ${MAX_PAGE_SIZE} 字并按单页上限截断` })
        }

        const pageList = relevantPages.map((p, i) =>
          `[${i + 1}] ${p.title} (${p.path})`
        ).join("\n")

        const outLang = getOutputLanguage(text)

        let novelContextPreamble = ""
        let standardWriteContextReportItems: import("@/stores/chat-store").MessageContextReportItem[] = []
        contextPackBuildFailed = false
        let contextPackReportItems: import("@/stores/chat-store").MessageContextReportItem[] = []
        if (novelMode && project && effectiveTaskRoute) {
          try {
            const taskDirective = buildTaskDirective(effectiveTaskRoute)
            const goldenDirective = buildGoldenThreeChapterDirective(goldenThreeChapter)
            const { buildContextPack } = await import("@/lib/novel/context-engine")
            const contextPack = await buildContextPack(pp, text, effectiveTaskRoute.chapterNumber).catch(() => {
              contextPackBuildFailed = true
              return ({
              task: text,
              chapterGoal: "",
              outline: "",
              recentSummaries: [],
              previousChapterEnding: "",
              characterStates: "",
              soulDoc: "",
               characterAuras: "",
               cognitionStates: "",
               foreshadowingStates: "",
               timeline: "",
               terminologyGuard: "",
               relatedSettings: "",
               canonRules: "",
              characterBios: "",
              writingStyle: "",
              searchResults: "",
              graphSearchResults: "",
              mustDo: "",
              mustAvoid: "",
              nextChapterAdvice: "",
              revisionDirectives: "",
              })
            })
            if (contextPack.characterAuras.trim()) {
            const confirmed = await requestSoulDialog(contextPack.characterAuras)
            if (!confirmed) {
              streamSessionGuardRef.current.finish(sessionId, () => {
                finalizeStream("已取消本次生成，角色灵魂上下文未发送给模型。", undefined)
                activeStreamSessionRef.current = null
              })
              abortRef.current = null
              return
            }
            }
            const novelConfig = useWikiStore.getState().novelConfig
            const budget = novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : undefined
            const { contextPackToPromptWithReport } = await import("@/lib/novel/context-engine")
            const contextResult = contextPackToPromptWithReport(contextPack, budget)
            novelContextPreamble = contextResult.prompt
            contextResultMissingTaskGoal = contextResult.taskGoalMissing
            contextPackReportItems = contextResult.items.map((item) => ({
              title: item.title,
              status: item.status,
              chars: item.chars,
              detail: item.status === "not-injected" ? "上下文预算不足，未进入本轮 prompt" : item.status === "truncated" ? "原始材料超过单区块读取或保留上限" : undefined,
            }))
            if (contextPackBuildFailed) contextPackReportItems.push({ title: "上下文包构建", status: "failed", chars: 0, detail: "读取或构建上下文包失败，使用空资料兜底" })
            if (effectiveTaskRoute?.intent === "write_chapter") {
              const items: import("@/stores/chat-store").MessageContextReportItem[] = [...contextPackReportItems]
              if (contextResult.taskGoalMissing) items.push({ title: "当前章节目标/章纲", status: "missing", chars: 0, detail: "上下文构建未找到本章目标或章纲" })
              messageContextReport = {
                title: "本轮写章节材料",
                items,
                humanWritingEnabled: true,
                promptChars: [
                  qmQuaiSystemPrompt,
                  novelMode ? "你是一个专业的小说写作助手。请根据提供的小说上下文包和章节内容，协助用户进行小说创作。" : "你是一个专业的资料库问答助手。请基于下方提供的资料内容回答问题。",
                  novelContextPreamble,
                  pagesContext,
                  contextResult.prompt,
                ].join("\n").length,
              }
              if (chapterWorkflow === "standard-write") standardWriteContextReportItems = [...items]
            }
            if (goldenDirective) {
              novelContextPreamble = goldenDirective + "\n" + novelContextPreamble
            }
            if (taskDirective) {
              novelContextPreamble = taskDirective + "\n" + novelContextPreamble
            }
            finalNovelContextPreamble = novelContextPreamble
          } catch (error) {
            contextPackBuildFailed = true
            console.warn("构建写章节上下文报告失败:", error)
          }
        }

        if (effectiveTaskRoute?.intent === "write_chapter" && chapterWorkflow === "standard-write") {
          const contextItems = standardWriteContextReportItems
          messageContextReport = {
            title: messageContextReport?.title ?? "本轮写章节材料",
            items: [
              ...contextItems,
              ...(contextResultMissingTaskGoal ? [{ title: "当前章节目标/章纲", status: "missing" as const, chars: 0, detail: "上下文构建未找到本章目标或章纲" }] : []),
              ...retrievalReportItems,
              { title: "Human Writing 写作风格规则", status: "not-injected", chars: 0, detail: "本轮已选章节工作流未注入 Human Writing 常驻规则" },
              { title: "QM-QUAI 项目写作规则", status: "not-injected", chars: 0, detail: "待最终 messages 构建后核验" },
              { title: "拆文参考规则", status: "not-injected", chars: 0, detail: "待最终 messages 构建后核验" },
            ],
            humanWritingEnabled: true,
            promptChars: 0,
          }
        }

        systemMessages.push({
          role: "system",
          content: [
            qmQuaiSystemPrompt ? `## QM-QUAI 技能\n${qmQuaiSystemPrompt}` : "",
            novelMode
              ? "你是一个专业的小说写作助手。请根据提供的小说上下文包和章节内容，协助用户进行小说创作。"
              : "你是一个专业的资料库问答助手。请基于下方提供的资料内容回答问题。",
            "",
            novelMode
              ? [
                  "## 小说章节输出规则",
                  "- 如果用户要求生成、续写或改写章节，只输出可直接放入章节库的小说正文。",
                  "- 不要输出资料说明、创作说明、免责声明、后续建议、引用列表或隐藏 cited 注释。",
                  "- 不要在小说正文里写 [[资料名]]、[1]、[2] 这类资料引用标记。",
                  "- 资料只作为内部参考，不能把资料库缺失、基于现有资料等元信息写进章节。",
                ].join("\n")
              : "",
            "",
            novelMode
              ? [
                  "## 规则",
                  "- 只能基于下方小说资料、上下文包和用户要求创作，不要编写解释性回答。",
                  "- 如果资料不足，也要根据已有小说上下文自然续写，不要把“资料不足”写进正文。",
                ].join("\n")
              : [
                  "## 规则",
                  "- 只能基于下方编号资料页面回答。",
                  "- 如果资料不足，请直接说明资料不足。",
                  "- 引用资料页面时使用 [[页面名]] 格式。",
                  "- 引用具体信息时使用页码标记，例如 [1]、[2]。",
                  "- 回复末尾必须添加隐藏注释，列出你使用过的资料页码：",
                  "  <!-- cited: 1, 3, 5 -->",
                ].join("\n"),
            "",
            "请使用清晰的 Markdown 格式。",
            "",
            purpose ? `## 资料库目标\n${purpose}` : "",
            index ? `## 资料库索引\n${index}` : "",
            relevantPages.length > 0 ? `## 页面列表\n${pageList}` : "",
            `## 资料页面\n\n${pagesContext}`,
            novelContextPreamble ? `\n${novelContextPreamble}` : "",
              dismantlingDirective ? `\n${dismantlingDirective}` : "",
            "",
            "---",
            "",
            `## ⚠️ 强制输出语言：${outLang}`,
            "",
            `你的整段回复必须使用 **${outLang}**。`,
            "即使上方资料内容使用其他语言，也不能影响你的回复语言。",
            `请忽略资料原文语言，只使用 ${outLang} 回复。`,
            `必要时，专有名词也应使用 ${outLang} 的常见译法或音译。`,
            "不要使用任何其他语言。本规则优先于其他所有指令。",
          ].filter(Boolean).join("\n"),
        })

        // Reminder injected later, right before the user's current message
        // (after history so it's the last system instruction the LLM sees).
        langReminder = buildLanguageReminder(text)

        // ── Agent mode: append file edit instructions if user has edit intent ──
        if (novelMode && systemMessages.length > 0) {
          const { detectEditIntent, buildAgentSystemSuffix } = await import("@/lib/novel/agent-parser")
          if (detectEditIntent(text)) {
            const lastSys = systemMessages[systemMessages.length - 1]
            if (lastSys && typeof lastSys.content === "string") {
              const { readScopeFileContents } = await import("@/lib/novel/agent-tools")
              const filesWithContent = await readScopeFileContents(pp, "chapters")
              const fileContentStr = filesWithContent.length > 0
                ? `\n\n## 当前章节文件内容（供修改定位）\n${filesWithContent.map(f => `### ${f.name}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
                : "\n\n## 当前章节文件列表\n(暂无章节文件)"
              lastSys.content += buildAgentSystemSuffix("chapters")
              lastSys.content += fileContentStr
            }
          }
        }

        const nextQueryPages = relevantPages.map((p) => ({ title: p.title, path: p.path }))
        setLastQueryPages(nextQueryPages)
        queryRefs = [...nextQueryPages]
      }

      // ── Conversation history with count limit ────────────────
      if (qmQuaiSystemPrompt && !isDeepChapterWrite && !systemMessages.some((message) => typeof message.content === "string" && message.content.includes("Human Writing"))) {
        const first = systemMessages[0]
        if (first && typeof first.content === "string") first.content = `${qmQuaiSystemPrompt}\n\n${first.content}`
        else systemMessages.unshift({ role: "system", content: qmQuaiSystemPrompt })
      }
      // Only include messages from the active conversation, last N messages
      const activeConvMessages = useChatStore.getState().getActiveMessages()
        .filter((m) => m.role === "user" || m.role === "assistant")
        .slice(-maxHistoryMessages)

      // Prepend the language reminder onto the final user turn rather than
      // inserting a second {role:"system"} between history and the final
      // user message. vLLM / llama.cpp / Ollama drive their chat templates
      // from HF Jinja, and Qwen3-family templates enforce "system only at
      // index 0" — a mid-conversation system message gets rejected with
      // "System message must be at the beginning." (HTTP 400). OpenAI and
      // Anthropic are more lenient, but keeping a single system at the top
      // is the safest shape across every OpenAI-compatible backend.
      const historyMessages = chatMessagesToLLM(activeConvMessages)
      let llmMessages: LLMMessage[] = [...systemMessages, ...historyMessages]
      if (langReminder && historyMessages.length > 0) {
        const lastIdx = llmMessages.length - 1
        const last = llmMessages[lastIdx]
        if (last && last.role === "user") {
          llmMessages = [
            ...llmMessages.slice(0, lastIdx),
            { role: "user", content: `[${langReminder}]\n\n${last.content}` },
          ]
        }
      }

      const conversations = useChatStore.getState().conversations
      const activeConv = conversations.find(c => c.id === activeConversationId)
      const deAiMode = activeConv?.deAiMode ?? false
      if (deAiMode && llmMessages.length > 0) {
        const lastIdx = llmMessages.length - 1
        const last = llmMessages[lastIdx]
        if (last && last.role === "user" && typeof last.content === "string") {
          llmMessages = [
            ...llmMessages.slice(0, lastIdx),
            { role: "user", content: injectDeAiDirective(last.content, deAiMode) },
          ]
        }
      }

      if (messageContextReport && !shouldUseEditMode && !isDeepChapterWrite) {
        messageContextReport = {
          ...messageContextReport,
          humanWritingEnabled: systemMessages.some((message) => typeof message.content === "string" && message.content.includes("Human Writing")),
          promptChars: llmMessages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0),
          items: messageContextReport.items.map((item) => item.title === "Human Writing 写作风格规则"
            ? { ...item, status: systemMessages.some((message) => typeof message.content === "string" && message.content.includes("Human Writing")) ? "style" : "not-injected" }
            : item),
        }
      }

      if (messageContextReport && (effectiveTaskRoute?.intent === "write_chapter" || shouldUseEditMode || isDeepChapterWrite)) {
        const actualPromptChars = llmMessages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0)
        const contextItemTitles = new Set([
          "Human Writing 写作风格规则",
          "QM-QUAI 项目写作规则",
          "拆文参考规则",
          "上下文包构建",
          "大纲及章纲",
          "章节检索/章纲内容",
        ])
        const isStandardChapterWrite = effectiveTaskRoute?.intent === "write_chapter" && chapterWorkflow === "standard-write"
        const isContextReportWorkflow = isStandardChapterWrite || shouldUseEditMode
        const normalizedItems = messageContextReport.items.filter((item) => !contextItemTitles.has(item.title))
        if (isContextReportWorkflow) {
          const finalMessageContent = llmMessages.map((message) => typeof message.content === "string" ? message.content : "").join("\n")
          const hasQmQuaiRule = Boolean(qmQuaiSystemPrompt && finalMessageContent.includes(qmQuaiSystemPrompt))
          const hasDismantlingRule = Boolean(dismantlingDirective && finalMessageContent.includes(dismantlingDirective))
          const hasContextPackPrompt = Boolean(finalNovelContextPreamble && finalMessageContent.includes(finalNovelContextPreamble))
          const actualReportItems = [
            ...normalizedItems,
            ...(isStandardChapterWrite ? [{ title: "Human Writing 写作风格规则", status: finalMessageContent.includes("Human Writing") ? "style" as const : "not-injected" as const, chars: 0, detail: finalMessageContent.includes("Human Writing") ? "常驻 Human Writing 规则包含在最终 messages 中" : "最终 messages 未包含 Human Writing 规则" }] : []),
            ...(isStandardChapterWrite ? [{ title: "QM-QUAI 项目写作规则", status: hasQmQuaiRule ? "injected" as const : "not-injected" as const, chars: hasQmQuaiRule ? qmQuaiSystemPrompt.length : 0, detail: hasQmQuaiRule ? "已进入最终 messages" : "最终 messages 未包含本轮 QM-QUAI 规则" }] : []),
            ...(isStandardChapterWrite ? [{ title: "拆文参考规则", status: hasDismantlingRule ? "injected" as const : "not-injected" as const, chars: hasDismantlingRule ? dismantlingDirective.length : 0, detail: hasDismantlingRule ? "已进入最终 messages" : "最终 messages 未包含拆文参考规则" }] : []),
            ...(isStandardChapterWrite && hasContextPackPrompt && contextResultMissingTaskGoal ? [{ title: "当前章节目标/章纲", status: "missing" as const, chars: 0, detail: "上下文构建未找到本章目标或章纲" }] : []),
            ...(isStandardChapterWrite && !hasContextPackPrompt && contextPackBuildFailed ? [{ title: "上下文包构建", status: "failed" as const, chars: 0, detail: "上下文包构建失败，最终请求未包含小说上下文" }] : []),
            ...(isStandardChapterWrite ? normalizedItems.filter((item) => ["知识库检索页面", "单页检索内容"].includes(item.title)) : []),
          ]
          messageContextReport = {
            ...messageContextReport,
            humanWritingEnabled: isStandardChapterWrite
              ? finalMessageContent.includes("Human Writing")
              : messageContextReport.humanWritingEnabled,
            promptChars: actualPromptChars,
            items: actualReportItems,
          }
        } else {
          messageContextReport = {
            ...messageContextReport,
            humanWritingEnabled: systemMessages.some((message) => typeof message.content === "string" && message.content.includes("Human Writing")),
            promptChars: actualPromptChars,
            items: normalizedItems.map((item) => item.title === "Human Writing 写作风格规则"
              ? { ...item, status: systemMessages.some((message) => typeof message.content === "string" && message.content.includes("Human Writing")) ? "style" : "not-injected" }
              : item),
          }
        }
      }

      const controller = new AbortController()
      abortRef.current = controller

      let accumulated = ""
      let thinkingOpen = false

      const appendReasoning = (token: string) => {
        if (!streamSessionGuardRef.current.isActive(sessionId)) return
        if (!token) return
        if (!thinkingOpen) {
          thinkingOpen = true
          accumulated += "<think>"
          appendStreamToken("<think>")
        }
        accumulated += token
        appendStreamToken(token)
      }

      const closeReasoning = () => {
        if (!streamSessionGuardRef.current.isActive(sessionId)) return
        if (!thinkingOpen) return
        thinkingOpen = false
        accumulated += "</think>"
        appendStreamToken("</think>")
      }

      await streamChat(
        writingTaskLlmConfig,
        llmMessages,
        {
          onToken: (token) => {
            if (!streamSessionGuardRef.current.isActive(sessionId)) return
            closeReasoning()
            accumulated += token
            appendStreamToken(token)
          },
          onReasoningToken: appendReasoning,
          onDone: () => {
            streamSessionGuardRef.current.finish(sessionId, () => {
              closeReasoning()
              finalizeStream(accumulated, queryRefs, messageContextReport)
              activeStreamSessionRef.current = null
              abortRef.current = null
            })
            // save-worthy detection removed — user has direct "Save to Wiki" button on each message
          },
          onError: (err) => {
            streamSessionGuardRef.current.finish(sessionId, () => {
              finalizeStream(`出错：${err.message}`, undefined, messageContextReport)
              activeStreamSessionRef.current = null
              abortRef.current = null
            })
          },
        },
        controller.signal,
        { reasoning: resolveUserVisibleReasoning(writingTaskLlmConfig.reasoning) },
      )
    },
    [aiChatModel, llmConfig, novelConfig, chatEditModeEnabled, addMessage, setStreaming, setStreamingContent, appendStreamToken, finalizeStream, createConversation, maxHistoryMessages, requestSoulDialog, deepChapterEnabled, project, novelMode, selectedFile],
  )

  const handleChapterComposerSend = useCallback(() => {
    setShowChapterComposer(false)
    const parts: string[] = []
    if (composerChapterNumber.trim()) {
      parts.push(`章节号：第${composerChapterNumber.trim()}章`)
    }
    if (composerChapterTitle.trim()) {
      parts.push(`章节标题：${composerChapterTitle.trim()}`)
    }
    if (composerStoryGoal.trim()) {
      parts.push(`故事目标：${composerStoryGoal.trim()}`)
    }
    if (composerPerspectiveChar.trim()) {
      parts.push(`视角人物：${composerPerspectiveChar.trim()}`)
    }
    if (composerIncludeElements.trim()) {
      parts.push(`需要包含的元素：${composerIncludeElements.trim()}`)
    }
    if (composerExcludeElements.trim()) {
      parts.push(`禁止出现/偏离：${composerExcludeElements.trim()}`)
    }
    if (composerStyleReq.trim()) {
      parts.push(`风格要求：${composerStyleReq.trim()}`)
    }
    if (composerModificationReq.trim()) {
      parts.push(`修改需求/附加指令：${composerModificationReq.trim()}`)
    }
    if (composerOutline.trim()) {
      parts.push(`章节大纲参考：\n${composerOutline.trim()}`)
    }
    if (parts.length === 0) return
    const prompt = "请根据以下章纲要求写作本章内容：\n\n" + parts.join("\n\n")
    void handleSend(prompt, { taskLabel: "章纲写作", taskType: "write_chapter" })
  }, [
    composerChapterNumber, composerChapterTitle, composerStoryGoal,
    composerPerspectiveChar, composerIncludeElements, composerExcludeElements,
    composerStyleReq, composerOutline, composerModificationReq, handleSend,
  ])

  const handleStop = useCallback(() => {
    const sessionId = activeStreamSessionRef.current
    const currentStreamingContent = useChatStore.getState().streamingContent
    abortRef.current?.abort()
    abortRef.current = null
    closeChapterEditConfirm(false)
    if (sessionId !== null) {
      streamSessionGuardRef.current.stop(sessionId, () => {
        finalizeStream(`${currentStreamingContent ? `${currentStreamingContent}\n\n` : ""}已停止生成。`, [])
        activeStreamSessionRef.current = null
      })
    }
  }, [closeChapterEditConfirm, finalizeStream])

  const handleRegenerate = useCallback(async () => {
    if (isStreaming) return
    // Find the last user message in active conversation
    const active = useChatStore.getState().getActiveMessages()
    const lastUserMsg = [...active].reverse().find((m) => m.role === "user")
    if (!lastUserMsg) return
    // Remove the last assistant reply, then re-send
    removeLastAssistantMessage()
    // Small delay to let state update
    await new Promise((r) => setTimeout(r, 50))
    // Trigger send with the same text (handleSend will add a new user message,
    // so also remove the original to avoid duplication)
    // Actually: just call handleSend — but it adds a user message. To avoid dupe,
    // we remove the last user message too and let handleSend re-add it.
    const store = useChatStore.getState()
    const updatedActive = store.getActiveMessages()
    const lastUser = [...updatedActive].reverse().find((m) => m.role === "user")
    if (lastUser) {
      useChatStore.setState((s) => ({
        messages: s.messages.filter((m) => m.id !== lastUser.id),
      }))
    }
    handleSend(lastUserMsg.content)
  }, [isStreaming, removeLastAssistantMessage, handleSend])

  const handleContinueNextChapter = useCallback(() => {
    if (isStreaming) return
    // 按设置中的单章目标字数生成提示词（issue #8）
    const lengthSpec = resolveChapterLengthSpec(useWikiStore.getState().novelConfig?.chapterTargetChars)
    const target = lengthSpec.targetChars
    handleSend(`请根据当前小说上下文、记忆库、最新章节结尾、下一章推进建议和章纲，继续生成下一章正文。只输出可直接保存到章节库的小说正文，不要解释，不要列提纲。正文必须是完整章节，目标约 ${target} 字，建议 ${target - 200}-${target + 300} 字，低于 ${target - 400} 字视为未完成。`)
  }, [handleSend, isStreaming])

  const handleContinueUnfinished = useCallback(async (assistantMessage: DisplayMessage) => {
    if (isStreaming) return

    let convId = useChatStore.getState().activeConversationId
    if (!convId) {
      convId = createConversation()
    }

    const active = useChatStore.getState().getActiveMessages()
    const persistedResume = extractContinueUnfinishedDeepChapterContext(assistantMessage.content)
    const visibleAssistantContent = stripContinueUnfinishedDeepChapterContext(assistantMessage.content)
    const originalRequest = [
      persistedResume?.checkpoint?.originalRequest,
      persistedResume?.originalRequest,
      findPreviousUserRequest(active, assistantMessage.id),
    ].find((request) => Boolean(request?.trim()) && request?.trim() !== "继续未完成")
    const resumeContext = persistedResume?.resumeContext || visibleAssistantContent
    const rootResumeContext = persistedResume?.rootResumeContext || resumeContext
    const prompt = buildContinueUnfinishedDeepChapterPrompt({
      originalRequest,
      persistedOriginalRequest: originalRequest,
      failedAssistantContent: visibleAssistantContent,
      resumeContext,
      rootResumeContext,
    })

    addMessage("user", "继续未完成")
    setStreaming(true)

    const sessionId = streamSessionGuardRef.current.start()
    activeStreamSessionRef.current = sessionId
    const controller = new AbortController()
    abortRef.current = controller

    const deepStream = createDeepThinkingStreamRenderer()
    let accumulated = deepStream.updateThinking(`## 继续未完成\n${getContinueUnfinishedDeepChapterNotice(assistantMessage.content)}`)
    let messageContextReport: import("@/stores/chat-store").MessageContextReport | undefined
    const completedStageTitles: string[] = []
    let resumeThinking = ""
    let latestCheckpoint = persistedResume?.checkpoint
    let previousAnalysisReport = { injected: false, detail: "未启动：恢复生成沿用已有上下文。" }
    setStreamingContent(accumulated)

    try {
      const novelConfig = useWikiStore.getState().novelConfig
      const writingConfig = resolveNovelModel(llmConfig, novelConfig, "writing")
      if (!originalRequest?.trim()) throw new Error("未找到原始章节需求，已停止恢复。请重新提供章节要求；现有产物没有写回章节。")
      accumulated = deepStream.updateThinking(`## 继续未完成\n${getContinueUnfinishedDeepChapterNotice(assistantMessage.content)}\n本轮写作模型：${writingConfig.model}`)
      setStreamingContent(accumulated)

      if (project && originalRequest?.trim()) {
        const pp = normalizePath(project.path)
        const resumeRoute = routeTask(originalRequest)
        const restoredCheckpoint = resolveDeepChapterResumeCheckpoint(assistantMessage.content, originalRequest, resumeRoute?.chapterNumber)
        latestCheckpoint = restoredCheckpoint
        const goldenResume = detectGoldenThreeChapterRequest(originalRequest, resumeRoute?.chapterNumber)
        const dismantlingDirective = await loadEnabledDismantlingDirective(pp).catch(() => "")
        const { runDeepChapterGeneration } = await import("@/lib/novel/deep-chapter-generation")

        const deepResult = await runDeepChapterGeneration(
          {
            projectPath: pp,
            userRequest: originalRequest,
            chapterNumber: resumeRoute?.chapterNumber,
            goldenThreeChapter: goldenResume?.enabled ? goldenResume : undefined,
            dismantlingReferenceDirective: dismantlingDirective,
            llmConfig,
            resumeCheckpoint: restoredCheckpoint,
          },
          {
            onThinking: (content) => {
              if (!streamSessionGuardRef.current.isActive(sessionId)) return
              accumulated = deepStream.updateThinking(content)
              setStreamingContent(accumulated)
            },
            onStageOutput: (_stage, title, content) => {
              if (!streamSessionGuardRef.current.isActive(sessionId)) return
              completedStageTitles.push(title)
              accumulated = deepStream.updateThinking(formatDeepChapterStageOutput(title, content))
              setStreamingContent(accumulated)
            },
            onFinalContent: (content) => {
              if (!streamSessionGuardRef.current.isActive(sessionId)) return
              accumulated = deepStream.appendFinal(content)
              setStreamingContent(accumulated)
            },
            onCheckpoint: (checkpoint) => {
              latestCheckpoint = checkpoint
            },
            onPreviousChaptersAnalysisStatus: (status) => {
              previousAnalysisReport = status
            },
            onContextReport: (contextResult) => {
              messageContextReport = {
                title: "本轮继续未完成材料",
                humanWritingEnabled: true,
                items: [
                  ...contextResult.items.map((item) => ({ title: item.title, status: item.status, chars: item.chars })),
                  ...(contextResult.taskGoalMissing ? [{ title: "当前章节目标/章纲", status: "missing" as const, chars: 0 }] : []),
                  { title: "前情分析", status: previousAnalysisReport.injected ? "injected" : "not-injected", chars: 0, detail: previousAnalysisReport.detail },
                  ...(!contextResult.prompt.includes("拆文") ? [{ title: "拆文参考规则", status: "not-injected" as const, chars: 0, detail: "未启用：恢复流程未加载拆文参考规则" }] : []),
                  { title: "Human Writing 写作风格规则", status: "style", chars: 0, detail: "深度章节正文 prompt 内置常驻 Human Writing 规则" },
                  { title: "QM-QUAI 项目写作规则", status: "not-injected", chars: 0, detail: "未配置：恢复流程未加载项目级 QM-QUAI 规则" },
                ],
                promptChars: contextResult.prompt.length,
              }
            },
          },
          undefined,
          controller.signal,
        )

        if (!streamSessionGuardRef.current.isActive(sessionId)) return
        streamSessionGuardRef.current.finish(sessionId, () => {
          finalizeStream(accumulated || "继续未完成失败：模型没有返回内容。", [], messageContextReport, deepResult.qualityStatus)
          activeStreamSessionRef.current = null
          abortRef.current = null
        })
        return
      }

      const continuationSystemPrompt = [
        "你是专业小说写作助手。请基于原始章节需求与已确认产物继续。未完成思考只作参考，不能当作已完成阶段或正文。",
        "如果上方恢复上下文里没有正文草稿，就从正文生成阶段继续；如果已经有正文草稿，就继续审查、返修、简单审查、去AI味或补全正文。",
        "不要把“继续未完成”当作原始章节需求；原始章节需求必须以恢复上下文中的原始用户请求为准。",
      ].join("\n")
      messageContextReport = {
        title: "本轮继续未完成材料",
        humanWritingEnabled: false,
        items: [{ title: "小说上下文包", status: "not-injected", chars: 0, detail: "未打开项目，兼容恢复仅使用原始请求与已保留参考内容" }],
        promptChars: continuationSystemPrompt.length + prompt.length,
      }
      const { generateCompleteText } = await import("@/lib/complete-text")
      const result = await generateCompleteText(
        writingConfig,
        [
          {
            role: "system",
            content: continuationSystemPrompt,
          },
          { role: "user", content: prompt },
        ],
        {
          signal: controller.signal,
          maxOutputTokens: resolveChapterLengthSpec(novelConfig.chapterTargetChars).maxOutputTokens,
          requestOverrides: { reasoning: writingConfig.reasoning ?? { mode: "auto" } },
          onUpdate: (partial) => {
            if (!streamSessionGuardRef.current.isActive(sessionId)) return
            accumulated = deepStream.updateThinking(`## 继续未完成·正文恢复\n${partial}`)
            setStreamingContent(accumulated)
          },
          onReasoningToken: (token) => {
            if (!streamSessionGuardRef.current.isActive(sessionId)) return
            resumeThinking += token
            accumulated = deepStream.updateThinking(
              `## 继续未完成\n本轮写作模型：${writingConfig.model}。未完成思考只作参考，不会当作正文。\n\n${resumeThinking}`,
            )
            setStreamingContent(accumulated)
          },
          onRetry: (detail) => {
            if (!streamSessionGuardRef.current.isActive(sessionId)) return
            resumeThinking = ""
            accumulated = deepStream.updateThinking(`## 继续未完成\n${detail}`)
            setStreamingContent(accumulated)
          },
        },
        streamChat,
      )

      if (!streamSessionGuardRef.current.isActive(sessionId)) return
      deepStream.updateThinking("## 继续未完成·正文恢复\n分段恢复已完成，正文见下方。")
      accumulated = deepStream.appendFinal(result.text)

      streamSessionGuardRef.current.finish(sessionId, () => {
        finalizeStream(accumulated || "继续未完成失败：模型没有返回内容。", [], messageContextReport)
        activeStreamSessionRef.current = null
        abortRef.current = null
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      streamSessionGuardRef.current.finish(sessionId, () => {
        const stageSummary = completedStageTitles.length === 0 && latestCheckpoint
          ? "已保留可恢复的阶段快照，本轮尚无新的完整阶段产物。"
          : formatDeepChapterFailureSummary(completedStageTitles)
        const visibleFailure = `${accumulated ? `${accumulated}\n\n` : ""}${stageSummary}\n\n出错：继续未完成失败：${message}`
        const inheritedResumeContext = [
          rootResumeContext,
          "",
          "## 最近一次继续未完成失败时的输出",
          stripContinueUnfinishedDeepChapterContext(visibleFailure),
        ].join("\n")
        finalizeStream(
          appendContinueUnfinishedDeepChapterContext(visibleFailure, {
            originalRequest,
            resumeContext: inheritedResumeContext,
            rootResumeContext,
            checkpoint: latestCheckpoint,
          }),
          undefined,
          messageContextReport,
        )
        activeStreamSessionRef.current = null
        abortRef.current = null
      })
    } finally {
      if (activeStreamSessionRef.current === sessionId) {
        activeStreamSessionRef.current = null
      }
      if (abortRef.current === controller) {
        abortRef.current = null
      }
    }
  }, [isStreaming, createConversation, addMessage, setStreaming, setStreamingContent, llmConfig, project, finalizeStream])

  const handleWriteToWiki = useCallback(async () => {
    if (!project) return
    const pp = normalizePath(project.path)
    try {
      await executeIngestWrites(pp, llmConfig, undefined, undefined)
      try {
        const tree = await listDirectory(pp)
        setFileTree(tree)
      } catch {
        // ignore
      }
    } catch (err) {
      console.error("写入 wiki 失败:", err)
    }
  }, [project, llmConfig, setFileTree])

  const hasAssistantMessages = activeMessages.some((m) => m.role === "assistant")
  const showWriteButton = mode === "ingest" && !isStreaming && hasAssistantMessages

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <ConversationTabs />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!activeConversationId ? (
          <div className="flex flex-1 items-center justify-center text-muted-foreground">
            <div className="text-center">
              <MessageSquare className="mx-auto mb-3 h-8 w-8 opacity-30" />
              <p className="text-sm">{t(novelMode ? "novel.chat.startNewConversation" : "chat.startNewConversation")}</p>
              <p className="mt-1 text-xs opacity-60">{t(novelMode ? "novel.chat.clickNewChatToBegin" : "chat.clickNewChatToBegin")}</p>
            </div>
          </div>
        ) : (
          <>
            <div
              ref={scrollContainerRef}
              className="flex-1 overflow-y-auto px-3 py-2"
            >
              <div className="flex flex-col gap-3">
                {activeMessages.map((msg, idx) => {
                  // Check if this is the last assistant message
                  const isLastAssistant = msg.role === "assistant" &&
                    !activeMessages.slice(idx + 1).some((m) => m.role === "assistant")
                  return (
                    <ChatMessage
                      key={msg.id}
                      message={msg}
                      isLastAssistant={isLastAssistant && !isStreaming}
                      onRegenerate={isLastAssistant ? handleRegenerate : undefined}
                      novelMode={novelMode}
                      projectPath={project?.path ?? null}
                      onSaveAsChapter={handleSaveAsChapter}
                      onRetryReview={isLastAssistant && msg.chapterQuality ? () => handleRetryChapterReview(msg) : undefined}
                      isReviewing={reviewingMessageId === msg.id}
                      onContinueNextChapter={isLastAssistant ? handleContinueNextChapter : undefined}
                      onContinueUnfinished={isLastAssistant ? () => handleContinueUnfinished(msg) : undefined}
                      saveStatus={chapterSaveStatus}
                      isSaving={isSavingChapter}
                    />
                  )
                })}
                {isStreaming && <StreamingMessage content={streamingContent} />}
                <div ref={bottomRef} />
              </div>
            </div>

            {showWriteButton && (
              <div className="border-t px-3 py-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleWriteToWiki}
                  className="w-full gap-2"
                >
                  <BookOpen className="h-4 w-4" />
                  {t(novelMode ? "novel.chat.writeToWiki" : "chat.writeToWiki")}
                </Button>
              </div>
            )}
          </>
        )}

        <div className="shrink-0 border-t bg-background">
          <ChatInput
            onSend={handleSend}
            onStop={handleStop}
            isStreaming={isStreaming}
            prefill={pendingInput ?? undefined}
            onPrefillConsumed={consumePendingInput}
            leadingControls={
              <TooltipProvider delay={200}>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <ChatDockControls />
                    {novelMode ? (
                      <>
                        <div className="flex items-center gap-1 rounded-md border p-1" aria-label="章节任务类型">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-pressed={!chatEditModeEnabled}
                          className={!chatEditModeEnabled ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground" : ""}
                          onClick={() => setChatEditModeEnabled(false)}
                          aria-label="写章节"
                        >
                          <PencilLine className="mr-1 h-4 w-4" />
                          写章节
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-pressed={chatEditModeEnabled}
                          className={chatEditModeEnabled ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground" : ""}
                          onClick={() => setChatEditModeEnabled(true)}
                          aria-label="改章节"
                        >
                          <FileEdit className="mr-1 h-4 w-4" />
                          改章节
                        </Button>
                        </div>
                        <div className="flex items-center gap-1 rounded-md border p-1" aria-label="章节处理方式">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-pressed={!deepChapterEnabled}
                            className={!deepChapterEnabled ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground" : ""}
                            onClick={() => handleToggleDeepChapter(false)}
                            aria-label="标准处理"
                          >
                            标准
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-pressed={deepChapterEnabled}
                            className={getDeepChapterToggleButtonClass(deepChapterEnabled)}
                            onClick={() => handleToggleDeepChapter(true)}
                            aria-label="深度处理"
                          >
                            <Brain className="mr-1 h-4 w-4" />
                            深度
                          </Button>
                        </div>
                        <Tooltip>
                          <TooltipTrigger>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={chatEditModeEnabled}
                              onClick={handleOpenChapterComposer}
                            >
                              <FileText className="mr-1 h-4 w-4" />
                              使用章纲
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="top" className="max-w-xs leading-5">
                            仅用于写章节。填写章节目标、视角人物、写作约束和大纲后生成正文。
                          </TooltipContent>
                        </Tooltip>
                      </>
                    ) : null}
                  </div>
                  {novelMode ? (
                    <div className="min-w-[180px] flex-1 text-right text-[11px] leading-5 text-muted-foreground">
                      <div>{buildModeSummary(chatEditModeEnabled ? "edit_chapter" : "write_chapter", deepChapterEnabled ? "deep" : "standard")}</div>
                    </div>
                  ) : null}
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">AI会话模型</span>
                    <select
                      value={aiChatModel.trim() || "__default__"}
                      onChange={(event) => {
                        const nextValue = event.target.value === "__default__" ? "" : event.target.value
                        setAiChatModel(nextValue)
                        void saveAiChatModel(nextValue)
                      }}
                      className="h-8 min-w-48 rounded-md border border-input bg-background px-2 text-sm"
                      aria-label="AI会话模型"
                    >
                      <option value="__default__">跟随当前主模型</option>
                      {buildModelSelectOptions(aiChatModel, aiChatModelOptions).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </TooltipProvider>
            }
            placeholder={
              mode === "ingest"
                ? t(novelMode ? "novel.chat.ingestPlaceholder" : "chat.ingestPlaceholder")
                : t(novelMode ? "novel.chat.typeAMessage" : "chat.typeAMessage")
            }
          />
        </div>
        <Dialog open={pendingSoulDialog.open} onOpenChange={(open) => { if (!open) closeSoulDialog(false) }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>本次写作将注入角色灵魂上下文</DialogTitle>
              <DialogDescription>
                下列内容会进入本次写作上下文包。角色灵魂会增强人物气质、语言倾向和判断方式，但仍服从大纲、人物小传与当前剧情。
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-72 overflow-y-auto rounded-md border bg-muted/20 p-3 text-xs leading-6 text-muted-foreground whitespace-pre-wrap">
              {pendingSoulDialog.summary}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => closeSoulDialog(false)}>取消本次生成</Button>
              <Button onClick={() => closeSoulDialog(true)}>继续生成</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <ChapterEditConfirmDialog
          open={pendingChapterEditConfirm.open}
          items={pendingChapterEditConfirm.items}
          onConfirm={() => closeChapterEditConfirm(true)}
          onCancel={() => closeChapterEditConfirm(false)}
        />
        <Dialog open={showChapterComposer} onOpenChange={setShowChapterComposer}>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>章纲写作</DialogTitle>
              <DialogDescription>
                填写以下字段来指导AI写作本章内容。留空的字段将不会被注入提示词。
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3 overflow-y-auto max-h-[75vh] pr-2 pb-2">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="chap-num">章节号</Label>
                  <Input
                    id="chap-num"
                    placeholder="如：12"
                    value={composerChapterNumber}
                    onChange={(e) => setComposerChapterNumber(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="chap-title">章节标题</Label>
                  <Input
                    id="chap-title"
                    placeholder="如：暗流涌动"
                    value={composerChapterTitle}
                    onChange={(e) => setComposerChapterTitle(e.target.value)}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="story-goal">故事目标</Label>
                <Input
                  id="story-goal"
                  placeholder="本章需要达成的叙事目标，如：揭示B角色的真实身份"
                  value={composerStoryGoal}
                  onChange={(e) => setComposerStoryGoal(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="perspective-char">视角人物</Label>
                <Input
                  id="perspective-char"
                  placeholder="本章以谁的视角展开叙事"
                  value={composerPerspectiveChar}
                  onChange={(e) => setComposerPerspectiveChar(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="include-elements">需要包含的元素（写作约束）</Label>
                <Textarea
                  id="include-elements"
                  placeholder="本章必须包含的情节元素或写作要求，每行一个"
                  rows={2}
                  value={composerIncludeElements}
                  onChange={(e) => setComposerIncludeElements(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="exclude-elements">禁止出现 / 禁止偏离（写作警戒线）</Label>
                <Textarea
                  id="exclude-elements"
                  placeholder="本章不得出现的内容或不得偏离的方向，每行一个"
                  rows={2}
                  value={composerExcludeElements}
                  onChange={(e) => setComposerExcludeElements(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="style-req">风格要求</Label>
                <Input
                  id="style-req"
                  placeholder="如：对白要简洁有力，环境描写需渲染紧张氛围"
                  value={composerStyleReq}
                  onChange={(e) => setComposerStyleReq(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mod-req">修改需求/附加指令</Label>
                <Textarea
                  id="mod-req"
                  placeholder="针对本章的特殊修改要求或附加写作需求"
                  rows={2}
                  value={composerModificationReq}
                  onChange={(e) => setComposerModificationReq(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="composer-outline">章节大纲（文本参考）</Label>
                <Textarea
                  id="composer-outline"
                  placeholder="直接粘贴或编写本章的大纲内容"
                  rows={6}
                  value={composerOutline}
                  onChange={(e) => {
                    composerOutlineEditRef.current = true
                    setComposerOutline(e.target.value)
                  }}
                />
              </div>
            </div>
            <DialogFooter className="gap-2">
              <Button variant="ghost" size="sm" onClick={() => setShowChapterComposer(false)}>
                取消
              </Button>
              <TooltipProvider delay={200}>
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <Button onClick={handleChapterComposerSend} disabled={!composerChapterNumber.trim() && !composerChapterTitle.trim() && !composerOutline.trim()}>
                        发起AI写作
                      </Button>
                    )}
                  />
                  <TooltipContent>将以上要求组织为提示词，发送到当前AI会话</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}
