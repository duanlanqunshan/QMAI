import { getFileName, getFileStem, normalizePath } from "@/lib/path-utils"
import { resolveNovelModelConfig } from "@/lib/novel/model-resolver"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
import {
  buildItemsFromUnits,
  heuristicTargetType,
  mergeStructurePlans,
  parseCustomTargetType,
  parseStructurePlan,
  parseStructureUnits,
  planStructureBatches,
  shouldRetryPlanBatch,
  VALID_TARGET_TYPES,
  type StructurePlanResult,
} from "./material-structure"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

export type MaterialAnalysisTargetType =
  | "chapter_outline"
  | "character_profile"
  | "character_soul"
  | "organization"
  | "power_system"
  | "foreshadowing"
  | "location"
  | "story_outline"
  | "volume_outline"
  | "act_outline"
  | "writing_method"
  | "project_soul"
  | "unknown"
  | "custom"

export interface MaterialAnalysisItem {
  sourcePath: string
  sourceName: string
  targetType: MaterialAnalysisTargetType
  type: "outline" | "project_soul" | "unknown"
  title: string
  outline_type: "chapter-outline" | "volume-outline" | "story-outline" | "act-outline" | null
  outline_category: "chapter" | "characters" | "locations" | "organizations" | "power-system" | "foreshadowing" | "story" | "volume" | "act" | null
  outline_folder: string
  chapter_number: number | null
  character_name: string | null
  content: string
  sources: string[]
  /** 分类来源：ai=模型计划分类；heuristic=关键词启发式兜底（模型计划缺失或失败时） */
  classify_source?: "ai" | "heuristic"
  /** 受控动态分类（targetType === "custom"）时的自定义类目名；固定类目为 null/缺省 */
  custom_category?: string | null
  aura_style_description: string | null
  aura_behavior_rules: string | null
  aura_boundaries: string | null
  aura_notes: string | null
  aura_expression_dna: string | null
  aura_mental_model: string | null
  aura_decision_heuristics: string | null
  aura_value_anti_patterns: string | null
}

export interface MaterialAnalysisResult {
  items: MaterialAnalysisItem[]
  errors: MaterialAnalysisError[]
}

export interface MaterialAnalysisError {
  sourcePath: string
  sourceName: string
  message: string
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const jsonText = (fenceMatch?.[1] ?? trimmed).trim()

  // 1. 尝试直接解析完整的 JSON
  try {
    return JSON.parse(jsonText)
  } catch {
    // 忽略错误，继续尝试其他解析方法
  }

  // 2. 尝试提取数组并解析
  const arrayMatch = jsonText.match(/\[[\s\S]*\]/)
  if (arrayMatch) {
    try {
      return JSON.parse(arrayMatch[0])
    } catch {
      // 忽略
    }
  }

  // 3. 抢救截断的 JSON 数组：通过括号匹配识别每一个完整的 JSON 对象 {} 并解析
  const items: unknown[] = []
  let braceCount = 0
  let startIndex = -1
  let inString = false
  let escape = false

  for (let i = 0; i < jsonText.length; i++) {
    const char = jsonText[i]

    if (inString) {
      if (escape) {
        escape = false
      } else if (char === '\\') {
        escape = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }

    if (char === '"') {
      inString = true
      continue
    }

    if (char === '{') {
      if (braceCount === 0) {
        startIndex = i
      }
      braceCount++
    } else if (char === '}') {
      braceCount--
      if (braceCount === 0 && startIndex !== -1) {
        const potentialObj = jsonText.slice(startIndex, i + 1)
        try {
          const parsedObj = JSON.parse(potentialObj)
          if (parsedObj && typeof parsedObj === "object") {
            items.push(parsedObj)
          }
        } catch {
          // 忽略单个解析失败的对象
        }
        startIndex = -1
      }
    }
  }

  if (items.length > 0) {
    return items
  }

  return null
}

const VALID_OUTLINE_TYPES = new Set(["chapter-outline", "volume-outline", "story-outline"])
const VALID_OUTLINE_CATEGORIES = new Set(["chapter", "characters", "locations", "organizations", "power-system", "foreshadowing", "story"])
const VALID_OUTLINE_FOLDERS = new Set([
  "章节细纲",
  "人物小传",
  "组织势力设定",
  "金手指与能力体系",
  "伏笔计划",
  "地点设定",
  "总大纲",
  "分卷大纲",
  "创作方法",
  "项目灵魂",
  "角色灵魂",
  "未分类导入",
])

function readOptionalText(raw: Record<string, unknown>, key: string, maxLength: number): string | null {
  const value = raw[key]
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLength) : null
}

