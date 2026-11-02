import { useRef, useCallback, useEffect, useMemo } from "react"
import { X, Save, Copy, RefreshCw, FileText, Plus, Trash2, PenLine } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { useOutlineChatStore, type OutlineChatMessage } from "@/stores/outline-chat-store"
import { normalizePath } from "@/lib/path-utils"
import { readFile, writeFile, listDirectory, createDirectory, fileExists } from "@/commands/fs"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import ReactMarkdown from "react-markdown"
import { useState } from "react"
import { FileEditPreview } from "@/components/chat/file-edit-preview"
import { ChatDockControls } from "@/components/chat/chat-dock-controls"
import { OUTLINE_SECTION_GENERATION_CONFIGS } from "@/lib/novel/outline-generation"
import { prepareOutlineSaveDraft } from "@/lib/outline-save"
import { resolveUserVisibleReasoning } from "@/lib/user-visible-reasoning"
import { runDeepOutlineGeneration } from "@/lib/novel/deep-outline-generation"
import { resolveNovelModel } from "@/lib/novel/model-resolver"
import { createDeepThinkingStreamRenderer } from "@/lib/deep-thinking-stream"
import { ChatInput } from "@/components/chat/chat-input"
import { readSelectedChapterNumberForFile } from "@/lib/novel/chapter-utils"
import { isProseChapterRequestInOutlinePanel } from "@/lib/novel/task-router"
import { buildOutlineAssistantContext, readChapterOutlineContent, type ContextPackReport } from "@/lib/novel/context-engine"
import { loadCustomDeAiSkill } from "@/lib/novel/de-ai-adapter"
import { buildHumanWritingDirective } from "@/lib/writing/human-writing"
import { computeContextBudget } from "@/lib/context-budget"
import { useChatStore, type MessageContextReport, type MessageContextReportItem } from "@/stores/chat-store"

// 章纲面板收到正文请求时的固定引导：该面板只产出大纲类内容，
// 不再静默生成一份细纲让用户误以为是正文（“要正文却得到细纲”的困惑来源）。
const OUTLINE_PANEL_PROSE_GUIDANCE = [
  "这里是「章纲对话」面板，只能生成和完善大纲类内容（总大纲、分卷大纲、章节细纲等），不会输出章节正文。",
  "",
  "你的请求看起来是要写章节正文。请切换到「写作对话」面板发送同样的请求（例如“根据细纲写第1章”），写作对话会基于章纲与上下文生成正文；开启“深度写作”后会走 任务书 → 初稿 → 审稿 → 修订 的完整流程。",
].join("\n")

// 章纲面板生成出“章节细纲”类内容后的尾部引导：细纲是正文的原材料，
// 用户常常止步于此以为拿到了正文，所以要明确指出下一步去哪里、怎么发请求。
const OUTLINE_PANEL_OUTLINE_DONE_HINT = [
  "",
  "---",
  "📝 以上是**章节细纲**（不是正文）。要把它变成正文，请到「写作对话」面板发送“根据以上细纲写第X章正文”——可点击下方“去写正文”按钮一键跳转，细纲会自动带入输入框。",
].join("\n")

// 判断章纲面板的输出是否形似“章节细纲”（而非总大纲/普通问答）：
// 命中任一章节级信号词且内容有一定篇幅才判定，避免在每次总大纲生成后都追加提示。
function looksLikeChapterOutline(content: string): boolean {
  if (!content || content.length < 200) return false
  const head = content.slice(0, 2000)
  return /(章节细纲|本章功能|场景序列|本章目标|本章冲突|伏笔推进|信息密度)/.test(head)
}

// 章纲生成的失败必须可见：此前两处 catch {} 会静默吞掉 streamChat 的错误，
// 表现为"材料报告显示完就秒断、没有任何提示"。
function describeOutlineGenerationError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error && typeof error === "object") {
    const text = String((error as { message?: unknown }).message ?? "").trim()
    if (text) return text
  }
  return "未知错误（无错误详情）"
}

function outlineGenerationFailureNote(error: unknown, wasAborted: boolean): string {
  if (wasAborted) return ""
  const detail = describeOutlineGenerationError(error)
  return `\n\n> ⚠️ **章纲生成中断**：${detail}\n>\n> 可检查模型设置（接口地址 / API Key / 模型 / 网络）后重试。`
}

import {
  buildWebResearchContext,
  collectWebResearch,
  shouldUseWebResearch,
} from "@/lib/web-research"

type OutlinePreviewState = {
  key: string
  title: string
  content: string
  requestHint: string
  empty: boolean
}

function flattenMarkdownFiles(nodes: Array<{ name: string; path: string; is_dir: boolean; children?: any[] }>): Array<{ name: string; path: string }> {
  const files: Array<{ name: string; path: string }> = []
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) files.push(...flattenMarkdownFiles(node.children))
      continue
    }
    if (node.name.toLowerCase().endsWith(".md")) files.push({ name: node.name, path: node.path })
  }
  return files
}

async function readOutlineFolderPreview(projectPath: string, folderNames: string[], limit = 3): Promise<string> {
  const pp = normalizePath(projectPath)
  for (const folderName of folderNames) {
    try {
      const tree = await listDirectory(`${pp}/wiki/outlines/${folderName}`)
      const files = flattenMarkdownFiles(tree).slice(0, limit)
      if (files.length === 0) continue
      const contents = await Promise.all(
        files.map(async (file) => {
          const content = await readFile(file.path).catch(() => "")
          if (!content.trim()) return ""
          return `## ${file.name.replace(/\.md$/i, "")}\n\n${content.slice(0, 2200).trim()}`
        }),
      )
      const merged = contents.filter(Boolean).join("\n\n---\n\n")
      if (merged.trim()) return merged
    } catch {
      // ignore missing folder
    }
  }
  return ""
}

async function loadOutlineSectionPreview(
  projectPath: string,
  selectedFile: string | null | undefined,
  config: { key: string; title: string; requestHint: string },
): Promise<OutlinePreviewState> {
  if (config.key === "chapterOutlines") {
    const chapterNumber = await readSelectedChapterNumberForFile(selectedFile)
    const content = chapterNumber ? await readChapterOutlineContent(projectPath, chapterNumber) : ""
    return {
      key: config.key,
      title: config.title,
      content,
      requestHint: config.requestHint,
      empty: !content.trim(),
    }
  }

  const folderNamesByKey: Record<string, string[]> = {
    characterBriefs: ["人物小传"],
    organizationsOutline: ["组织势力设定", "势力设定"],
    powerSystem: ["金手指与能力体系", "能力体系"],
    foreshadowingPlan: ["伏笔计划"],
    locationsOutline: ["地点设定"],
  }

  const content = await readOutlineFolderPreview(projectPath, folderNamesByKey[config.key] ?? [])
  return {
    key: config.key,
    title: config.title,
    content,
    requestHint: config.requestHint,
    empty: !content.trim(),
  }
}

