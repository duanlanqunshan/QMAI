/**
 * 具体数据源实现
 * 将原有的数据获取函数重构为数据源对象
 */

import { readFile, listDirectory } from "@/commands/fs"
import { searchWiki } from "@/lib/search"
import type { FileNode } from "@/types/wiki"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "./chapter-meta"
import { listSnapshots, loadSnapshot, type ChapterSnapshot } from "./chapter-ingest"
import { loadRevisionFeedbackForContext } from "./revision-feedback"
import { loadCognitionState, cognitionToContextText } from "./character-cognition"
import { getChapterVolumes } from "./volume"
import { readSoulDoc } from "./soul-doc"
import { buildTerminologyGuardPrompt } from "./terminology-guard"
import type { DataSource, ContextLoadContext } from "./context-data-source"
import { tokenizeQuery } from "@/lib/search"

// 导入现有的辅助函数
import {
  readOutlineContentCategorized,
  readChapterOutlineContent,
  searchRelevantContentUnified,
  searchGraphRelevantContent,
  selectLookbackChapterNumbers,
  joinNonEmpty,
} from "./context-engine"

/**
 * 大纲数据源（2026-11-09 阶段3：层级自适应注入）
 * 传入章号/卷号/章细纲命中状态/实体范围，由 readOutlineContentCategorized 执行
 * 「章细纲 → 幕 → 卷 → 总纲」降级链与全局型资料相关性截断。
 */
export const outlineDataSource: DataSource<string> = {
  name: "outline",
  priority: 1,
  async load(context: ContextLoadContext): Promise<string> {
    // ① 章细纲命中探测：命中时幕/卷不再注入（降级链止于最细层级）
    let chapterOutlineHit = false
    if (context.chapterNumber) {
      const chapterOutline = await readChapterOutlineContent(context.projectPath, context.chapterNumber).catch(() => "")
      chapterOutlineHit = Boolean(chapterOutline.trim())
    }
    // 当前卷号：来自章节元数据/卷配置（与 volumeContextDataSource 同源），用于跨卷同号幕区间消歧
    let volumeNumber: number | undefined
    if (context.chapterNumber) {
      try {
        const volumes = await getChapterVolumes(context.projectPath, context.chapterNumber)
        volumeNumber = volumes[0]?.volumeNumber
      } catch {
        volumeNumber = undefined
      }
    }
    return await readOutlineContentCategorized(context.projectPath, {
      chapterNumber: context.chapterNumber,
      volumeNumber,
      chapterOutlineHit,
      entityScope: context.entityScope,
      task: context.task,
    }).then((result) => result.text)
  },
}

/**
 * 章节大纲数据源
 */
export const chapterOutlineDataSource: DataSource<string> = {
  name: "chapterOutline",
  priority: 2,
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber) return ""
    return await readChapterOutlineContent(context.projectPath, context.chapterNumber)
  },
}

/**
 * 卷信息数据源
 */
export const volumeContextDataSource: DataSource<string> = {
  name: "volumeContext",
  priority: 3,
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber) return ""
    try {
      const volumes = await getChapterVolumes(context.projectPath, context.chapterNumber)
      if (volumes.length === 0) return ""
      return volumes
        .map(v => {
          const parts = [`第${v.volumeNumber}卷：${v.title}`]
          if (v.summary) parts.push(`概要：${v.summary}`)
          if (v.chapterRangeStart !== undefined && v.chapterRangeEnd !== undefined) {
            parts.push(`章节范围：第${v.chapterRangeStart}章 - 第${v.chapterRangeEnd}章`)
          }
          return parts.join("\n")
        })
        .join("\n\n")
    } catch {
      return ""
    }
  },
}

/**
 * 快照上下文数据源
 */