function normalizeItem(sourcePath: string, raw: Record<string, unknown>, fallbackSourceName: string): MaterialAnalysisItem | null {
  const rawOutlineType = String(raw.outline_type ?? "").trim()
  const rawCategory = String(raw.outline_category ?? "").trim()
  const rawFolder = String(raw.outline_folder ?? "").trim()
  const title = String(raw.title ?? "").trim().slice(0, 200)
  const content = String(raw.content ?? "").trim().slice(0, 16000)
  if (!title || !content) return null

  const sources = Array.isArray(raw.sources)
    ? raw.sources.map((item) => String(item).trim()).filter(Boolean).slice(0, 8)
    : [fallbackSourceName]

  let rawTargetType = String(raw.targetType ?? "").trim() as MaterialAnalysisTargetType
  let targetType: MaterialAnalysisTargetType
  let customCategory: string | null = null
  const customParsed = parseCustomTargetType(rawTargetType)
  if (customParsed) {
    // 受控动态分类（custom:XXX 前缀）：白名单名直接纠正；合法自定义名采纳；无效名按 unknown 走启发式兜底
    targetType = customParsed.targetType
    customCategory = customParsed.customCategory
  } else {
    targetType = VALID_TARGET_TYPES.has(rawTargetType) ? rawTargetType : "unknown"
  }

  if (targetType === "unknown") {
    const heur = heuristicTargetType(title, content, fallbackSourceName)
    if (heur !== "unknown") {
      targetType = heur
    }
  }

  const defaultFolder = 
    targetType === "custom" ? (customCategory?.trim() || "未分类导入") :
    targetType === "project_soul" ? "项目灵魂" :
    targetType === "character_soul" ? "角色灵魂" :
    targetType === "chapter_outline" ? "章节细纲" :
    targetType === "character_profile" ? "人物小传" :
    targetType === "organization" ? "组织势力设定" :
    targetType === "power_system" ? "金手指与能力体系" :
    targetType === "foreshadowing" ? "伏笔计划" :
    targetType === "location" ? "地点设定" :
    targetType === "story_outline" ? "总大纲" :
    targetType === "volume_outline" ? "分卷大纲" :
    targetType === "writing_method" ? "创作方法" :
    "未分类导入"

  const defaultOutlineType =
    targetType === "chapter_outline" ? "chapter-outline" :
    targetType === "story_outline" ? "story-outline" :
    targetType === "volume_outline" ? "volume-outline" :
    null

  const defaultOutlineCategory =
    targetType === "character_profile" ? "characters" :
    targetType === "organization" ? "organizations" :
    targetType === "power_system" ? "power-system" :
    targetType === "foreshadowing" ? "foreshadowing" :
    targetType === "location" ? "locations" :
    targetType === "chapter_outline" ? "chapter" :
    (targetType === "story_outline" || targetType === "volume_outline") ? "story" :
    null

  let character_name = typeof raw.character_name === "string" && raw.character_name.trim() 
    ? raw.character_name.trim().slice(0, 80) 
    : null
  if (targetType === "character_soul" && !character_name) {
    const match = title.match(/^([^\s#_]+)(?:的?角色灵魂|的?人物灵魂|的?灵魂|角色卡|小传)?$/)
    character_name = match ? match[1] : title
  }

  let chapter_number = typeof raw.chapter_number === "number" && raw.chapter_number > 0 
    ? raw.chapter_number 
    : null
  if (targetType === "chapter_outline" && chapter_number === null) {
    const chapterMatch = (title + " " + fallbackSourceName).match(/第\s*(\d+)\s*[章节回]/i)
    if (chapterMatch) {
      chapter_number = Number.parseInt(chapterMatch[1], 10)
    }
  }

  return {
    sourcePath,
    sourceName: fallbackSourceName,
    targetType,
    type: targetType === "project_soul" ? "project_soul" : targetType === "unknown" ? "unknown" : "outline",
    title,
    outline_type: VALID_OUTLINE_TYPES.has(rawOutlineType) ? rawOutlineType as MaterialAnalysisItem["outline_type"] : defaultOutlineType,
    outline_category: VALID_OUTLINE_CATEGORIES.has(rawCategory) ? rawCategory as MaterialAnalysisItem["outline_category"] : defaultOutlineCategory,
    outline_folder: targetType === "custom" ? defaultFolder : (VALID_OUTLINE_FOLDERS.has(rawFolder) ? rawFolder : defaultFolder),
    chapter_number,
    character_name,
    content,
    sources: sources.length > 0 ? sources : [fallbackSourceName],
    custom_category: targetType === "custom" ? customCategory : null,
    aura_style_description: readOptionalText(raw, "aura_style_description", 1200),
    aura_behavior_rules: readOptionalText(raw, "aura_behavior_rules", 4000),
    aura_boundaries: readOptionalText(raw, "aura_boundaries", 2000),
    aura_notes: readOptionalText(raw, "aura_notes", 3000),
    aura_expression_dna: readOptionalText(raw, "aura_expression_dna", 1500),
    aura_mental_model: readOptionalText(raw, "aura_mental_model", 1500),
    aura_decision_heuristics: readOptionalText(raw, "aura_decision_heuristics", 1500),
    aura_value_anti_patterns: readOptionalText(raw, "aura_value_anti_patterns", 1500),
  }
}

const CHUNK_SIZE = 15000
const CHAPTER_BATCH_MAX_CHAPTERS = 4
const CHAPTER_BATCH_MAX_CHARS = 6000
const CHAPTER_REANALYZE_MAX_DEPTH = 4
const MAX_RETRIES = 2
const RETRY_DELAY_MS = 5000

const CHAPTER_HEADING_LINE_RE = /(^|\n)(?:\*\*\s*)?(?:#{1,6}\s*)?((?:卷\s*[一二三四五六七八九十百千万零\d]+\s*)?(?:第\s*[一二三四五六七八九十百千万零\d]+\s*[章节回节篇幕]|chapter\s*\d+|chap\.?\s*\d+|序章|楔子|尾声|终章|后记|番外(?:篇)?)[^\n]*)/gi
const CHAPTER_LABEL_RE = /第\s*([一二三四五六七八九十百千万零\d]+)\s*[章节回节篇幕]/i

const CHINESE_DIGIT_MAP: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

/** 导入处理方式：auto=自动判定；force-chapters=强制按章节正文处理；force-settings=强制按设定资料处理。 */
export type MaterialImportMode = "auto" | "force-chapters" | "force-settings"

/** 文件内阶段进度回调（如「分类计划 2/3 批」），经 analyzeMaterials 透传给界面进度行。 */
export type MaterialStatusCallback = (status: string) => void

/** 判定为「章节正文」所需的最少行首章节标记数（沿用旧行为）。 */
const CHAPTER_DENSE_MIN_MATCHES = 10
/**
 * 行首章节标记去重后的最少种数。2026-11-06 修复：设定总纲类文档（如《敛骨人》世界观设定）
 * 常用「第一幕…第七幕（约第1—9章）」按卷循环规划剧情，5卷×7幕=35 处行首标记全部命中旧的
 * 「≥10 处即章节正文」规则，被误判成小说正文去逐章提取章纲，最终以「章纲提取不完整」报错。
 * 真正的章节文件编号几乎单调递增、极少重复（第1章、第2章……），而该设定文档去重后仅 7 种。
 */
const CHAPTER_DENSE_MIN_DISTINCT = 8

/** 从行首章节标题里提取去重键：编号（全角数字归一化）或具名标记（序章/楔子……）。 */
const CHAPTER_MARKER_TOKEN_RE = /第\s*([0-9０-９一二三四五六七八九十百千万零两]+)\s*[章节回篇幕]|chapter\s*(\d+)|chap\.?\s*(\d+)|序章|楔子|尾声|终章|后记|番外/i

function normalizeFullWidthDigits(text: string): string {
  return text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function countChapterHeadingMarkers(content: string): { total: number; distinct: number } {
  const matches = content.match(CHAPTER_HEADING_LINE_RE) ?? []
  const tokens = new Set<string>()
  for (const heading of matches) {
    const tokenMatch = CHAPTER_MARKER_TOKEN_RE.exec(heading)
    if (!tokenMatch) continue
    if (tokenMatch[1]) tokens.add(`#${normalizeFullWidthDigits(tokenMatch[1])}`)
    else if (tokenMatch[2] || tokenMatch[3]) tokens.add(`#${tokenMatch[2] ?? tokenMatch[3]}`)
    else tokens.add(tokenMatch[0].toLowerCase())
  }
  return { total: matches.length, distinct: tokens.size }
}

export function isChapterDenseFile(content: string): boolean {
  const { total, distinct } = countChapterHeadingMarkers(content)
  return total >= CHAPTER_DENSE_MIN_MATCHES && distinct >= CHAPTER_DENSE_MIN_DISTINCT
}

/** 结合用户在导入界面选择的处理方式，决定该文件是否按章节正文（拆章提章纲）处理。 */
export function resolveUseChapterMode(content: string, mode: MaterialImportMode): boolean {
  if (mode === "force-chapters") return true
  if (mode === "force-settings") return false
  return isChapterDenseFile(content)
}

interface ChapterSection {
  heading: string
  normalizedHeading: string
  chapterLabel: string | null
  content: string
}

interface StructuredChapterFields {
  pov?: string
  visualAnchor?: string
  coreConflict?: string
  plotLines?: string
}

interface ChapterOutlineBlock {
  label: string
  value: string
}

function normalizeChapterHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\u00a0\u3000，。、：；！？·\-—–_《》【】（）""''「」『』]/g, "")
}

function extractChapterLabel(text: string): string | null {
  const match = text.match(CHAPTER_LABEL_RE)
  return match?.[1] ?? null
}

function parseChapterNumberFromLabel(label: string | null): number | null {
  if (!label) return null
  const trimmed = label.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10)
  }

  let total = 0
  let current = 0
  let hasChineseNumber = false

  for (const char of trimmed) {
    if (char in CHINESE_DIGIT_MAP) {
      current = CHINESE_DIGIT_MAP[char]
      hasChineseNumber = true
      continue
    }
    if (char === "十") {
      total += (current || 1) * 10
      current = 0
      hasChineseNumber = true
      continue
    }
    if (char === "百") {
      total += (current || 1) * 100
      current = 0
      hasChineseNumber = true
      continue
    }
    if (char === "千") {
      total += (current || 1) * 1000
      current = 0
      hasChineseNumber = true
      continue
    }
    if (char === "万") {
      total = (total + current || 1) * 10000
      current = 0
      hasChineseNumber = true
      continue
    }
    return null
  }

  if (!hasChineseNumber) return null
  return total + current
}