async function loadOutlineContext(projectPath: string, task: string, maxContextSize: number): Promise<{ context: string; sources: string[]; report: MessageContextReport }> {
  const projectBudgetChars = getOutlineProjectContextBudget(maxContextSize)
  let projectContext: { prompt: string; report: ContextPackReport }
  try {
    projectContext = await buildOutlineAssistantContext(projectPath, task, projectBudgetChars)
  } catch {
    projectContext = {
      prompt: "",
      report: {
        title: "小说项目资料",
        items: [{ title: "上下文包构建", status: "not-injected", chars: 0, detail: "项目资料加载失败" }],
      },
    }
  }
  const context = projectContext.prompt ? `## 小说项目资料\n\n${projectContext.prompt}` : ""
  const sources: string[] = []
  const items: MessageContextReportItem[] = projectContext.report.items.map((item) => ({ ...item }))
  if (projectContext.report.items.some((item) => item.status === "not-injected" || item.status === "truncated")) {
    items.push({ title: "项目资料预算说明", status: "truncated", chars: 0, detail: `项目资料可用字符预算约 ${projectBudgetChars} 字；未注入的区块已按优先级裁剪。` })
  }
  sources.push(...items.filter((item) => item.status === "injected").map((item) => `小说项目资料：${item.title}`))

  return {
    context,
    sources,
    report: { title: "本轮章纲写作资料", items, promptChars: 0 },
  }
}

function getOutlineProjectContextBudget(maxContextSize: number): number {
  const budget = computeContextBudget(maxContextSize)
  return Math.min(budget.pageBudget, budget.maxCtx - budget.responseReserve)
}

function buildOutlineConversationMessages(systemPrompt: string, historyMessages: ChatMessage[]): ChatMessage[] {
  return [{ role: "system", content: systemPrompt }, ...historyMessages]
}

function fitOutlineConversationMessages(messages: ChatMessage[], characterBudget: number): ChatMessage[] {
  if (characterBudget <= 0) return messages
  const fitted = messages.map((message) => ({ ...message }))
  const totalChars = () => fitted.reduce((sum, message) => sum + message.content.length, 0)
  let overflow = totalChars() - characterBudget
  if (overflow <= 0) return fitted

  const history = fitted.slice(1)
  for (let index = history.length - 1; index >= 0 && overflow > 0; index--) {
    const message = history[index]
    const removeChars = Math.min(message.content.length, overflow)
    message.content = message.content.slice(0, message.content.length - removeChars)
    overflow -= removeChars
  }
  if (overflow > 0 && fitted[0]) {
    fitted[0].content = fitted[0].content.slice(0, Math.max(0, fitted[0].content.length - overflow))
  }
  return fitted
}

function buildOutlineStyleSection(customSkill: string | null): string {
  return `\n\n${buildHumanWritingDirective(customSkill ?? undefined)}`
}

async function loadOutlineCustomInstruction(projectPath: string): Promise<string | null> {
  return loadCustomDeAiSkill(projectPath)
}

function getDeepOutlinePromptBudget(maxContextSize: number): number {
  const budget = computeContextBudget(maxContextSize)
  return budget.maxCtx - budget.responseReserve
}

function getOutlineResearchBudget(maxContextSize: number, currentContextChars: number): number {
  return Math.max(0, getDeepOutlinePromptBudget(maxContextSize) - currentContextChars)
}

function reportDeepOutlineStage(
  report: MessageContextReport,
  stage: "taskBrief" | "draft" | "selfCheck",
  promptChars: number,
  budgetChars: number | undefined,
): void {
  const stageName = stage === "taskBrief" ? "任务书" : stage === "draft" ? "正文草稿" : "自检"
  const title = `深度章纲·${stageName}阶段`
  const existing = report.items.find((item) => item.title === title)
  const withinBudget = budgetChars === undefined || promptChars <= budgetChars
  const item = existing ?? { title, status: "injected" as const, chars: promptChars, detail: "该阶段实际请求消息字数" }
  item.status = withinBudget ? "injected" : "truncated"
  item.chars = promptChars
  item.detail = `该阶段实际请求消息字数${budgetChars === undefined ? "" : `；字符预算 ${budgetChars} 字${withinBudget ? "" : "，超出预算"}`}`
  if (!existing) report.items.push(item)
}