export const snapshotDataSource: DataSource<{
  recentSummaries: string[]
  previousChapterEnding: string
  characterStates: string
  foreshadowingSignals: string[]
  timeline: string
}> = {
  name: "snapshots",
  priority: 4,
  async load(context: ContextLoadContext) {
    const { projectPath, chapterNumber, config } = context
    const snapshotNumbers = await listSnapshots(projectPath)
    
    if (snapshotNumbers.length === 0) {
      return {
        recentSummaries: [],
        previousChapterEnding: "",
        characterStates: "",
        foreshadowingSignals: [],
        timeline: "",
      }
    }

    const lookbackNumbers = chapterNumber
      ? selectLookbackChapterNumbers(chapterNumber, config.snapshotLookback)
      : [...snapshotNumbers].sort((a, b) => b - a).slice(0, config.snapshotLookback)
    
    const summaryNumbers = chapterNumber
      ? snapshotNumbers.filter((n) => n < chapterNumber).slice(-config.recentSummaryWindow)
      : snapshotNumbers.slice(-config.recentSummaryWindow)

    const [lookbackSnapshots, summarySnapshots] = await Promise.all([
      Promise.all(lookbackNumbers.map((n) => loadSnapshot(projectPath, n))),
      Promise.all(summaryNumbers.map((n) => loadSnapshot(projectPath, n))),
    ])

    const validLookback = lookbackSnapshots.filter((snapshot): snapshot is ChapterSnapshot => Boolean(snapshot))
    const validSummarySnapshots = summarySnapshots.filter((snapshot): snapshot is ChapterSnapshot => Boolean(snapshot))

    const previousSnapshot = validLookback[0]
    const recentSummaries = validSummarySnapshots.map((snapshot) => `第${snapshot.chapterNumber}章：${snapshot.summary}`)
    const characterStates = joinNonEmpty(
      validLookback
        .flatMap((snapshot) => snapshot.characterStateChanges.map((change) => `第${snapshot.chapterNumber}章：${change}`)),
      "\n",
    )
    const foreshadowingSignals = validLookback.flatMap((snapshot) => snapshot.foreshadowingChanges)
    const timeline = joinNonEmpty(
      validLookback
        .flatMap((snapshot) => snapshot.timelineEvents.map((event) => `第${snapshot.chapterNumber}章：${event}`)),
      "\n",
    )

    return {
      recentSummaries,
      previousChapterEnding: previousSnapshot?.endingHook || "",
      characterStates,
      foreshadowingSignals,
      timeline,
    }
  },
}

/**
 * 降级：近期章节摘要数据源
 */
export const fallbackRecentSummariesDataSource: DataSource<string[]> = {
  name: "fallbackRecentSummaries",
  priority: 5,
  async load(context: ContextLoadContext): Promise<string[]> {
    const summaries: string[] = []
    try {
      const results = await searchWiki(context.projectPath, "type:chapter")
      for (const r of results.slice(0, context.config.recentSummaryWindow)) {
        try {
          const content = await readFile(r.path)
          const parsed = parseFrontmatter(content)
          const fm = parsed.frontmatter as Record<string, unknown> | null
          const meta = fm ? parseChapterMeta(fm) : null
          if (meta) {
            const bodyStart = content.indexOf("---", 4)
            const body = bodyStart >= 0 ? content.slice(bodyStart + 3).trim() : content
            summaries.push(`第${meta.chapterNumber}章 (${meta.status}): ${body.slice(0, 800)}`)
          }
        } catch {}
      }
    } catch {}
    return summaries
  },
}

/**
 * 降级：前一章结尾数据源
 */
export const fallbackPreviousEndingDataSource: DataSource<string> = {
  name: "fallbackPreviousEnding",
  priority: 6,
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber || context.chapterNumber <= 1) return ""
    try {
      const results = await searchWiki(context.projectPath, `chapter_number:${context.chapterNumber - 1}`)
      if (results.length > 0) {
        const content = await readFile(results[0].path)
        const bodyStart = content.indexOf("---", 4)
        const body = bodyStart >= 0 ? content.slice(bodyStart + 3).trim() : content
        const lines = body.split("\n")
        return lines.slice(-30).join("\n").slice(-1200)
      }
    } catch {}
    return ""
  },
}

/**
 * 降级：角色状态数据源
 */
export const fallbackCharacterStatesDataSource: DataSource<string> = {
  name: "fallbackCharacterStates",
  priority: 7,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWiki(context.projectPath, "type:entity character")
      if (results.length > 0) {
        const contents = await Promise.all(results.slice(0, 5).map(r => readFile(r.path).catch(() => "")))
        return contents.filter(Boolean).join("\n---\n").slice(0, 3000)
      }
    } catch {}
    return ""
  },
}

/**
 * 降级：伏笔状态数据源
 */
