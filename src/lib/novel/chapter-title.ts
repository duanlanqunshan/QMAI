import type { LlmConfig } from "@/stores/wiki-store"
import { listDirectory, readFile } from "@/commands/fs"
import { streamChat } from "@/lib/llm-client"
import { parseFrontmatter } from "@/lib/frontmatter"
import type { ContextPack } from "./context-engine"

export type ChapterTitleSource = "user" | "outline" | "existing" | "generated" | "fallback"

export interface ChapterTitleInfo {
  title: string | null
  source: ChapterTitleSource
  candidates: string[]
}

export interface ChapterTitleGenerationInput {
  llmConfig: LlmConfig
  chapterNumber: number
  finalContent: string
  taskBrief: string
  contextPack: ContextPack
  existingTitles?: string[]
  streamChat: typeof streamChat
  signal?: AbortSignal
}

const GENERIC_TITLES = new Set([
  "暗流涌动",
  "风起云涌",
  "危机四伏",
  "真相大白",
  "命运转折",
  "新的危机",
  "未命名章节",
  "新章节",
])

function normalizeTitleForComparison(title: string): string {
  return title.replace(/[\s#《》〈〉「」『』【】\[\]（）()，。、：:；;！？!?·\-—_]/g, "").toLowerCase()
}

export function isPlaceholderChapterTitle(title: string): boolean {
  const normalized = title.trim().replace(/^#+\s*/, "").replace(/\s+/g, " ")
  if (!normalized) return true
  if (/^chapter\s*\d+$/i.test(normalized)) return true
  if (/^(未命名章节|新章节)$/.test(normalized)) return true
  const chapterToken = "第\\s*[\\d一二三四五六七八九十百〇零两]+\\s*章"
  return new RegExp(`^${chapterToken}(?:\\s+${chapterToken})?$`, "u").test(normalized)
}

export function extractUserSpecifiedChapterTitle(userRequest: string): string | null {
  const match = userRequest.match(/(?:章节名称|本章标题|章节标题)\s*[:：]\s*([^\n]+)/)
  const raw = match?.[1]?.trim()
  if (!raw || isPlaceholderChapterTitle(raw)) return null
  return sanitizeChapterTitleCandidates(raw)[0] ?? null
}

export function sanitizeChapterTitleCandidates(rawText: string, existingTitles: string[] = []): string[] {
  const used = new Set(existingTitles.map(normalizeTitleForComparison).filter(Boolean))
  const result: string[] = []
  const withoutThinking = rawText.replace(/<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, "")
  for (const rawLine of withoutThinking.split(/\r?\n/)) {
    let title = rawLine.trim()
      .replace(/^\s*(?:\d+[.)、]|[-*•])\s*/, "")
      .replace(/^(?:章节名称|本章标题|章节标题)\s*[:：]\s*/, "")
      .replace(/^#+\s*/, "")
      .replace(/^[《〈「『【\["']+|[》〉」』】\]"']+$/g, "")
      .replace(/^第\s*[\d一二三四五六七八九十百〇零两]+\s*章\s*/, "")
      .replace(/[。；;，,\s]+$/g, "")
      .trim()
    if (!title || isPlaceholderChapterTitle(title) || GENERIC_TITLES.has(title)) continue
    if (title.length < 2 || title.length > 24) continue
    const normalized = normalizeTitleForComparison(title)
    if (!normalized || used.has(normalized)) continue
    used.add(normalized)
    result.push(title)
    if (result.length >= 3) break
  }
  return result
}

export function buildChapterTitlePrompt(input: {
  chapterNumber: number
  finalContent: string
  taskBrief: string
  contextPack: ContextPack
  existingTitles?: string[]
}): string {
  const existing = (input.existingTitles ?? []).filter((title) => !isPlaceholderChapterTitle(title)).slice(-5)
  return `请为第${input.chapterNumber}章拟定 3 个候选章节名称。只输出 3 行，每行一个名称，不要解释，不要输出正文，不要加 Markdown 标题。

命名依据优先级：
1. 最终正文的核心冲突、独特证据、人物选择与章末钩子（最重要）。
2. 章纲任务书里的章节目标、必须完成项和本章在卷幕中的功能。
3. 项目灵魂与正文风格，标题必须像这个项目，不用通用网文模板。
4. 既有章节标题的长度和句式风格；不得与既有标题重复。

硬性要求：
- 默认 4～12 个汉字，项目已有风格明显不同时可适度调整。
- 不使用「暗流涌动」「风起云涌」「危机四伏」「真相大白」「命运转折」等空泛模板。
- 不要泄露后续章节才揭示的真相，不拿未来事件命名。
- 不用纯章号，不使用「第${input.chapterNumber}章 第${input.chapterNumber}章」这类重复形式。

【项目灵魂】
${input.contextPack.soulDoc.slice(0, 2500) || "未提供"}

【写作风格】
${input.contextPack.writingStyle.slice(0, 1500) || "未提供"}

【卷幕与大纲定位】
${input.contextPack.outline.slice(0, 5000) || "未提供"}

【既有章节标题样本】
${existing.length > 0 ? existing.join("、") : "暂无可参考标题"}

【本章章纲与写作任务书】
${input.taskBrief.slice(0, 6000) || "未提供"}

【最终正文】
${input.finalContent.slice(0, 10000)}`
}

export async function generateChapterTitleCandidates(input: ChapterTitleGenerationInput): Promise<string[]> {
  const timeoutController = new AbortController()
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (input.signal?.aborted) return []
  input.signal?.addEventListener("abort", abort, { once: true })
  timeoutController.signal.addEventListener("abort", abort, { once: true })

  let output = ""
  let failed = false
  let stallId = setTimeout(() => timeoutController.abort(), 45_000)
  const totalId = setTimeout(() => timeoutController.abort(), 90_000)
  const noteActivity = () => {
    if (timeoutController.signal.aborted) return
    clearTimeout(stallId)
    stallId = setTimeout(() => timeoutController.abort(), 45_000)
  }
  try {
    await input.streamChat(
      input.llmConfig,
      [{ role: "user", content: buildChapterTitlePrompt(input) }],
      {
        onToken: (token) => {
          noteActivity()
          output += token
        },
        onReasoningToken: noteActivity,
        onDone: () => undefined,
        onError: () => { failed = true },
      },
      controller.signal,
      { max_tokens: 512, temperature: 0.6, reasoning: { mode: "low" } },
    )
  } catch {
    failed = true
  } finally {
    clearTimeout(stallId)
    clearTimeout(totalId)
    input.signal?.removeEventListener("abort", abort)
  }
  if (failed || timeoutController.signal.aborted) return []
  return sanitizeChapterTitleCandidates(output, input.existingTitles)
}

function stripChapterNumberPrefix(title: string): string {
  return title.replace(/^第\s*[\d一二三四五六七八九十百〇零两]+\s*章\s*/, "").trim()
}

function extractExistingTitle(content: string): string | null {
  const { frontmatter, body } = parseFrontmatter(content)
  const heading = body.match(/^#\s+(.+?)\s*$/m)?.[1]?.trim()
  const fmTitle = typeof frontmatter?.title === "string" ? String(frontmatter.title).trim() : ""
  const fullTitle = heading || fmTitle
  if (!fullTitle || isPlaceholderChapterTitle(fullTitle)) return null
  const title = stripChapterNumberPrefix(fullTitle)
  return title && !isPlaceholderChapterTitle(title) ? title : null
}

export async function loadStoredChapterTitle(projectPath: string, chapterNumber: number): Promise<string | null> {
  try {
    const { findChapterFileByNumber } = await import("./chapter-utils")
    const chapterPath = await findChapterFileByNumber(projectPath, chapterNumber)
    if (!chapterPath) return null
    return extractExistingTitle(await readFile(chapterPath))
  } catch {
    return null
  }
}

export async function listMeaningfulChapterTitles(projectPath: string, currentChapterNumber: number): Promise<string[]> {
  try {
    const tree = await listDirectory(`${projectPath.replace(/\\/g, "/")}/wiki/chapters`)
    const files = tree.filter((node) => !node.is_dir && node.name.toLowerCase().endsWith(".md"))
    const titles: string[] = []
    for (const file of files) {
      if (new RegExp(`(?:chapter[-_\\s]*0*${currentChapterNumber}(?!\\d)|第\\s*0*${currentChapterNumber}\\s*章)`, "i").test(file.name)) continue
      try {
        const title = extractExistingTitle(await readFile(file.path))
        if (title && !titles.includes(title)) titles.push(title)
      } catch {
        // 单个章节损坏不阻断其他标题样本收集
      }
    }
    return titles.slice(-5)
  } catch {
    return []
  }
}
