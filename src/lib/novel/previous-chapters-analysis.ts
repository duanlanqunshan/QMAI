import type { LlmConfig } from "@/stores/wiki-store"
import { readFile } from "@/commands/fs"
import { searchWiki } from "@/lib/search"

export interface PreviousChapterAnalysis {
  chapterNumber: number
  summary: string
  keyPoints: string[]
  ending: string
  characterStates: string[]
  plotProgress: string
}

// ── 前情分析缓存 ──────────────────────────────────────────
// 同一项目同一章节号重复跑深度写作时，前情分析（读前3章 + 调 LLM 分析）
// 不应每次都重新跑。引入 LRU 缓存：键 = projectPath + chapterNumber +
// analysisCount + 章节内容指纹；任一源章节被改写会让指纹变化、缓存失效。
//
// 没有 statFile 命令时退化用"内容长度 + 末尾 500 字"作为内容指纹：
// 章节末尾改了/末尾没变但插入了大段都会触发失效；纯开头/中段重排只要不影响
// 末尾 500 字长度也认为复用缓存即可（前情分析主要关心"上一章结尾" + 全章
// 大致走向，写作过程极少会回过来改前几章开头中段）。
//
// 缓存只在本进程内有效（内存 Map），不持久化。
// 上限 16 条足够覆盖常见"反复写第 N 章" 的反复迭代；多了也只会淘汰最旧条目。

const MAX_CACHE_ENTRIES = 16
const FINGERPRINT_TAIL_CHARS = 500

interface CachedAnalysis {
  fingerprint: string
  text: string
}

const analysisCache = new Map<string, CachedAnalysis>()

function makeCacheKey(projectPath: string, currentChapterNumber: number, analysisCount: number): string {
  return `${projectPath}|${currentChapterNumber}|${analysisCount}`
}

async function buildFingerprint(
  projectPath: string,
  currentChapterNumber: number,
  analysisCount: number,
): Promise<string> {
  // 用每章文件路径 + 内容长度 + 末尾 N 字符作为失效指纹；任意一章被改写
  // 都会让指纹变化；纯开头改动不会触发失效但也不影响分析质量。
  const parts: string[] = []
  for (let i = Math.max(1, currentChapterNumber - analysisCount); i < currentChapterNumber; i++) {
    try {
      const results = await searchWiki(projectPath, `chapter_number:${i}`)
      if (results.length > 0) {
        const path = results[0].path
        try {
          const content = await readFile(path)
          const tail = content.length > FINGERPRINT_TAIL_CHARS
            ? content.slice(-FINGERPRINT_TAIL_CHARS)
            : content
          parts.push(`${path}#${content.length}#${tail.replace(/\s+/g, "")}`)
        } catch {
          parts.push(`${path}#unreadable`)
        }
      }
    } catch {
      // 忽略读取失败
    }
  }
  return parts.join("|")
}

function touchCache(key: string, entry: CachedAnalysis): void {
  // Map 的迭代顺序是插入顺序；删除再 set 即可把条目放回最末（最新）。
  analysisCache.delete(key)
  analysisCache.set(key, entry)
  // 淘汰最旧条目
  while (analysisCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = analysisCache.keys().next().value
    if (oldestKey === undefined) break
    analysisCache.delete(oldestKey)
  }
}

export function clearPreviousChapterAnalysisCache(): void {
  analysisCache.clear()
}

// 仅供测试使用：允许外部打探条目数以断言 LRU 行为。
export function __getPreviousChapterAnalysisCacheSizeForTest(): number {
  return analysisCache.size
}

/**
 * 读取并分析前几章的完整内容
 */
export async function analyzePreviousChapters(
  projectPath: string,
  currentChapterNumber: number,
  llmConfig: LlmConfig,
  analysisCount: number = 3,
  signal?: AbortSignal,
  reasoning?: { mode: "off" | "low" | "medium" | "high" | "max" | "auto" | "custom"; budgetTokens?: number },
): Promise<string> {
  if (currentChapterNumber <= 1) return ""

  const cacheKey = makeCacheKey(projectPath, currentChapterNumber, analysisCount)
  const fingerprint = await buildFingerprint(projectPath, currentChapterNumber, analysisCount)

  // 缓存命中：直接返回上一次的分析文本，跳过读全文 + LLM 调用（省下 60-90s）
  const cached = analysisCache.get(cacheKey)
  if (cached && cached.fingerprint === fingerprint) {
    return cached.text
  }

  const previousChapters: Array<{ number: number; content: string }> = []

  // 读取前N章的完整内容
  for (let i = Math.max(1, currentChapterNumber - analysisCount); i < currentChapterNumber; i++) {
    try {
      const results = await searchWiki(projectPath, `chapter_number:${i}`)
      if (results.length > 0) {
        const content = await readFile(results[0].path)
        const bodyStart = content.indexOf("---", 4)
        const body = bodyStart >= 0 ? content.slice(bodyStart + 3).trim() : content
        previousChapters.push({ number: i, content: body })
      }
    } catch {
      // 忽略读取失败的章节
    }
  }

  if (previousChapters.length === 0) return ""

  // 构建分析prompt
  const analysisPrompt = buildPreviousChaptersAnalysisPrompt(previousChapters, currentChapterNumber)

  // 调用LLM分析
  const { streamChat } = await import("@/lib/llm-client")
  let analysis = ""

  await streamChat(
    llmConfig,
    [{ role: "user", content: analysisPrompt }],
    {
      onToken: (token) => { analysis += token },
      onDone: () => {},
      onError: () => {},
    },
    signal,
    reasoning ? { reasoning } : undefined,
  )

  const trimmed = analysis.trim()
  // 写回缓存；缓存命中时已经提前 return 不会走到这里。
  touchCache(cacheKey, { fingerprint, text: trimmed })
  return trimmed
}

function buildPreviousChaptersAnalysisPrompt(
  chapters: Array<{ number: number; content: string }>,
  currentChapterNumber: number,
): string {
  const chaptersText = chapters.map(ch =>
    `## 第${ch.number}章完整正文\n\n${ch.content}`
  ).join("\n\n---\n\n")

  return `你是小说前情分析专家。请仔细阅读并分析以下章节的完整正文，为第${currentChapterNumber}章的写作提供准确的前情上下文。

**分析要求**：
1. **逐章摘要**：用2-3句话总结每一章的核心剧情和关键事件
2. **关键节点提取**：列出重要的剧情转折、冲突、决策和伏笔
3. **最近一章详细分析**（第${currentChapterNumber - 1}章）：
   - 章节结尾：最后发生了什么？人物在做什么？场景在哪里？
   - 人物状态：每个出场人物的当前状态、情绪、处境
   - 剧情推进：本章推进了什么主线/支线？
   - 未解伏笔：有哪些伏笔被提及但未回收？
4. **连贯性要点**：第${currentChapterNumber}章开头必须衔接什么？

**注意**：
- 必须基于实际正文内容，不要脑补
- 保留细节（人物对话、动作、场景描述）
- 关注逻辑链条：因果关系、时间顺序、空间位置

---

${chaptersText}

---

请按照上述4点要求输出分析结果。`
}