/** 从标题提取卷号标识（如「第一卷」→ "一"、"第2卷" → "2"）；无卷号返回 null。 */
export function extractVolumeKeyFromTitle(title: string): string | null {
  const match = /第\s*([一二三四五六七八九十百千\d]+)\s*卷/.exec(title)
  return match?.[1] ?? null
}

/**
 * 章身份键（2026-11-09 阶段3）：`ch:卷:章:标题` / `title:卷:标题`。
 * 旧键 `ch:${chapter_number}` 不含卷号——跨卷章号撞车（不同卷的章/幕条目同号）会互相吞并
 * （《敛骨人》验收中「只剩第七幕」的机械根源）；现按「卷 + 章 + 规范化标题」定身份，
 * 卷号缺失用 "-" 占位。
 */
function getChapterIdentity(item: Pick<MaterialAnalysisItem, "title" | "chapter_number">): string {
  const titleNorm = normalizeChapterHeading(item.title)
  const volumeKey = extractVolumeKeyFromTitle(item.title) ?? "-"
  return item.chapter_number != null
    ? `ch:${volumeKey}:${item.chapter_number}:${titleNorm}`
    : `title:${volumeKey}:${titleNorm}`
}

/**
 * 章「卷+号」粗键：跨来源（模型条目 vs 本地章节段兜底恢复）的标题措辞可能不同
 * （如「第65章 兵临城下」vs「第六十五章：兵临城下」），只要卷号与章号一致即视为同一章，
 * 防止标题差异导致同一章被重复恢复。
 */
function getChapterNumberKey(item: Pick<MaterialAnalysisItem, "title" | "chapter_number">): string | null {
  if (item.chapter_number == null) return null
  const volumeKey = extractVolumeKeyFromTitle(item.title) ?? "-"
  return `chnum:${volumeKey}:${item.chapter_number}`
}

function ensureChapterCoverage(
  items: MaterialAnalysisItem[],
  sections: ChapterSection[],
  sourcePath: string,
  sourceName: string,
): MaterialAnalysisItem[] {
  if (sections.length === 0) return items

  const chapterItems = items.filter((item) => item.targetType === "chapter_outline")
  const covered = new Set(chapterItems.map((item) => getChapterIdentity(item)))
  const coveredNumberKeys = new Set(
    chapterItems
      .map((item) => getChapterNumberKey(item))
      .filter((key): key is string => Boolean(key)),
  )
  const recovered: MaterialAnalysisItem[] = []

  for (const section of sections) {
    const chapterNumber = parseChapterNumberFromLabel(section.chapterLabel)
    const probe = { title: section.heading, chapter_number: chapterNumber }
    const numberKey = getChapterNumberKey(probe)
    // 双重判定：标题级身份未覆盖，且「卷+章号」粗键也未覆盖，才需要兜底恢复
    if (covered.has(getChapterIdentity(probe)) || (numberKey != null && coveredNumberKeys.has(numberKey))) continue
    const fallback = buildLocalChapterFallbackItem(sourcePath, sourceName, section)
    recovered.push(fallback)
    covered.add(getChapterIdentity(fallback))
    const fallbackNumberKey = getChapterNumberKey(fallback)
    if (fallbackNumberKey) coveredNumberKeys.add(fallbackNumberKey)
  }

  return recovered.length > 0 ? [...items, ...recovered] : items
}

function splitIntoChapterSections(content: string): ChapterSection[] {
  const matches = [...content.matchAll(CHAPTER_HEADING_LINE_RE)]
  if (matches.length === 0) return []

  const sections: ChapterSection[] = []
  for (let i = 0; i < matches.length; i++) {
    const heading = (matches[i][2] ?? "").trim()
    const start = (matches[i].index ?? 0) + (matches[i][1]?.length ?? 0)
    const end = i + 1 < matches.length
      ? (matches[i + 1].index ?? content.length) + (matches[i + 1][1]?.length ?? 0)
      : content.length
    const sectionContent = content.slice(start, end).trim()
    if (!heading || !sectionContent) continue
    sections.push({
      heading,
      normalizedHeading: normalizeChapterHeading(heading),
      chapterLabel: extractChapterLabel(heading),
      content: sectionContent,
    })
  }
  return sections
}

function buildChapterBatches(sections: ChapterSection[]): string[] {
  if (sections.length === 0) return []

  const batches: string[] = []
  let current: ChapterSection[] = []
  let currentChars = 0

  for (const section of sections) {
    const nextChars = currentChars + section.content.length + 2
    const shouldFlush = current.length > 0 && (
      current.length >= CHAPTER_BATCH_MAX_CHAPTERS || nextChars > CHAPTER_BATCH_MAX_CHARS
    )
    if (shouldFlush) {
      batches.push(current.map((item) => item.content).join("\n\n"))
      current = []
      currentChars = 0
    }
    current.push(section)
    currentChars += section.content.length + 2
  }

  if (current.length > 0) {
    batches.push(current.map((item) => item.content).join("\n\n"))
  }

  return batches
}