export const fallbackForeshadowingStatesDataSource: DataSource<string> = {
  name: "fallbackForeshadowingStates",
  priority: 8,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWiki(context.projectPath, "伏笔 foreshadowing")
      if (results.length > 0) {
        const contents = await Promise.all(results.slice(0, 3).map(r => readFile(r.path).catch(() => "")))
        return contents.filter(Boolean).join("\n---\n").slice(0, 2000)
      }
    } catch {}
    return ""
  },
}

/**
 * 降级：时间线数据源
 */
export const fallbackTimelineDataSource: DataSource<string> = {
  name: "fallbackTimeline",
  priority: 9,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWiki(context.projectPath, "timeline 时间线")
      if (results.length > 0) {
        const content = await readFile(results[0].path)
        return content.slice(0, 2000)
      }
    } catch {}
    return ""
  },
}

/**
 * 术语守卫数据源
 * 自动注入术语约束规则，确保AI写作时不改变已定义的关键术语
 */
export const terminologyGuardDataSource: DataSource<string> = {
  name: "terminologyGuard",
  priority: 9,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      return await buildTerminologyGuardPrompt(context.projectPath)
    } catch {
      return ""
    }
  },
}

/**
 * 相关设定数据源
 */
export const relatedSettingsDataSource: DataSource<string> = {
  name: "relatedSettings",
  priority: 10,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const chapterOutline = context.chapterNumber
        ? await readChapterOutlineContent(context.projectPath, context.chapterNumber).catch(() => "")
        : ""
      const contextTags = extractFrontmatterList(context.selectedFrontmatter?.tags)
      const contextStatuses = [
        context.selectedFrontmatter?.status,
        context.selectedFrontmatter?.chapter_status,
        context.selectedFrontmatter?.outline_type,
      ]
        .flatMap(value => extractFrontmatterList(value))
        .map(normalizeMetaValue)
        .filter(Boolean)
      const queryParts = [
        "setting", "设定", "location", "地点", "organization", "势力", "人物", "角色", "规则",
        ...contextTags,
        ...contextStatuses,
        ...tokenizeQuery(context.task).slice(0, 12),
        ...tokenizeQuery(chapterOutline).slice(0, 20),
      ]
      const results = await searchWiki(context.projectPath, Array.from(new Set(queryParts)).join(" "))
      if (results.length > 0) {
const candidates = await Promise.all(
          results.slice(0, 20).map(async (result) => {
            const content = await readFile(result.path).catch(() => "")
            if (!content) return null
            const frontmatter = parseFrontmatter(content).frontmatter
            const title = result.title || result.path.split("/").pop() || ""
            const score = scoreSettingCandidate(frontmatter, contextTags, contextStatuses)
              + scoreSettingRelevance(title, content, context.task, chapterOutline, context.chapterNumber)
              + scoreEntityScopeRelevance(title, content, context.entityScope)
            return { content, score }
          }),
        )
        const topContents = candidates
          .filter((candidate): candidate is { content: string; score: number } => Boolean(candidate))
          .sort((left, right) => right.score - left.score)
          .slice(0, 3)
          .map(candidate => candidate.content)
        return topContents.join("\n---\n").slice(0, 3000)
      }
    } catch {}
    return ""
  },
}

export function extractFrontmatterList(value: string | string[] | undefined | null): string[] {
  if (!value) return []
  if (Array.isArray(value)) {
    return value.map(item => normalizeMetaValue(item)).filter(Boolean)
  }
  return String(value)
    .split(",")
    .map(item => normalizeMetaValue(item))
    .filter(Boolean)
}

export function normalizeMetaValue(value: string): string {
  return String(value).trim().toLowerCase()
}

export function scoreSettingCandidate(
  frontmatter: Record<string, string | string[]> | null,
  contextTags: string[],
  contextStatuses: string[],
): number {
  if (!frontmatter) return 0

  const type = normalizeMetaValue(typeof frontmatter.type === "string" ? frontmatter.type : "")
  const candidateTags = extractFrontmatterList(frontmatter.tags)
  const candidateStatuses = [frontmatter.status, frontmatter.chapter_status, frontmatter.outline_type]
    .flatMap(value => extractFrontmatterList(value))

  let score = 0
  if (["setting", "location", "organization", "item", "rule", "entity"].includes(type)) {
    score += 3
  }
  score += contextTags.filter(tag => candidateTags.includes(tag)).length * 4
  score += contextStatuses.filter(status => candidateStatuses.includes(status)).length * 3
  if (candidateTags.length === 0 && candidateStatuses.length === 0) {
    score += 1
  }
  return score
}