async function getUniqueOutlinePath(outlinesDir: string, title: string): Promise<string> {
  const fileName = `${title}.md`
  const firstPath = `${outlinesDir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath
  for (let i = 2; i <= 99; i++) {
    const candidate = `${outlinesDir}/${title}-${i}.md`
    if (!(await fileExists(candidate))) return candidate
  }
  return `${outlinesDir}/${title}-${Date.now()}.md`
}

function separateThinking(text: string): { thinking: string | null; answer: string } {
  const thinkParts: string[] = []
  let answer = text.replace(/<(think|thinking)>([\s\S]*?)<\/\1>/gi, (_match, _tag, inner) => {
    thinkParts.push(String(inner).trim())
    return ""
  })

  const openMatch = answer.match(/<(think|thinking)>([\s\S]*)$/i)
  if (openMatch && openMatch.index !== undefined) {
    thinkParts.push(openMatch[2].trim())
    answer = answer.slice(0, openMatch.index)
  }

  return {
    thinking: thinkParts.length > 0 ? thinkParts.filter(Boolean).join("\n\n") : null,
    answer: answer.trim(),
  }
}

function OutlineThinkingBlock({ content, open }: { content: string; open: boolean }) {
  const lines = content.split("\n").filter((line) => line.trim())
  return (
    <div className="mb-2 rounded-md border border-dashed border-amber-500/30 bg-amber-50/50 px-3 py-2 text-xs dark:bg-amber-950/20">
      <div className="mb-1.5 flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
        <span className={open ? "animate-pulse" : undefined}>💭</span>
        <span className="font-medium">{open ? "思考中..." : "思考过程"}</span>
        <span className="text-[10px] text-amber-600/60 dark:text-amber-500/60">{lines.length} 行</span>
      </div>
      <div className="max-h-72 overflow-y-auto border-t border-amber-500/20 pt-2 pr-1 whitespace-pre-wrap break-words font-mono leading-5 text-amber-800/80 dark:text-amber-300/70">
        {content}
      </div>
    </div>
  )
}

function OutlineAssistantMessage({ msg, index, isStreaming, streamingContent, activeMessagesLength, copied, projectPath, onSaveAsOutline, onSaveAsChapterContent, onCopy, onRegenerate, onJumpToProseChat }: {
  msg: import("@/stores/outline-chat-store").OutlineChatMessage
  index: number
  isStreaming: boolean
  streamingContent: string
  activeMessagesLength: number
  copied: string | null
  projectPath: string | null
  onSaveAsOutline: (content: string) => Promise<void>
  onSaveAsChapterContent?: (content: string) => Promise<void>
  onCopy: (content: string, id: string) => void
  onRegenerate: (index: number) => Promise<void>
  onJumpToProseChat?: (content: string) => void
}) {
  const [editApplied, setEditApplied] = useState(false)
  const [editResults, setEditResults] = useState<import("@/lib/novel/agent-tools").FileEditResult[]>([])
  const [editDismissed, setEditDismissed] = useState(false)

  const displayContent = msg.content || (isStreaming && index === activeMessagesLength - 1 ? streamingContent : "")
  const { thinking, answer } = useMemo(() => separateThinking(displayContent), [displayContent])
  const actionContent = answer || displayContent

  // Parse for file edits
  const parsed = useMemo(() => {
    if (!answer) return { textContent: "", edits: [], hasEdits: false }
    const { parseAgentResponse } = require("@/lib/novel/agent-parser") as typeof import("@/lib/novel/agent-parser")
    return parseAgentResponse(answer)
  }, [answer])

  const handleApplyEdits = useCallback(async (edits: import("@/lib/novel/agent-parser").FileEditAction[]) => {
    if (!projectPath) return []
    const { applyFileEdits } = await import("@/lib/novel/agent-tools")
    const results = await applyFileEdits(projectPath, edits)
    setEditResults(results)
    setEditApplied(true)
    const { listDirectory } = await import("@/commands/fs")
    const { normalizePath } = await import("@/lib/path-utils")
    const tree = await listDirectory(normalizePath(projectPath))
    useWikiStore.getState().setFileTree(tree)
    useWikiStore.getState().bumpDataVersion()
    return results
  }, [projectPath])

  return (
    <>
      {thinking ? <OutlineThinkingBlock content={thinking} open={isStreaming} /> : null}
      <div className="prose prose-sm dark:prose-invert max-w-none">
        <ReactMarkdown>{parsed.textContent || answer}</ReactMarkdown>
      </div>
      {/* File edit preview */}
      {parsed.hasEdits && !editDismissed && projectPath && !isStreaming ? (
        <FileEditPreview
          edits={parsed.edits}
          onApply={handleApplyEdits}
          onDismiss={() => setEditDismissed(true)}
          applied={editApplied}
          results={editResults}
        />
      ) : null}
      {/* Sources */}
      {msg.contextReport && !isStreaming ? (
        <details className="mt-2 border-t pt-2">
          <summary className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <FileText className="h-3 w-3" />
            本轮材料报告（已注入 {msg.contextReport.items.filter((item) => item.status === "injected" || item.status === "style").length} 项 · 约 {msg.contextReport.promptChars ?? 0} 字）
          </summary>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {msg.contextReport.items.map((item, index) => <li key={`${item.title}-${index}`}>• [{item.status === "injected" ? "已注入" : item.status === "style" ? "风格规则" : item.status === "truncated" ? "已裁剪" : item.status === "failed" ? "读取失败" : item.status === "missing" ? "未找到" : "未注入"}] {item.title}{item.chars ? `（${item.chars} 字）` : ""}{item.detail ? `：${item.detail}` : ""}</li>)}
          </ul>
        </details>
      ) : null}
      {msg.sources && msg.sources.length > 0 && !isStreaming ? (
        <details className="mt-2 border-t pt-2">
          <summary className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <FileText className="h-3 w-3" />
            引用资料（{msg.sources.length}）
          </summary>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {msg.sources.map((src, si) => <li key={si}>• {src}</li>)}
          </ul>
        </details>
      ) : null}
      {/* Action buttons */}
      {actionContent && !isStreaming ? (
        <div className="mt-2 flex gap-2 border-t pt-2">
          {onSaveAsChapterContent && (
            <button onClick={() => void onSaveAsChapterContent(actionContent)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800">
              <Save className="h-3 w-3" /> 保存为章节内容
            </button>
          )}
          <button onClick={() => void onSaveAsOutline(actionContent)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent">
            <Save className="h-3 w-3" /> 保存为大纲
          </button>
          <button onClick={() => onCopy(actionContent, msg.id)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent">
            <Copy className="h-3 w-3" /> {copied === msg.id ? "已复制" : "复制"}
          </button>
          <button onClick={() => void onRegenerate(index)} disabled={isStreaming} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent disabled:opacity-50">
            <RefreshCw className="h-3 w-3" /> 重新生成
          </button>
          {onJumpToProseChat && looksLikeChapterOutline(actionContent) && (
            <button onClick={() => onJumpToProseChat(actionContent)} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-accent text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-800" title="把细纲带入「写作对话」输入框并打开聊天栏，在那里生成正文">
              <PenLine className="h-3 w-3" /> 去写正文
            </button>
          )}
        </div>
      ) : null}
    </>
  )
}

export function OutlineChatPanel({ onClose }: { onClose?: () => void }) {
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  // 章纲生成归属"写作"任务：任务独立模型配置（provider/API Key/endpoint/model）开启时必须覆盖主 LLM，
  // 关闭时回退主 LLM（或仅覆盖写作模型名）。此前直接用主 llmConfig，导致小说独立写作模型配置不生效。
  const outlineLlmConfig = useMemo(
    () => resolveNovelModel(llmConfig, novelConfig, "writing"),
    [llmConfig, novelConfig],
  )

  const conversations = useOutlineChatStore((s) => s.conversations)
  const activeConversationId = useOutlineChatStore((s) => s.activeConversationId)
  const streamingContent = useOutlineChatStore((s) => s.streamingContent)
  const isStreaming = useOutlineChatStore((s) => s.isStreaming)
  const loaded = useOutlineChatStore((s) => s.loaded)
  const createConversation = useOutlineChatStore((s) => s.createConversation)
  const setActiveConversation = useOutlineChatStore((s) => s.setActiveConversation)
  const addMessage = useOutlineChatStore((s) => s.addMessage)
  const replaceLastAssistant = useOutlineChatStore((s) => s.replaceLastAssistant)
  const removeLastMessage = useOutlineChatStore((s) => s.removeLastMessage)
  const deleteConversation = useOutlineChatStore((s) => s.deleteConversation)
  const setStreamingContent = useOutlineChatStore((s) => s.setStreamingContent)
  const setIsStreaming = useOutlineChatStore((s) => s.setIsStreaming)
  const loadFromDisk = useOutlineChatStore((s) => s.loadFromDisk)

  // 加载持久化的历史记录
  useEffect(() => {
    if (!loaded) {
      void loadFromDisk()
    }
  }, [loaded, loadFromDisk])

  const activeConv = conversations.find((c) => c.id === activeConversationId)
  const activeMessages = activeConv?.messages ?? []

  const [saveStatus, setSaveStatus] = useState("")
  const [copied, setCopied] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const userScrolledUpRef = useRef(false)
  const lastScrollTopRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  // Auto-scroll
  useEffect(() => {
    const container = scrollRef.current
    if (!container || userScrolledUpRef.current) return
    container.scrollTop = container.scrollHeight
    lastScrollTopRef.current = container.scrollTop
  }, [activeMessages, streamingContent])

  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    lastScrollTopRef.current = container.scrollTop
    const handleScroll = () => {
      const currentScrollTop = container.scrollTop
      const atBottom = container.scrollHeight - currentScrollTop - container.clientHeight < 50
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

  const [alertMessage, setAlertMessage] = useState<string | null>(null)
  const [sectionPreview, setSectionPreview] = useState<OutlinePreviewState | null>(null)

  const showAlert = useCallback((msg: string) => {
    setAlertMessage(msg)
    setTimeout(() => setAlertMessage(null), 4000)
  }, [])

  const handleSend = useCallback(async (inputText: string) => {
    const prompt = inputText.trim()
    if (!prompt) return
    if (!project) { showAlert("请先打开一个项目，才能使用大纲功能。"); return }
    if (isStreaming) return
    if (!hasUsableLlm(outlineLlmConfig)) { showAlert("请先配置 LLM 或小说写作任务的独立模型（API Key 和模型），才能生成大纲。"); return }

    let convId = activeConversationId
    if (!convId) {
      convId = createConversation()
    }

    const userMsg: OutlineChatMessage = { id: crypto.randomUUID(), role: "user", content: prompt }
    addMessage(convId, userMsg)

    // 正文请求误入章纲面板：给明确引导，不调用模型，避免“要正文却得到细纲”。
    if (isProseChapterRequestInOutlinePanel(prompt)) {
      addMessage(convId, { id: crypto.randomUUID(), role: "assistant", content: OUTLINE_PANEL_PROSE_GUIDANCE, sources: [] })
      return
    }

    setIsStreaming(true)
    setStreamingContent("")
    userScrolledUpRef.current = false

    let outlineSources: string[] = []
    let actualReport: MessageContextReport | undefined
    let generationStarted = false
    // 供 catch 区分"用户主动停止"与真实失败；controller 本体仍留在 try 内。
    let generationController: AbortController | null = null
    try {
      const { context, sources, report } = await loadOutlineContext(project.path, prompt, outlineLlmConfig.maxContextSize)
      let outlineContext = context
      outlineSources = [...sources]
      const reportItems = [...report.items]
      if (shouldUseWebResearch(prompt)) {
        const webResearch = await collectWebResearch({
          text: prompt,
          searchApiConfig: useWikiStore.getState().searchApiConfig,
          maxSearchResults: 5,
          maxImportedDocuments: 4,
        })
        const webResearchContext = buildWebResearchContext(webResearch)
        if (webResearchContext.markdown.trim()) {
          const researchHasContent = webResearch.searchResults.length > 0 || webResearch.importedDocuments.length > 0
          const outlineSeparator = outlineContext ? "\n\n---\n\n" : ""
          const researchMaxChars = getOutlineResearchBudget(outlineLlmConfig.maxContextSize, outlineContext.length + outlineSeparator.length)
          const injectedResearch = webResearchContext.markdown.slice(0, researchMaxChars)
          if (injectedResearch.trim()) {
            outlineContext = `${outlineContext}${outlineSeparator}${injectedResearch}`
            const isResearchClipped = injectedResearch.length < webResearchContext.markdown.length
            reportItems.push({ title: "联网研究资料", status: isResearchClipped ? "truncated" : researchHasContent ? "injected" : "missing", chars: injectedResearch.length, detail: isResearchClipped ? "按项目资料之后的剩余模型上下文预算裁剪" : researchHasContent ? undefined : "仅加入说明文字，没有可用搜索结果或网页正文" })
            outlineSources = [...outlineSources, ...webResearchContext.sources]
          } else {
            reportItems.push({ title: "联网研究资料", status: "truncated", chars: 0, detail: "模型上下文预算已由项目资料用完，联网资料未注入" })
          }
          reportItems.push(...webResearch.notes.map((note) => ({ title: "联网研究提示", status: "failed" as const, chars: 0, detail: note })))
          if (webResearch.failedUrls.length) reportItems.push({ title: "联网研究页面读取", status: "failed", chars: 0, detail: `读取失败 ${webResearch.failedUrls.length} 个页面` })
        } else {
          reportItems.push({ title: "联网研究资料", status: "not-injected", chars: 0, detail: "联网研究未返回可注入正文" })
          if (webResearch.notes.length > 0 || webResearch.failedUrls.length > 0) {
            reportItems[reportItems.length - 1] = {
              title: "联网研究资料",
              status: "failed",
              chars: 0,
              detail: [...webResearch.notes, ...webResearch.failedUrls.map((url) => `读取失败：${url}`)].join("；"),
            }
          }
          reportItems.push(...webResearch.notes.map((note) => ({ title: "联网研究提示", status: "failed" as const, chars: 0, detail: note })))
          if (webResearch.failedUrls.length) reportItems.push({ title: "联网研究页面读取", status: "failed", chars: 0, detail: `读取失败 ${webResearch.failedUrls.length} 个页面` })
        }
      }
      const allMsgs = [...(useOutlineChatStore.getState().conversations.find(c => c.id === convId)?.messages ?? [])]

      // Agent mode: detect edit intent and add file edit instructions
      const { detectEditIntent, buildAgentSystemSuffix } = await import("@/lib/novel/agent-parser")
      const hasEditIntent = detectEditIntent(prompt)
      const agentSuffix = hasEditIntent ? buildAgentSystemSuffix("outlines") : ""
      let fileListStr = ""
      if (hasEditIntent) {
        const { readScopeFileContents } = await import("@/lib/novel/agent-tools")
        const filesWithContent = await readScopeFileContents(project.path, "outlines")
        fileListStr = filesWithContent.length > 0
          ? `\n\n## 当前大纲文件内容（供修改定位）\n${filesWithContent.map(f => `### ${f.name}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
          : "\n\n## 当前大纲文件列表\n(暂无大纲文件)"
      }

      const historyMessages: ChatMessage[] = allMsgs.map(m => ({ role: m.role as "user" | "assistant", content: m.content }))
      const requestMessages: ChatMessage[] = historyMessages
      if (!reportItems.some((item) => item.title === "联网研究资料")) reportItems.push({ title: "联网研究资料", status: "not-injected", chars: 0, detail: "本轮没有可并入的联网研究正文" })
      let result = ""
      const appendToResult = (token: string) => {
        result += token
        setStreamingContent(result)
      }
      const deepStream = createDeepThinkingStreamRenderer()
      const updateDeepResult = (content: string) => {
        result = content
        setStreamingContent(result)
      }
      const appendThinkingBlock = (content: string) => updateDeepResult(deepStream.updateThinking(content))
      const controller = new AbortController()
      abortRef.current = controller
      generationController = controller
      // Add placeholder assistant message
      if (hasEditIntent) {
        reportItems.push({ title: "Agent 大纲文件内容", status: fileListStr.includes("暂无大纲文件") ? "missing" : "injected", chars: fileListStr.length, detail: fileListStr.includes("暂无大纲文件") ? "未读取到可供修改定位的文件正文" : undefined })
        if (agentSuffix) reportItems.push({ title: "Agent 文件编辑规则", status: "style", chars: agentSuffix.length })
      }
      const qmQuaiPrompt = await loadOutlineCustomInstruction(project.path)
      const humanWritingPrompt = buildHumanWritingDirective(qmQuaiPrompt ?? undefined)
      const qmQuaiItem: MessageContextReportItem = qmQuaiPrompt
        ? { title: "QM-QUAI 项目自定义规则", status: "injected", chars: qmQuaiPrompt.length, detail: "已并入 Human Writing 指令的「项目自定义写作规则」段" }
        : { title: "QM-QUAI 项目自定义规则", status: "not-injected", chars: 0, detail: "本项目没有可用的自定义规则（de-ai-skill.txt 未创建或为空）" }
      const humanWritingItem: MessageContextReportItem = { title: "Human Writing 写作风格规则", status: "injected", chars: humanWritingPrompt.length, detail: "Human Writing 常驻规则全量注入本轮 system prompt" }
      reportItems.push(qmQuaiItem, humanWritingItem)
      const outlineContextSection = outlineContext ? `\n\n以下是本轮实际加载的小说项目资料，以及（若本轮按用户要求检索）联网研究资料：\n\n${outlineContext}` : "\n\n本轮没有加载到可注入的小说项目资料或联网研究资料。"
      const styleRuleSection = buildOutlineStyleSection(qmQuaiPrompt)
      const standardSystemPrompt = `你是一个专业的小说大纲编辑助手。请根据用户的问题进行大纲相关的讨论和创作。${outlineContextSection}${styleRuleSection}${agentSuffix}${fileListStr}`
      const deepSystemPrompt = `你是一个专业的小说大纲编辑助手。根据用户要求分阶段生成大纲。${outlineContextSection}${styleRuleSection}`
      const deepPromptBudgetChars = getDeepOutlinePromptBudget(outlineLlmConfig.maxContextSize)
      const initialActualMessages = hasEditIntent
        ? fitOutlineConversationMessages(buildOutlineConversationMessages(standardSystemPrompt, requestMessages), getDeepOutlinePromptBudget(outlineLlmConfig.maxContextSize))
        : []
      const actualMessagesForReport = initialActualMessages
      actualReport = {
        ...report,
        items: reportItems,
        promptChars: hasEditIntent ? initialActualMessages.reduce((sum, message) => sum + message.content.length, 0) : 0,
        humanWritingEnabled: true,
      }
      addMessage(convId, { id: crypto.randomUUID(), role: "assistant", content: "", sources: outlineSources, contextReport: actualReport })

      if (hasEditIntent) {
        const chatMessages = actualMessagesForReport

        let thinkingOpen = false
        const appendReasoning = (token: string) => {
          if (!token) return
          if (!thinkingOpen) {
            thinkingOpen = true
            appendToResult("<think>")
          }
          appendToResult(token)
        }
        const closeReasoning = () => {
          if (!thinkingOpen) return
          thinkingOpen = false
          appendToResult("</think>")
        }

        generationStarted = true
        await streamChat(outlineLlmConfig, chatMessages, {
          onToken: (token) => {
            closeReasoning()
            appendToResult(token)
          },
          onReasoningToken: appendReasoning,
          onDone: () => {
            closeReasoning()
          },
          onError: (error) => {
            closeReasoning()
            // 流式出错时 streamChat 正常返回、不抛异常，必须在这里把错误写进对话，
            // 否则表现为"秒断且无提示"。
            const detail = describeOutlineGenerationError(error)
            appendToResult(`\n\n> ⚠️ **章纲生成中断**：${detail}\n>\n> 可检查模型设置（接口地址 / API Key / 模型 / 网络）后重试。`)
            showAlert(`章纲生成中断：${detail}`)
          },
        }, controller.signal, { reasoning: resolveUserVisibleReasoning(outlineLlmConfig.reasoning) })
        actualReport.promptChars = chatMessages.reduce((sum, message) => sum + message.content.length, 0)
      } else {
        generationStarted = true
        await runDeepOutlineGeneration(
          {
            llmConfig: outlineLlmConfig,
            userRequest: prompt,
            context: outlineContext,
            historyMessages: requestMessages,
            systemPrompt: deepSystemPrompt,
            contextReport: `${actualReport.items.map((item) => `[${item.status}] ${item.title}${item.detail ? `：${item.detail}` : ""}`).join("\n")}`,
            contextBudgetChars: deepPromptBudgetChars,
          },
          {
            onThinking: appendThinkingBlock,
            onFinalContent: (content) => updateDeepResult(deepStream.appendFinal(content)),
            onPromptReport: (promptChars) => { if (actualReport) actualReport.promptChars = promptChars },
            onStagePromptReport: (stage, promptChars) => {
              if (!actualReport) return
              reportDeepOutlineStage(actualReport, stage, promptChars, deepPromptBudgetChars)
            },
            onStagePromptBudgetReport: (stage, promptChars, budgetChars) => {
              if (actualReport) reportDeepOutlineStage(actualReport, stage, promptChars, budgetChars)
            },
          },
          undefined,
          controller.signal,
        )
      }

      // 输出形似章节细纲时，在末尾追加“去写作对话写正文”的下一步引导
      const finalContent = looksLikeChapterOutline(result) ? `${result}\n${OUTLINE_PANEL_OUTLINE_DONE_HINT}` : result
      replaceLastAssistant(convId, finalContent, outlineSources, actualReport)
      setStreamingContent("")
    } catch (err) {
      // 用户主动停止时保留已有内容、不打扰；真实失败必须提示（此前 catch {} 静默吞错）。
      const wasAborted = generationController?.signal.aborted === true
      const failureNote = outlineGenerationFailureNote(err, wasAborted)
      const partial = useOutlineChatStore.getState().streamingContent
      if (partial) {
        replaceLastAssistant(convId!, `${partial}${failureNote}`, outlineSources, actualReport)
      } else if (generationStarted && actualReport) {
        replaceLastAssistant(convId!, failureNote.replace(/^\n\n/, ""), outlineSources, actualReport)
      } else {
        removeLastMessage(convId!)
      }
      if (failureNote) showAlert(`章纲生成中断：${describeOutlineGenerationError(err)}`)
      setStreamingContent("")
    } finally {
      setIsStreaming(false)
      abortRef.current = null
    }
  }, [project, isStreaming, outlineLlmConfig, activeConversationId, createConversation, addMessage, replaceLastAssistant, removeLastMessage, setIsStreaming, setStreamingContent, showAlert])

  const handleGenerateSection = useCallback((title: string, requestHint: string) => {
    void handleSend(`请继续生成「${title}」。${requestHint} 请基于已有大纲、章节内容和项目记忆直接输出该分项内容，结构清晰，可保存为大纲。`)
  }, [handleSend])

  const handleSelectSection = useCallback(async (config: { key: string; title: string; requestHint: string }) => {
    if (!project) {
      showAlert("请先打开一个项目，才能查看大纲内容。")
      return
    }
    const preview = await loadOutlineSectionPreview(project.path, selectedFile, config)
    setSectionPreview(preview)
    if (preview.empty) {
      showAlert(`当前还没有「${config.title}」内容，可以点击下方面板中的“生成/补全”。`)
    }
  }, [project, selectedFile, showAlert])

  const handleStop = useCallback(() => {
    abortRef.current?.abort()
    // Force stop streaming state immediately in case abort doesn't trigger catch
    const partial = useOutlineChatStore.getState().streamingContent
    if (partial && activeConversationId) {
      replaceLastAssistant(activeConversationId, partial)
    }
    setStreamingContent("")
    setIsStreaming(false)
    abortRef.current = null
  }, [activeConversationId, replaceLastAssistant, setStreamingContent, setIsStreaming])

  const handleRegenerate = useCallback(async (msgIndex: number) => {
    if (!project || isStreaming || !activeConversationId) return
    if (!hasUsableLlm(outlineLlmConfig)) return

    // Remove messages from msgIndex onwards
    const conv = useOutlineChatStore.getState().conversations.find(c => c.id === activeConversationId)
    if (!conv) return
    const targetMessages = conv.messages.slice(0, msgIndex)

    // Update store
    useOutlineChatStore.setState((s) => ({
      conversations: s.conversations.map(c =>
        c.id === activeConversationId ? { ...c, messages: targetMessages } : c
      ),
    }))

    setIsStreaming(true)
    setStreamingContent("")
    userScrolledUpRef.current = false

    let outlineSources: string[] = []
    let finalReport: MessageContextReport | undefined
    let generationController: AbortController | null = null
    try {
      const lastUserRequest = [...targetMessages].reverse().find((message) => message.role === "user")?.content ?? "请基于已有大纲重新生成。"
      const { context, sources, report } = await loadOutlineContext(project.path, lastUserRequest, outlineLlmConfig.maxContextSize)
      let outlineContext = context
      let reportItems = [...report.items]
      outlineSources = [...sources]
      const qmQuaiPrompt = await loadOutlineCustomInstruction(project.path)
      reportItems.push(qmQuaiPrompt
        ? { title: "QM-QUAI 项目自定义规则", status: "injected", chars: qmQuaiPrompt.length, detail: "已并入 Human Writing 指令的「项目自定义写作规则」段，最终以各阶段预算及实际消息为准" }
        : { title: "QM-QUAI 项目自定义规则", status: "not-injected", chars: 0, detail: "本项目没有可用的自定义规则（de-ai-skill.txt 未创建或为空）" })
      if (shouldUseWebResearch(lastUserRequest)) {
        const webResearch = await collectWebResearch({
          text: lastUserRequest,
          searchApiConfig: useWikiStore.getState().searchApiConfig,
          maxSearchResults: 5,
          maxImportedDocuments: 4,
        })
        const webResearchContext = buildWebResearchContext(webResearch)
        const researchHasContent = webResearch.searchResults.length > 0 || webResearch.importedDocuments.length > 0
        const remainingChars = getOutlineResearchBudget(outlineLlmConfig.maxContextSize, outlineContext.length + (outlineContext ? "\n\n---\n\n".length : 0))
        const injectedResearch = webResearchContext.markdown.slice(0, remainingChars)
        if (injectedResearch.trim()) {
          outlineContext = [outlineContext, injectedResearch].filter(Boolean).join("\n\n---\n\n")
          const isResearchClipped = injectedResearch.length < webResearchContext.markdown.length
          reportItems.push({ title: "联网研究资料", status: isResearchClipped ? "truncated" : researchHasContent ? "injected" : "missing", chars: injectedResearch.length, detail: isResearchClipped ? "已加入阶段输入上下文，但各阶段仍会按请求预算裁剪" : researchHasContent ? "已加入阶段输入上下文" : "仅加入说明文字，没有可用搜索结果或网页正文" })
          outlineSources = [...outlineSources, ...webResearchContext.sources]
          reportItems.push(...webResearch.notes.map((note) => ({ title: "联网研究提示", status: "failed" as const, chars: 0, detail: note })))
          if (webResearch.failedUrls.length) reportItems.push({ title: "联网研究页面读取", status: "failed", chars: 0, detail: `读取失败 ${webResearch.failedUrls.length} 个页面` })
        } else {
          reportItems.push({ title: "联网研究资料", status: webResearchContext.markdown.trim() ? "truncated" : webResearch.notes.length > 0 || webResearch.failedUrls.length > 0 ? "failed" : "missing", chars: 0, detail: webResearchContext.markdown.trim() ? "模型上下文预算无剩余空间" : [...webResearch.notes, ...webResearch.failedUrls.map((url) => `读取失败：${url}`)].join("；") || "本次检索没有返回可注入内容" })
          reportItems.push(...webResearch.notes.map((note) => ({ title: "联网研究提示", status: "failed" as const, chars: 0, detail: note })))
          if (webResearch.failedUrls.length) reportItems.push({ title: "联网研究页面读取", status: "failed", chars: 0, detail: `读取失败 ${webResearch.failedUrls.length} 个页面` })
        }
      }
      if (!reportItems.some((item) => item.title === "联网研究资料")) {
        reportItems.push({ title: "联网研究资料", status: "not-injected", chars: 0, detail: "本轮没有可并入的联网研究正文" })
      }
      const chatMessages: ChatMessage[] = targetMessages.map(m => ({ role: m.role as "user" | "assistant", content: m.content }))

      let result = ""
      const deepStream = createDeepThinkingStreamRenderer()
      const updateDeepResult = (content: string) => {
        result = content
        setStreamingContent(result)
      }
      const appendThinkingBlock = (content: string) => updateDeepResult(deepStream.updateThinking(content))
      const controller = new AbortController()
      abortRef.current = controller
      generationController = controller
      finalReport = { ...report, items: reportItems }
      const outlineContextSection = outlineContext ? `\n\n以下是本轮实际加载的小说项目资料，以及（若本轮按用户要求检索）联网研究资料：\n\n${outlineContext}` : "\n\n本轮没有加载到可注入的小说项目资料或联网研究资料。"
      const deepSystemPrompt = `你是一个专业的小说大纲编辑助手。根据用户要求分阶段生成大纲。${outlineContextSection}${buildOutlineStyleSection(qmQuaiPrompt)}`
      const deepPromptBudgetChars = getDeepOutlinePromptBudget(outlineLlmConfig.maxContextSize)
      finalReport.promptChars = deepSystemPrompt.length
      const humanWritingDirective = buildHumanWritingDirective(qmQuaiPrompt ?? undefined)
      const humanWritingItem: MessageContextReportItem = { title: "Human Writing 写作风格规则", status: "injected", chars: humanWritingDirective.length, detail: "Human Writing 常驻规则全量注入深度章纲各阶段 system prompt" }
      if (!finalReport.items.some((item) => item.title === humanWritingItem.title)) finalReport.items.push(humanWritingItem)
      finalReport.humanWritingEnabled = true
      addMessage(activeConversationId, { id: crypto.randomUUID(), role: "assistant", content: "", sources: outlineSources, contextReport: finalReport })

      await runDeepOutlineGeneration(
        {
          llmConfig: outlineLlmConfig,
          userRequest: lastUserRequest,
          context: outlineContext,
          historyMessages: chatMessages,
          systemPrompt: deepSystemPrompt,
          contextReport: `${finalReport.items.map((item) => `[${item.status}] ${item.title}${item.detail ? `：${item.detail}` : ""}`).join("\n")}`,
          contextBudgetChars: deepPromptBudgetChars,
        },
        {
          onThinking: appendThinkingBlock,
          onFinalContent: (content) => updateDeepResult(deepStream.appendFinal(content)),
          onPromptReport: (promptChars) => { if (finalReport) finalReport.promptChars = promptChars },
          onStagePromptReport: (stage, promptChars) => {
            if (!finalReport) return
            reportDeepOutlineStage(finalReport, stage, promptChars, deepPromptBudgetChars)
          },
          onStagePromptBudgetReport: (stage, promptChars, budgetChars) => {
            if (finalReport) reportDeepOutlineStage(finalReport, stage, promptChars, budgetChars)
          },
        },
        undefined,
        controller.signal,
      )

      // 同 handleSend：细纲类输出末尾追加“去写作对话写正文”引导
      const regeneratedContent = looksLikeChapterOutline(result) ? `${result}\n${OUTLINE_PANEL_OUTLINE_DONE_HINT}` : result
      replaceLastAssistant(activeConversationId, regeneratedContent, outlineSources, finalReport)
      setStreamingContent("")
    } catch (err) {
      // 用户主动停止时保留已有内容；真实失败必须提示（此前 catch {} 静默吞错）。
      const wasAborted = generationController?.signal.aborted === true
      const failureNote = outlineGenerationFailureNote(err, wasAborted)
      const partial = useOutlineChatStore.getState().streamingContent
      if (partial && finalReport) replaceLastAssistant(activeConversationId, `${partial}${failureNote}`, outlineSources, finalReport)
      else if (finalReport) replaceLastAssistant(activeConversationId, failureNote.replace(/^\n\n/, ""), outlineSources, finalReport)
      else replaceLastAssistant(activeConversationId, failureNote.replace(/^\n\n/, ""))
      if (failureNote) showAlert(`章纲生成中断：${describeOutlineGenerationError(err)}`)
      setStreamingContent("")
    } finally {
      setIsStreaming(false)
      abortRef.current = null
    }
  }, [project, isStreaming, outlineLlmConfig, activeConversationId, addMessage, replaceLastAssistant, setIsStreaming, setStreamingContent, showAlert])

  const handleCopy = useCallback((content: string, id: string) => {
    navigator.clipboard.writeText(content).then(() => {
      setCopied(id)
      setTimeout(() => setCopied(null), 2000)
    }).catch(() => {})
  }, [])

  const handleSaveAsOutline = useCallback(async (content: string) => {
    if (!project) return
    setSaveStatus("保存中...")
    try {
      const pp = normalizePath(project.path)
      const outlinesDir = `${pp}/wiki/outlines`
      await createDirectory(outlinesDir)
      const existingFiles = await listDirectory(outlinesDir).catch(() => [])
      const existingTitles = existingFiles
        .filter((file) => file.name.endsWith(".md"))
        .map((file) => file.name.replace(/\.md$/i, "").trim())
        .filter(Boolean)
      const draft = prepareOutlineSaveDraft(content, existingTitles)
      const outlinePath = await getUniqueOutlinePath(outlinesDir, draft.title)
      const fileName = outlinePath.split("/").pop()?.replace(/\.md$/, "") ?? draft.title
      const body = draft.content.replace(/^#\s+.+(?:\r?\n){1,2}/, "").trim()
      const mdContent = `---\ntype: outline\ntitle: "${fileName}"\n---\n\n# ${fileName}\n\n${body}\n`
      await writeFile(outlinePath, mdContent)
      const tree = await listDirectory(pp)
      useWikiStore.getState().setFileTree(tree)
      useWikiStore.getState().bumpDataVersion()
      setSaveStatus(`已保存：${fileName}`)
    } catch (err) {
      setSaveStatus(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [project])

  const handleSaveAsChapterContent = useCallback(async (content: string) => {
    if (!project) return
    if (!selectedFile || !selectedFile.endsWith(".md")) {
      setSaveStatus("保存失败：请先在左侧「知识树」中选中你要保存到的章节文档（.md）")
      return
    }
    setSaveStatus("保存中...")
    try {
      const existing = await readFile(selectedFile).catch(() => "")
      const match = existing.match(/^(---[\s\S]*?---)([\s\S]*)$/)
      let newContent = content
      if (match) {
         const oldBody = match[2].trim()
         newContent = `${match[1]}\n\n${oldBody ? oldBody + "\n\n" : ""}${content}\n`
      } else {
         const oldBody = existing.trim()
         newContent = `${oldBody ? oldBody + "\n\n" : ""}${content}\n`
      }
      await writeFile(selectedFile, newContent)
      useWikiStore.getState().bumpDataVersion()
      const fileName = selectedFile.split(/[/\\]/).pop() ?? "当前文件"
      setSaveStatus(`已追加至正文：${fileName}`)
    } catch (err) {
      setSaveStatus(`保存失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [project, selectedFile])

  // 跨面板跳转：把细纲带入「写作对话」输入框并打开聊天栏。
  // ChatPanel 挂载在写作工作区的聊天 dock；若当前不在写作视图，预填内容会保留，
  // 等用户回到写作视图、ChatPanel 挂载时自动消费。
  const jumpToWritingChat = useCallback((outlineContent: string) => {
    const trimmed = outlineContent.trim()
    if (!trimmed) return
    useChatStore.getState().setPendingInput(`请根据以下章节细纲生成正文：\n\n${trimmed}`)
    useWikiStore.getState().setChatExpanded(true)
  }, [])

  return (
    <div className="flex h-full flex-col border-border bg-background">
      {/* Header with conversation tabs */}
      <div className="flex items-center gap-1 border-b px-2 py-1.5 overflow-x-auto">
        <button
          onClick={() => { createConversation() }}
          className="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
          title="新建大纲对话"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        {conversations.map((conv) => (
          <button
            key={conv.id}
            onClick={() => setActiveConversation(conv.id)}
            className={`group shrink-0 flex items-center gap-1 rounded px-2 py-1 text-xs ${
              conv.id === activeConversationId ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50"
            }`}
          >
            <span className="max-w-[100px] truncate">{conv.title}</span>
            <Trash2
              className="h-3 w-3 opacity-0 group-hover:opacity-100 hover:text-destructive"
              onClick={(e) => { e.stopPropagation(); deleteConversation(conv.id) }}
            />
          </button>
        ))}
        <div className="ml-auto flex items-center gap-1">
          {saveStatus && <span className="text-xs text-muted-foreground">{saveStatus}</span>}
          {onClose ? (
            <button onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-accent">
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Alert banner */}
      {alertMessage ? (
        <div className="border-b bg-amber-50 px-3 py-1.5 text-xs text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
          {alertMessage}
        </div>
      ) : null}

      {sectionPreview ? (
        <div className="border-b bg-muted/30 px-3 py-2">
          <div className="mb-2 flex items-center gap-2">
            <div className="text-sm font-medium">{sectionPreview.title}</div>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleGenerateSection(sectionPreview.title, sectionPreview.requestHint)}
                disabled={isStreaming}
                className="rounded border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
              >
                {sectionPreview.empty ? "生成" : "补全/重生成"}
              </button>
              <button
                type="button"
                onClick={() => setSectionPreview(null)}
                className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
              >
                收起
              </button>
            </div>
          </div>
          {sectionPreview.empty ? (
            <div className="rounded-md border border-dashed px-3 py-3 text-xs text-muted-foreground">
              暂未找到已写好的「{sectionPreview.title}」内容。你可以直接点击“生成”让 AI 创建，之后也可保存为大纲继续迭代。
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto rounded-md border bg-background px-3 py-2">
              <div className="prose prose-sm dark:prose-invert max-w-none">
                <ReactMarkdown>{sectionPreview.content}</ReactMarkdown>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* Messages */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2 space-y-3">
        {activeMessages.length === 0 && !isStreaming ? (
          <p className="text-center text-xs text-muted-foreground py-8">
            输入关于大纲的问题或指令，AI 会基于当前大纲和章节内容进行回答和创作。
          </p>
        ) : null}
        {activeMessages.map((msg, i) => (
          <div key={msg.id} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${
              msg.role === "user"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-foreground"
            }`}>
              {msg.role === "assistant" ? (
                <OutlineAssistantMessage
                  msg={msg}
                  index={i}
                  isStreaming={isStreaming}
                  streamingContent={streamingContent}
                  activeMessagesLength={activeMessages.length}
                  copied={copied}
                  projectPath={project?.path ?? null}
                  onSaveAsOutline={handleSaveAsOutline}
                  onSaveAsChapterContent={handleSaveAsChapterContent}
                  onCopy={handleCopy}
                  onRegenerate={handleRegenerate}
                  onJumpToProseChat={jumpToWritingChat}
                />
              ) : (
                <span>{msg.content}</span>
              )}
            </div>
          </div>
        ))}
        {isStreaming && streamingContent && activeMessages.length > 0 && activeMessages[activeMessages.length - 1]?.content === "" ? null : (
          isStreaming && streamingContent && activeMessages[activeMessages.length - 1]?.role !== "assistant" ? (
            <div className="flex justify-start">
              <div className="max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm text-foreground">
                <div className="prose prose-sm dark:prose-invert max-w-none">
                  <ReactMarkdown>{streamingContent}</ReactMarkdown>
                </div>
              </div>
            </div>
          ) : null
        )}
      </div>

      {/* Input */}
      <div className="border-t px-3 py-2">
        <div className="mb-2 flex flex-wrap gap-1.5">
          {OUTLINE_SECTION_GENERATION_CONFIGS.map((config) => (
            <button
              key={config.key}
              type="button"
              onClick={() => void handleSelectSection(config)}
              disabled={isStreaming}
              className={`rounded border px-2 py-1 text-xs disabled:opacity-50 ${
                sectionPreview?.key === config.key
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border text-foreground hover:bg-accent"
              }`}
            >
              {config.title}
            </button>
          ))}
        </div>
      </div>
      <ChatInput
        onSend={(text) => void handleSend(text)}
        onStop={handleStop}
        isStreaming={isStreaming}
        placeholder="输入关于大纲的问题..."
        leadingControls={<ChatDockControls />}
      />
    </div>
  )
}