function itemMatchesChapterSection(item: MaterialAnalysisItem, section: ChapterSection): boolean {
  if (item.targetType !== "chapter_outline") return false
  const itemTitle = normalizeChapterHeading(item.title)
  if (itemTitle && itemTitle === section.normalizedHeading) return true
  const itemLabel = extractChapterLabel(item.title)
  return Boolean(itemLabel && section.chapterLabel && itemLabel === section.chapterLabel)
}

function findMissingChapterSections(sections: ChapterSection[], items: MaterialAnalysisItem[]): ChapterSection[] {
  return sections.filter((section) => !items.some((item) => itemMatchesChapterSection(item, section)))
}

function buildExpectedChapterList(sections: ChapterSection[]): string {
  return sections.map((section, index) => `${index + 1}. ${section.heading}`).join("\n")
}

function summarizeChapterHeadings(sections: ChapterSection[], maxItems = 8): string {
  const headings = sections.slice(0, maxItems).map((section) => section.heading)
  const summary = headings.join(" | ")
  return sections.length > maxItems ? `${summary} | ...` : summary
}

function stripChapterLinePrefix(line: string): string {
  return line.replace(/^\s*\*\*\s*/, "").trim()
}

function getChapterBodyLines(section: ChapterSection): string[] {
  const lines = section.content.replace(/\r/g, "").split("\n").map(stripChapterLinePrefix)
  if (lines.length === 0) return []
  const firstLine = lines[0]?.replace(/^#+\s*/, "").trim()
  if (firstLine && normalizeChapterHeading(firstLine) === section.normalizedHeading) {
    return lines.slice(1)
  }
  return lines
}

function parseChapterOutlineBlocks(section: ChapterSection): ChapterOutlineBlock[] {
  const lines = getChapterBodyLines(section)
  const blocks: ChapterOutlineBlock[] = []
  let current: ChapterOutlineBlock | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    const bracketMatch = line.match(/^【([^】]{1,20})】\s*(.*)$/)
    if (bracketMatch) {
      if (current) blocks.push(current)
      current = {
        label: bracketMatch[1].trim(),
        value: bracketMatch[2].trim(),
      }
      continue
    }

    const colonMatch = line.match(/^([^：:]{1,20})[：:]\s*(.+)$/)
    if (colonMatch) {
      if (current) blocks.push(current)
      current = {
        label: colonMatch[1].replace(/^#+\s*/, "").trim(),
        value: colonMatch[2].trim(),
      }
      continue
    }

    if (current) {
      current.value = current.value ? `${current.value}\n${line}` : line
    }
  }

  if (current) blocks.push(current)
  return blocks.filter((block) => block.label && block.value)
}

function parseStructuredChapterFields(section: ChapterSection): StructuredChapterFields {
  const fields: StructuredChapterFields = {}
  const lines = getChapterBodyLines(section)
  for (const line of lines) {
    if (!line) continue
    const normalized = line.replace(/^#+\s*/, "")
    if (normalized.startsWith("主视角：")) {
      fields.pov = normalized.slice("主视角：".length).trim()
      continue
    }
    if (normalized.startsWith("画面锚点：")) {
      fields.visualAnchor = normalized.slice("画面锚点：".length).trim()
      continue
    }
    if (normalized.startsWith("核心冲突：")) {
      fields.coreConflict = normalized.slice("核心冲突：".length).trim()
      continue
    }
    if (normalized.startsWith("明线/暗线：")) {
      fields.plotLines = normalized.slice("明线/暗线：".length).trim()
      continue
    }
  }
  return fields
}

function isStructuredChapterSection(section: ChapterSection): boolean {
  const fields = parseStructuredChapterFields(section)
  const score = [fields.pov, fields.visualAnchor, fields.coreConflict, fields.plotLines].filter(Boolean).length
  return score >= 3
}

function isLocallyPreservableChapterSection(section: ChapterSection): boolean {
  if (isStructuredChapterSection(section)) return true
  return parseChapterOutlineBlocks(section).length >= 2
}

function buildStructuredChapterContent(section: ChapterSection): string {
  const genericBlocks = parseChapterOutlineBlocks(section)
  if (genericBlocks.length >= 2) {
    return genericBlocks
      .map((block) => `【${block.label}】\n${block.value}`)
      .join("\n\n")
      .trim()
  }

  const fields = parseStructuredChapterFields(section)
  const parts: string[] = []
  if (fields.pov) {
    parts.push("【主视角】", fields.pov, "")
  }
  if (fields.visualAnchor) {
    parts.push("【画面锚点】", fields.visualAnchor, "")
  }
  if (fields.coreConflict) {
    parts.push("【核心冲突】", fields.coreConflict, "")
  }
  if (fields.plotLines) {
    parts.push("【明线/暗线】", fields.plotLines, "")
  }
  const text = parts.join("\n").trim()
  return text || "【本章提要】\n本章原文导入，待后续补充提炼。"
}

function buildStructuredChapterItem(
  sourcePath: string,
  sourceName: string,
  section: ChapterSection,
): MaterialAnalysisItem {
  return {
    sourcePath,
    sourceName,
    targetType: "chapter_outline",
    type: "outline",
    title: section.heading,
    outline_type: "chapter-outline",
    outline_category: "chapter",
    outline_folder: "章节细纲",
    chapter_number: parseChapterNumberFromLabel(section.chapterLabel),
    character_name: null,
    content: buildStructuredChapterContent(section),
    sources: [sourceName],
    aura_style_description: null,
    aura_behavior_rules: null,
    aura_boundaries: null,
    aura_notes: null,
    aura_expression_dna: null,
    aura_mental_model: null,
    aura_decision_heuristics: null,
    aura_value_anti_patterns: null,
  }
}

function buildLocalChapterFallbackItem(
  sourcePath: string,
  sourceName: string,
  section: ChapterSection,
): MaterialAnalysisItem {
  if (isLocallyPreservableChapterSection(section)) {
    return buildStructuredChapterItem(sourcePath, sourceName, section)
  }
  const body = section.content
    .replace(/\r/g, "")
    .split("\n")
    .slice(1)
    .join("\n")
    .trim()
  const compact = body.replace(/\s+/g, " ")
  const summary = compact.slice(0, 80) || "本章原文导入，待后续补充提炼。"

  return {
    sourcePath,
    sourceName,
    targetType: "chapter_outline",
    type: "outline",
    title: section.heading,
    outline_type: "chapter-outline",
    outline_category: "chapter",
    outline_folder: "章节细纲",
    chapter_number: parseChapterNumberFromLabel(section.chapterLabel),
    character_name: null,
    content: `【本章提要】\n${summary}`,
    sources: [sourceName],
    aura_style_description: null,
    aura_behavior_rules: null,
    aura_boundaries: null,
    aura_notes: null,
    aura_expression_dna: null,
    aura_mental_model: null,
    aura_decision_heuristics: null,
    aura_value_anti_patterns: null,
  }
}

function buildChapterOnlyPrompt(fileName: string, content: string, expectedSections: ChapterSection[]): string {
  const snippet = content.slice(0, 12000)
  return [
    "【章节提取任务】",
    "只做一件事：把输入中的每一章拆成一个独立 chapter_outline 条目。",
    "",
    "【硬性规则】",
    "1. 本块出现几章，就输出几个对象，一章不漏。",
    "2. 每章只保留一句极简摘要，10~40字即可。",
    "3. 只输出 chapter_outline，禁止输出其他类型。",
    "4. title 直接用原文章节标题；chapter_number 必须准确。",
    "5. 宁可写得更短，也不能漏章、合章、并章。",
    expectedSections.length > 0 ? "6. 下面列出的章节标题必须全部覆盖，每个标题恰好对应一个对象。" : "",
    "",
    expectedSections.length > 0 ? "【本批次必须覆盖的章节】" : "",
    expectedSections.length > 0 ? buildExpectedChapterList(expectedSections) : "",
    expectedSections.length > 0 ? "" : "",
    "【输出格式】",
    "只输出 JSON 数组，不要解释，不要 markdown：",
    "[{",
    '  "targetType": "chapter_outline",',
    '  "type": "outline",',
    '  "title": "第N章 章节标题",',
    '  "outline_type": "chapter-outline",',
    '  "outline_category": "chapter",',
    '  "outline_folder": "章节细纲",',
    '  "chapter_number": N,',
    '  "character_name": null,',
    '  "content": "20~50字极简摘要",',
    '  "sources": ["' + fileName + '"],',
    '  "aura_style_description": null,',
    '  "aura_behavior_rules": null,',
    '  "aura_boundaries": null,',
    '  "aura_notes": null,',
    '  "aura_expression_dna": null,',
    '  "aura_mental_model": null,',
    '  "aura_decision_heuristics": null,',
    '  "aura_value_anti_patterns": null',
    "}]",
    "",
    `文件名：${fileName}`,
    "",
    "原文：",
    snippet,
  ].join("\n")
}

function buildChapterChunkHint(chunkIndex: number, totalChunks: number, chapterRangeHint: string): string {
  let hint = totalChunks > 1
    ? `\n\n【分块提示】文件已拆分为 ${totalChunks} 块，当前第 ${chunkIndex + 1}/${totalChunks} 块。只提取本块内的章节，宁极简也不要遗漏！`
    : ""
  if (chapterRangeHint) {
    hint += `\n${chapterRangeHint}`
  }
  return hint
}

const CHAPTER_BOUNDARY_RE = /(?=\n第\s*[一二三四五六七八九十百千万零\d]+\s*[章节回])/g

function smartChunkByChapterBoundary(content: string, maxChunkSize: number): string[] {
  if (content.length <= maxChunkSize) return [content]

  const parts = content.split(CHAPTER_BOUNDARY_RE)
  const chunks: string[] = []
  let current = ""

  for (const part of parts) {
    if (current.length + part.length > maxChunkSize && current.length > 0) {
      chunks.push(current)
      current = part
    } else {
      current += part
    }
  }
  if (current.length > 0) {
    chunks.push(current)
  }

  return chunks
}

function getChapterRangeHint(content: string): string {
  const nums: string[] = []
  const re = /第\s*([一二三四五六七八九十百千万零\d]+)\s*[章节回]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    nums.push(m[1])
  }
  if (nums.length === 0) return ""
  return `【本块包含第${nums[0]}章~第${nums[nums.length - 1]}章，共${nums.length}个章节，请全部提取不可遗漏】`
}

function chunkContent(content: string): string[] {
  if (content.length <= CHUNK_SIZE) return [content]
  return smartChunkByChapterBoundary(content, CHUNK_SIZE)
}

async function streamChatWithRetry(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  messages: ChatMessage[],
  signal: AbortSignal | undefined,
  overrides: Record<string, unknown>,
  sourceName: string,
): Promise<string> {
  const resolved = resolveNovelModelConfig(llmConfig, novelConfig, "materialImport")
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let responseText = ""
    let streamError: unknown = null
    let streamDone = false

    await streamChat(
      resolved.config,
      messages,
      {
        onToken: (token) => { responseText += token },
        onDone: () => { streamDone = true },
        onError: (error) => { streamError = error },
      },
      signal,
      overrides,
    )

    if (streamError) {
      lastError = streamError instanceof Error ? streamError : new Error(String(streamError))
      if (attempt < MAX_RETRIES) {
        console.warn(`[material-analyze] ${sourceName}: stream error on attempt ${attempt + 1}, retrying in ${RETRY_DELAY_MS}ms...`, lastError.message)
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        continue
      }
      throw lastError
    }

    if (!streamDone) {
      lastError = new Error("流异常中断：onDone/onError 均未被调用")
      if (attempt < MAX_RETRIES) {
        console.warn(`[material-analyze] ${sourceName}: stream did not complete on attempt ${attempt + 1}, retrying...`)
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        continue
      }
      throw lastError
    }

    if (responseText.trim().length === 0) {
      lastError = new Error("模型返回了空响应")
      if (attempt < MAX_RETRIES) {
        console.warn(`[material-analyze] ${sourceName}: empty response on attempt ${attempt + 1}, retrying...`)
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        continue
      }
      throw lastError
    }

    return responseText
  }

  throw lastError ?? new Error("未知流式错误")
}