function scoreSettingRelevance(
  title: string,
  content: string,
  task: string,
  chapterOutline: string,
chapterNumber?: number,
): number {
  const titleLower = title.toLowerCase()
  const contentLower = content.toLowerCase()
  const queryTokens = Array.from(new Set([
    ...tokenizeQuery(task),
    ...tokenizeQuery(chapterOutline),
  ])).slice(0, 24)

  let score = 0
  for (const token of queryTokens) {
    if (token.length < 2) continue
    if (titleLower.includes(token)) score += 5
    if (contentLower.includes(token)) score += 2
  }

  if (chapterNumber) {
    const chapterPattern = new RegExp(`第\\s*${chapterNumber}\\s*[章节回]|chapter\\s*${chapterNumber}\\b`, "i")
    if (chapterPattern.test(title) || chapterPattern.test(content)) score += 12
  }

  return score
}

/**
 * P2-9：本章相关地点/组织/物品的候选大幅加权。
 * 作用在 relatedSettings 的候选排序上 —— 本章明确出现的实体的设定卡
 * 会被排到最前（+20 分/命中），确保它们在 top-3 截断前不被无关设定挤掉。
 */
function scoreEntityScopeRelevance(
  title: string,
  content: string,
  scope: import("./entity-scope").EntityScope | undefined,
): number {
  if (!scope || scope.isEmpty()) return 0
  const haystack = normalizeSettingText([title, content].join("\n"))
  let score = 0
  const bump = (name: string) => {
    const n = normalizeSettingText(name)
    if (!n) return
    if (haystack.includes(n)) score += 20
  }
  scope.locations.forEach(bump)
  scope.organizations.forEach(bump)
  scope.items.forEach(bump)
  scope.powers.forEach(bump)
  return score
}

function normalizeSettingText(value: string): string {
  return value.replace(/[\s，。、『』《》：:；;,.!?！？\-·"'“”（）()]+/g, "").toLowerCase()
}

/**
 * 正史规则数据源
 */
export const canonRulesDataSource: DataSource<string> = {
  name: "canonRules",
  priority: 11,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWiki(context.projectPath, "canon 正史 rule 规则")
      if (results.length > 0) {
        // P2-9：有多份正史/规则文件时，优先取与本章能力/势力实体相关的那份。
        let best = results[0]
        const scope = context.entityScope
        if (scope && !scope.isEmpty() && results.length > 1) {
          let bestScore = -1
          for (const result of results) {
            const content = await readFile(result.path).catch(() => "")
            const haystack = normalizeSettingText([result.title, content].join("\n"))
            let score = 0
            scope.powers.forEach((name) => { if (normalizeSettingText(name) && haystack.includes(normalizeSettingText(name))) score += 3 })
            scope.organizations.forEach((name) => { if (normalizeSettingText(name) && haystack.includes(normalizeSettingText(name))) score += 2 })
            if (score > bestScore) { bestScore = score; best = result }
          }
          if (bestScore <= 0) best = results[0]
        }
        const content = await readFile(best.path)
        return content.slice(0, 2000)
      }
    } catch {}
    return ""
  },
}

/**
 * 角色小传硬约束数据源
 * 从 wiki/outlines/人物小传 卡的【基础信息】段提取，作为不可漂移的硬属性锁。
 * 与 entity 网络静态字段缺失互补 —— entity 项不记录 "24岁" 这类形容词级静态属性，
 * 仅此数据源能保证 buildMustAvoid 拿到人物小传锁定的整段硬基线。
 *
 * 直读目录而非 searchWiki("outline_category:characters")：后者 tokenizeQuery 会把它
 * 拆成 outline/category/characters 三个词做正文全文匹配，而小传正文通常不含这些词，
 * 导致检索恒空（“有资料却没送进 Prompt”）。
 */