/**
 * 计划请求的输出预算（按批）：计划只是 id→分类的小型 JSON 清单，不需要深度写作级预算。
 * 单批 33 单元的典型设定文档 → 8192；单批单元更多时按 64 token/单元放大，16384 封顶。
 * 不再借用 resolveGenerationBudget 的 NIM 32768 档——大额 max_tokens 叠加服务端
 * 默认思考档，是 NIM GLM 空响应的诱因（2026-11-07《敛骨人》实测复现）。
 */
function resolvePlanOutputBudget(unitCount: number): number {
  return Math.min(16384, Math.max(8192, unitCount * 64 + 512))
}

/**
 * 设定资料路径：结构计划管线（借鉴计划-执行分离：模型只出小型分类计划，正文由程序按 id 从原文逐字提取）。
 * - 本地先按标题切结构单元（全覆盖，重组与原文逐字一致，见 material-structure.ts）；
 * - 计划请求按内容体积分批（每批 ≤ 28000 字符，批内单元带完整正文，零预览零盲猜）：
 *   顺序逐批请求（temperature 0.2；显式 reasoning off → NIM GLM 映射为原生
 *   reasoning_effort=low，与「测试模型」按钮实测成功的档位一致；max_tokens 走
 *   resolvePlanOutputBudget 按批内单元数缩放，不借用深度写作级 32768）；
 * - 逐批独立重试、独立解析（批内 id 校验，批外 id 丢弃）；某批失败（鉴权、超时、
 *   空响应重试用尽）只让该批走启发式兜底，其余批的模型分类照常生效（故障隔离），
 *   单元内容仍由程序逐字提取，「0 项结果」从根上消除；失败原因记入 console.warn 供排查；
 * - 计划缺漏或完全不可解析 → heuristicTargetType 启发式兜底补全覆盖，任何单元内容都不丢。
 */
async function analyzeSettingsWithStructurePlan(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
  sourceName: string,
  fileName: string,
  onStatus?: MaterialStatusCallback,
): Promise<MaterialAnalysisItem[]> {
  const units = parseStructureUnits(content)
  const batches = planStructureBatches(fileName, units, content)
  if (batches.length > 1) {
    console.warn(`[material-analyze] ${sourceName}: 结构计划分 ${batches.length} 批顺序执行（每批带单元完整正文）`)
  }

  const batchPlans: StructurePlanResult[] = []
  for (const batch of batches) {
    const overrides = {
      temperature: 0.2,
      max_tokens: resolvePlanOutputBudget(batch.units.length),
      reasoning: { mode: "off" },
    }
    const messages: ChatMessage[] = [{ role: "user", content: batch.prompt }]

    let responseText = ""
    let planRequestError = ""
    try {
      responseText = await streamChatWithRetry(llmConfig, novelConfig, messages, AbortSignal.timeout(300000), overrides, sourceName)
    } catch (error) {
      planRequestError = error instanceof Error ? error.message : String(error)
      console.warn(
        `[material-analyze] ${sourceName}: 第 ${batch.index}/${batch.total} 批计划请求失败，该批 ${batch.units.length} 个单元改用启发式分类兜底（原因：${planRequestError}）`,
      )
    }

    const batchPlan = parseStructurePlan(responseText, batch.units, content, fileName)
    let finalPlan = batchPlan
    // 批级补试：不可解析或兜底率 > 50%（模型大量缺漏 id）时，用原 prompt + 追加强调重发一次，
    // 只在补试覆盖更多单元时采纳；补试失败保留首次结果（故障隔离，内容零丢失）。
    // 鉴权类错误（401/403 等）重试必然同样失败，跳过补试避免无意义请求。
    const authFailed = /401|403|unauthorized|forbidden|invalid\s*api\s*key/i.test(planRequestError)
    if (shouldRetryPlanBatch(batchPlan, batch.units.length) && !authFailed) {
      console.warn(
        `[material-analyze] ${sourceName}: 第 ${batch.index}/${batch.total} 批计划质量不足（parseOk=${batchPlan.parseOk}，覆盖 ${batchPlan.plannedCount}/${batch.units.length}），补试一次`,
      )
      const retryPrompt = `${batch.prompt}\n\n【重要】上一次输出缺漏或不可解析。请重新输出一个 JSON 数组，必须覆盖本批清单中的每一个 id，不得遗漏。`
      try {
        const retryText = await streamChatWithRetry(
          llmConfig,
          novelConfig,
          [{ role: "user", content: retryPrompt }],
          AbortSignal.timeout(300000),
          overrides,
          sourceName,
        )
        const retryPlan = parseStructurePlan(retryText, batch.units, content, fileName)
        if (retryPlan.plannedCount > finalPlan.plannedCount) {
          finalPlan = retryPlan
        }
      } catch (error) {
        console.warn(
          `[material-analyze] ${sourceName}: 第 ${batch.index}/${batch.total} 批计划补试失败，沿用首次结果（原因：${error instanceof Error ? error.message : String(error)}）`,
        )
      }
    }

    if (!finalPlan.parseOk) {
      console.warn(`[material-analyze] ${sourceName}: 第 ${batch.index}/${batch.total} 批计划不可解析，该批全部单元走启发式兜底（内容保留）`)
    } else if (finalPlan.fallbackCount > 0) {
      console.warn(`[material-analyze] ${sourceName}: 第 ${batch.index}/${batch.total} 批计划覆盖 ${finalPlan.plannedCount}/${batch.units.length} 个单元，${finalPlan.fallbackCount} 个启发式兜底`)
    }
    batchPlans.push(finalPlan)
    onStatus?.(`分类计划 ${batch.index}/${batch.total} 批${finalPlan === batchPlan ? "" : "（补试）"}`)
  }

  const plan = mergeStructurePlans(batchPlans)
  const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
  const consolidated = consolidateItems(items)
  if (consolidated.length === 0) {
    throw new Error("设定结构解析失败：未能从该文件切分出任何非空结构单元。")
  }
  console.warn(
    `[material-analyze] ${sourceName}: 结构计划管线产出 ${consolidated.length} 条（单元原始条目 ${items.length} 条，模型分类 ${plan.plannedCount}/${units.length}，启发式兜底 ${plan.fallbackCount}）`,
  )
  return consolidated
}