export const characterBioDataSource: DataSource<string> = {
  name: "characterBios",
  priority: 11.5,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const files = await listCharacterBioFiles(context.projectPath)
      if (files.length === 0) return ""

      const items: string[] = []
      for (const file of files) {
        const content = await readFile(file.path).catch(() => "")
        if (!content.trim()) continue

        // 角色名：优先 frontmatter.title，退而求其次正文 H1，再退回文件名
        const fm = parseFrontmatter(content).frontmatter
        let name = (fm?.title as string) || ""
        if (!name) {
          const h1 = content.match(/^#\s+(.+?)\s*$/m)
          if (h1) name = h1[1].trim()
        }
        if (!name) name = file.name.replace(/\.md$/i, "").trim()
        if (!name) continue

        // P2-9：按本章实体裁剪 —— 本章明确出现的人物才注入硬约束。
        // scope 为空（细纲不带人名等）时退化为全量注入，保底不漏。
        // 标题常带副标题（如「陆衡·人物基础设定」），不能再用完全相等判断。
        if (!characterBioMatchesScope(name, file.name, content, context.entityScope)) {
          continue
        }

        const baseInfo = extractCharacterBaseInfo(content)
        if (!baseInfo) continue

        items.push(`${name}：${baseInfo}`)
      }
      return items.join("\n")
    } catch {
      return ""
    }
  },
}

function characterBioMatchesScope(
  name: string,
  fileName: string,
  content: string,
  scope: import("./entity-scope").EntityScope | undefined,
): boolean {
  if (!scope?.has("character")) return true

  const titleText = normalizeSettingText(`${name}\n${fileName}`)
  const characters = Array.from(scope.characters)
    .map(normalizeSettingText)
    .filter(Boolean)
  if (characters.some((character) => titleText.includes(character))) return true

  // 汇总卡没有人名标题，按正文关联；人物专卡即使提及其他人物也不因此混入。
  if (!/核心人物|主要人物|人物一览|人物关系|人物档案|角色一览|角色关系|群像/.test(`${name}\n${fileName}`)) {
    return false
  }
  const bodyText = normalizeSettingText(parseFrontmatter(content).body)
  return characters.some((character) => bodyText.includes(character))
}

function flattenMarkdownFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) files.push(...flattenMarkdownFiles(node.children))
      continue
    }
    if (node.name.toLowerCase().endsWith(".md")) files.push(node)
  }
  return files
}

async function listCharacterBioFiles(projectPath: string): Promise<FileNode[]> {
  const pp = projectPath.replace(/\\/g, "/")
  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    return flattenMarkdownFiles(tree).filter((file) => {
      const folderName = file.path.replace(/\\/g, "/").split("/wiki/outlines/")[1]?.split("/")[0] ?? ""
      return /人物|角色|小传/.test(folderName) || /人物|角色/.test(file.name)
    })
  } catch {
    return []
  }
}

/**
 * 提取人物小传硬基线（兼容双格式，不改用户数据）：
 *  1) 命中【基础信息】…【…】 段 → 取该段；
 *  2) 无【基础信息】段（如主角这张用 **身份** 等）→ 取「**…**」加粗键值行；
 *  3) 普通 Markdown 标题、列表或段落 → 保留正文，避免格式不受支持时静默丢空。
 */
function extractCharacterBaseInfo(content: string): string {
  const body = parseFrontmatter(content).body

  const bracketMatch = body.match(/【基础信息】\s*\n([\s\S]*?)(?:\n【|$)/)
  if (bracketMatch) {
    const text = bracketMatch[1].trim()
    if (text) return text
  }

  const lines: string[] = []
  for (const line of body.split("\n")) {
    const trimmed = line.trim()
    if (/^\*\*.+?\*\*\s*(：|:)?\s*.+/.test(trimmed)) {
      lines.push(trimmed.replace(/\*\*/g, ""))
    }
  }
  if (lines.length > 0) return lines.join("；")

  return body.replace(/^#\s+.*(?:\r?\n|$)/m, "").trim()
}

/**
 * 关键名词表直读通道（2026-11-09 阶段3 D3）
 * 仿 characterBioDataSource：直读 wiki/outlines/ 关键名词分组文件，不经 searchWiki
 * （tokenizeQuery 会把类目词拆散做正文匹配，名词表正文通常不含类目词，检索恒空）。
 * 名词表是跨章稳定引用资料，整组注入（预算 2500 字）。
 */
export const keyTermsDataSource: DataSource<string> = {
  name: "keyTerms",
  priority: 11.4,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const pp = context.projectPath.replace(/\\/g, "/")
      const tree = await listDirectory(`${pp}/wiki/outlines`)
      const files = flattenMarkdownFiles(tree).filter((file) => {
        const folderName = file.path.replace(/\\/g, "/").split("/wiki/outlines/")[1]?.split("/")[0] ?? ""
        return /关键名词|名词表|术语/.test(folderName) || /关键名词|名词表/.test(file.name)
      })
      if (files.length === 0) return ""
      const parts: string[] = []
      for (const file of files) {
        const content = await readFile(file.path).catch(() => "")
        if (!content.trim()) continue
        const parsed = parseFrontmatter(content)
        const fm = parsed.frontmatter as Record<string, unknown> | null
        const fmTitle = typeof fm?.title === "string" ? fm.title : ""
        const h1 = content.match(/^#\s+(.+?)\s*$/m)?.[1]?.trim() ?? ""
        const title = fmTitle || h1 || file.name.replace(/\.md$/i, "")
        const body = parsed.body.trim()
        if (!body) continue
        parts.push(`【${title}】\n${body}`)
      }
      return parts.join("\n\n").slice(0, 2500)
    } catch {
      return ""
    }
  },
}