export async function analyzeSingleMaterial(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
  mode: MaterialImportMode = "auto",
  onStatus?: MaterialStatusCallback,
): Promise<MaterialAnalysisItem[]> {
  const sourceName = getFileName(normalizePath(sourcePath)) || normalizePath(sourcePath)
  const fileName = getFileStem(sourceName) || sourceName
  const useChapterMode = resolveUseChapterMode(content, mode)

  if (!useChapterMode) {
    return analyzeSettingsWithStructurePlan(llmConfig, novelConfig, sourcePath, content, sourceName, fileName, onStatus)
  }

  // ---- 章节正文模式：逐章拆分提纲（逻辑不动）----
  const chapterSections = splitIntoChapterSections(content)
  const localPreferredSections = chapterSections.filter(isLocallyPreservableChapterSection)
  const llmSections = chapterSections.filter((section) => !isLocallyPreservableChapterSection(section))
  console.warn(
    `[material-analyze] ${sourceName}: locally detected ${chapterSections.length} chapter sections${chapterSections.length > 0 ? ` (${summarizeChapterHeadings(chapterSections)})` : ""}`,
  )
  if (localPreferredSections.length > 0) {
    console.warn(`[material-analyze] ${sourceName}: ${localPreferredSections.length}/${chapterSections.length} chapters will use local-preserve extraction`)
  }
  if (llmSections.length === 0 && chapterSections.length > 0) {
    console.warn(`[material-analyze] ${sourceName}: all chapters are locally preservable, using local extraction for all ${chapterSections.length} chapters`)
    return chapterSections.map((section) => buildStructuredChapterItem(sourcePath, sourceName, section))
  }
  const chunks = llmSections.length > 0 ? buildChapterBatches(llmSections) : chunkContent(content)
  const totalChunks = chunks.length

  const allItems: MaterialAnalysisItem[] = localPreferredSections.map((section) => buildStructuredChapterItem(sourcePath, sourceName, section))
  for (let i = 0; i < chunks.length; i++) {
    const rawItems = await analyzeChapterChunkWithRecovery(llmConfig, novelConfig, sourcePath, chunks[i], sourceName, fileName, i, totalChunks)
    allItems.push(...rawItems)
  }

  const consolidated = consolidateItems(allItems)
  const chapterSafeItems = ensureChapterCoverage(consolidated, chapterSections, sourcePath, sourceName)
  const finalized = chapterSafeItems.length > consolidated.length
    ? consolidateItems(chapterSafeItems)
    : chapterSafeItems
  const chapterCount = finalized.filter((item) => item.targetType === "chapter_outline").length
  console.warn(`[material-analyze] ${sourceName}: finalized ${chapterCount}/${chapterSections.length} chapter outlines after consolidation`)
  if (chapterCount < chapterSections.length) {
    throw new Error(
      `章纲提取不完整：本地识别到 ${chapterSections.length} 个章节标记，但最终仅保留 ${chapterCount} 章。`
      + `若该文件实为设定/大纲类资料（其中的「第N章」「第X幕」只是引用而非章节标题），`
      + `请在导入界面把「文件处理方式」切换为「设定资料」后重新分析。`,
    )
  }
  if (finalized.length === 0) {
    throw new Error("AI未能按预设的Schema标准识别和物理拆分出有效的设定条目（例如：模型返回的JSON不完整或格式受损）。")
  }

  return finalized
}

async function analyzeChapterChunk(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
  sourceName: string,
  fileName: string,
  chunkIndex: number,
  totalChunks: number,
  expectedSections: ChapterSection[],
): Promise<MaterialAnalysisItem[]> {
  const chapterRangeHint = getChapterRangeHint(content)
  console.warn(
    `[material-analyze] ${sourceName} chapter chunk ${chunkIndex + 1}/${totalChunks}: expected ${expectedSections.length} chapters (${summarizeChapterHeadings(expectedSections)})`,
  )
  const prompt = buildChapterOnlyPrompt(fileName, content, expectedSections) + buildChapterChunkHint(chunkIndex, totalChunks, chapterRangeHint)
  const messages: ChatMessage[] = [{ role: "user", content: prompt }]

  const responseText = await streamChatWithRetry(llmConfig, novelConfig, messages, AbortSignal.timeout(300000), { temperature: 0.1 }, sourceName)

  const parsed = tryParseJson(responseText)
  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).items)
      ? (parsed as Record<string, unknown>).items as unknown[]
      : []

  const items = rawItems
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => normalizeItem(sourcePath, item, sourceName))
    .filter((item): item is MaterialAnalysisItem => Boolean(item))

  if (items.length === 0 && responseText.trim().length > 50) {
    console.warn(`[material-analyze] ${sourceName} chapter chunk ${chunkIndex + 1}/${totalChunks}: received ${responseText.length} chars but parsed 0 items — possible JSON truncation`)
  }

  console.warn(
    `[material-analyze] ${sourceName} chapter chunk ${chunkIndex + 1}/${totalChunks}: parsed ${items.length}/${expectedSections.length} chapters`,
  )

  return items
}

async function analyzeChapterChunkWithRecovery(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
  sourceName: string,
  fileName: string,
  chunkIndex: number,
  totalChunks: number,
  depth = 0,
): Promise<MaterialAnalysisItem[]> {
  const sections = splitIntoChapterSections(content)
  const items = await analyzeChapterChunk(
    llmConfig,
    novelConfig,
    sourcePath,
    content,
    sourceName,
    fileName,
    chunkIndex,
    totalChunks,
    sections,
  )

  if (sections.length <= 1) {
    return items
  }

  const missingSections = findMissingChapterSections(sections, items)
  if (missingSections.length === 0) {
    return items
  }

  if (depth >= CHAPTER_REANALYZE_MAX_DEPTH) {
    console.warn(
      `[material-analyze] ${sourceName} chapter chunk ${chunkIndex + 1}/${totalChunks}: still missing ${missingSections.length}/${sections.length} chapters after max recovery depth`,
    )
    return items
  }

  console.warn(
    `[material-analyze] ${sourceName} chapter chunk ${chunkIndex + 1}/${totalChunks}: parsed ${items.length}/${sections.length} chapters, re-analyzing ${missingSections.length} missing chapters at depth ${depth + 1}`,
  )

  const recoveredItems: MaterialAnalysisItem[] = []
  if (missingSections.length === 1) {
    const only = missingSections[0]
    const childItems = await analyzeChapterChunk(
      llmConfig,
      novelConfig,
      sourcePath,
      only.content,
      sourceName,
      fileName,
      0,
      1,
      [only],
    )
    if (childItems.some((item) => itemMatchesChapterSection(item, only))) {
      recoveredItems.push(...childItems)
    } else {
      recoveredItems.push(buildLocalChapterFallbackItem(sourcePath, sourceName, only))
    }
  } else {
    for (const section of missingSections) {
      const childItems = await analyzeChapterChunk(
        llmConfig,
        novelConfig,
        sourcePath,
        section.content,
        sourceName,
        fileName,
        0,
        1,
        [section],
      )
      if (childItems.some((item) => itemMatchesChapterSection(item, section))) {
        recoveredItems.push(...childItems)
      } else {
        recoveredItems.push(buildLocalChapterFallbackItem(sourcePath, sourceName, section))
      }
    }
  }

  return consolidateItems([...items, ...recoveredItems])
}