/**
 * 写作风格数据源
 */
export const writingStyleDataSource: DataSource<string> = {
  name: "writingStyle",
  priority: 12,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWiki(context.projectPath, "style 风格 writing 写作")
      if (results.length > 0) {
        const content = await readFile(results[0].path)
        return content.slice(0, 1000)
      }
    } catch {}
    return ""
  },
}

/**
 * 搜索结果数据源
 */
export const searchResultsDataSource: DataSource<string> = {
  name: "searchResults",
  priority: 13,
  async load(context: ContextLoadContext): Promise<string> {
    return await searchRelevantContentUnified(
      context.projectPath,
      context.task,
      context.chapterNumber,
      context.config.searchTopK
    )
  },
}

/**
 * 图谱搜索结果数据源
 */
export const graphSearchResultsDataSource: DataSource<string> = {
  name: "graphSearchResults",
  priority: 14,
  async load(context: ContextLoadContext): Promise<string> {
    return await searchGraphRelevantContent(
      context.projectPath,
      context.task,
      context.chapterNumber
    )
  },
}

/**
 * 修订反馈数据源
 */
export const revisionFeedbackDataSource: DataSource<any> = {
  name: "revisionFeedback",
  priority: 15,
  async load(context: ContextLoadContext): Promise<any> {
    if (!context.chapterNumber) return { mustFix: [], shouldImprove: [], carryToNextChapter: [] }
    return await loadRevisionFeedbackForContext(
      context.projectPath,
      context.chapterNumber,
      context.config.revisionFeedbackWindowConfig
    )
  },
}

/**
 * 认知状态数据源
 */
export const cognitionTextDataSource: DataSource<string> = {
  name: "cognitionText",
  priority: 16,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const state = await loadCognitionState(context.projectPath)
      if (!state) return ""
      return cognitionToContextText(state)
    } catch {}
    return ""
  },
}

/**
 * 灵魂文档数据源
 */
export const soulDocDataSource: DataSource<string> = {
  name: "soulDoc",
  priority: 17,
  async load(context: ContextLoadContext): Promise<string> {
    return await readSoulDoc(context.projectPath)
  },
}

/**
 * 角色氛围数据源（依赖其他数据源的结果，需要后处理）
 */
export const characterAurasDataSource: DataSource<string> = {
  name: "characterAuras",
  priority: 18,
  async load(_context: ContextLoadContext): Promise<string> {
    // 这个数据源需要依赖其他数据，将在主函数中单独处理
    return ""
  },
}

/**
 * 获取所有数据源
 */
export function getAllDataSources(): DataSource<any>[] {
  return [
    outlineDataSource,
    chapterOutlineDataSource,
    volumeContextDataSource,
    snapshotDataSource,
    fallbackRecentSummariesDataSource,
    fallbackPreviousEndingDataSource,
    fallbackCharacterStatesDataSource,
    fallbackForeshadowingStatesDataSource,
    fallbackTimelineDataSource,
    terminologyGuardDataSource,
    relatedSettingsDataSource,
    canonRulesDataSource,
    characterBioDataSource,
    keyTermsDataSource,
    writingStyleDataSource,
    searchResultsDataSource,
    graphSearchResultsDataSource,
    revisionFeedbackDataSource,
    cognitionTextDataSource,
    soulDocDataSource,
  ]
}