export async function analyzeMaterials(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePaths: string[],
  readFileFn: (path: string) => Promise<string>,
  onProgress?: (
    current: number,
    total: number,
    items: MaterialAnalysisItem[],
    accumulatedTotal: number,
    statusText?: string,
  ) => void,
  mode: MaterialImportMode = "auto",
): Promise<MaterialAnalysisResult> {
  const items: MaterialAnalysisItem[] = []
  const errors: MaterialAnalysisError[] = []
  let index = 0
  const total = sourcePaths.length

  for (const sourcePath of sourcePaths) {
    try {
      const content = await readFileFn(sourcePath)
      // 文件内阶段进度（如「分类计划 2/3 批」）透传：此时该文件尚未完成，条目数为空
      const statusCallback: MaterialStatusCallback | undefined = onProgress
        ? (status) => onProgress(index + 1, total, [], items.length, status)
        : undefined
      const analyzedItems = await analyzeSingleMaterial(llmConfig, novelConfig, sourcePath, content, mode, statusCallback)
      items.push(...analyzedItems)
      index += 1
      onProgress?.(index, total, analyzedItems, items.length)
    } catch (error) {
      const sourceName = getFileName(normalizePath(sourcePath)) || normalizePath(sourcePath)
      // 完整错误对象（含堆栈）进 console；per-file 错误消息附带抛错位置前几帧。
      // 打包版无 devtools，用户截图报错时也能定位异常来源（2026-11-06 "Invalid array length" 排查）。
      console.error(`[material-analyze] Failed to analyze ${sourceName}:`, error)
      const baseMessage = error instanceof Error ? error.message : String(error)
      const stackFrames = error instanceof Error && error.stack
        ? error.stack.split("\n").slice(1, 5)
            .map((line) => line.trim().replace(/^at\s+/, ""))
            .filter(Boolean)
        : []
      const locationHint = stackFrames.length > 0 ? `（出错位置: ${stackFrames.join(" ← ")}）` : ""
      errors.push({
        sourcePath,
        sourceName,
        message: locationHint ? `${baseMessage} ${locationHint}` : baseMessage,
      })
      index += 1
    }
  }

  return { items: consolidateItems(items), errors }
}

/**
 * 跨文件智能合并：消除同类型重复条目
 * - project_soul: 合并为一条，内容拼接
 * - story_outline: 按标题去重（同名保留最丰富），不同标题全部保留
 * - character_profile / character_soul: 按角色名去重，保留最长内容
 * - chapter_outline: 按 chapter_number 或 title 去重
 * - volume_outline: 按 title 去重
 * - 其他类型: 按 (targetType + title) 去重
 */
export function consolidateItems(items: MaterialAnalysisItem[]): MaterialAnalysisItem[] {
  if (items.length <= 1) return items

  const result: MaterialAnalysisItem[] = []

  const soulItems = items.filter((i) => i.targetType === "project_soul")
  const nonSoulItems = items.filter((i) => i.targetType !== "project_soul")
  if (soulItems.length > 0) {
    const parts = soulItems.map((i) => {
      const heading = i.title === "项目灵魂（合并）" ? null : i.title
      return heading
        ? `## ${heading}\n\n> 来源：${i.sources.join(" / ")}\n\n${i.content.trim()}`
        : i.content.trim()
    })
    const mergedContent = parts.join("\n\n---\n\n")
    const mergedSources = [...new Set(soulItems.flatMap((i) => i.sources))]
    result.push({
      ...soulItems[0],
      title: "项目灵魂（合并）",
      content: mergedContent.slice(0, 16000),
      sources: mergedSources.slice(0, 16),
    })
  }

  // 2. story_outline: 按标题键去重——同名合并保留最丰富，不同标题全部保留。
  //    旧「全局最长获胜」会把多单元结构下跨节独有的大纲事实整条吞掉
  //    （结构计划管线对一个文件常产出多条不同标题的 story_outline）。
  const storyItems = nonSoulItems.filter((i) => i.targetType === "story_outline")
  const nonStoryItems = nonSoulItems.filter((i) => i.targetType !== "story_outline")
  const storyMap = new Map<string, MaterialAnalysisItem>()
  for (const item of storyItems) {
    const key = item.title.trim().toLowerCase()
    const existing = storyMap.get(key)
    if (!existing) {
      storyMap.set(key, item)
      continue
    }
    const [best, other] = item.content.length > existing.content.length ? [item, existing] : [existing, item]
    storyMap.set(key, {
      ...best,
      sources: [...new Set([...best.sources, ...other.sources])].slice(0, 16),
    })
  }
  result.push(...storyMap.values())

  // 3. 按实体名去重 (character_profile, character_soul)
  const entityTypes = new Set<MaterialAnalysisTargetType>(["character_profile", "character_soul"])
  const entityItems = nonStoryItems.filter((i) => entityTypes.has(i.targetType))
  const otherItems = nonStoryItems.filter((i) => !entityTypes.has(i.targetType))

  const entityMap = new Map<string, MaterialAnalysisItem>()
  for (const item of entityItems) {
    const key = `${item.targetType}:${(item.character_name || item.title).trim().toLowerCase()}`
    const existing = entityMap.get(key)
    if (!existing || item.content.length > existing.content.length) {
      entityMap.set(key, item)
    }
  }
  result.push(...entityMap.values())

  // 4. chapter_outline: 按章身份键（卷:章:标题）去重
  const chapterItems = otherItems.filter((i) => i.targetType === "chapter_outline")
  const volumeItems = otherItems.filter((i) => i.targetType === "volume_outline")
  const remainingItems = otherItems.filter(
    (i) => i.targetType !== "chapter_outline" && i.targetType !== "volume_outline",
  )

  const chapterMap = new Map<string, MaterialAnalysisItem>()
  for (const item of chapterItems) {
    const key = getChapterIdentity(item)
    const existing = chapterMap.get(key)
    if (!existing || item.content.length > existing.content.length) {
      chapterMap.set(key, item)
    }
  }
  result.push(...chapterMap.values())

  // 5. volume_outline: 按 title 去重
  const volumeMap = new Map<string, MaterialAnalysisItem>()
  for (const item of volumeItems) {
    const key = item.title.trim().toLowerCase()
    const existing = volumeMap.get(key)
    if (!existing || item.content.length > existing.content.length) {
      volumeMap.set(key, item)
    }
  }
  result.push(...volumeMap.values())

  // 6. 其他类型: 按 (targetType + 自定义类目 + title) 去重
  //    custom 条目把 custom_category 纳入 key：同名条目落在不同自定义分组时不互相吞并。
  const miscMap = new Map<string, MaterialAnalysisItem>()
  for (const item of remainingItems) {
    const key = `${item.targetType}:${item.custom_category || ""}:${item.title.trim().toLowerCase()}`
    const existing = miscMap.get(key)
    if (!existing || item.content.length > existing.content.length) {
      miscMap.set(key, item)
    }
  }
  result.push(...miscMap.values())

  return result
}

export function consolidateAnalyzedItems(items: MaterialAnalysisItem[]): MaterialAnalysisItem[] {
  return consolidateItems(items)
}
