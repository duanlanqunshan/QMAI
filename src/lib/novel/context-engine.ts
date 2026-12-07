import { listDirectory, readFile } from "@/commands/fs"
import i18n from "@/i18n"
import { searchWiki, tokenizeQuery } from "@/lib/search"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { parseChapterMeta } from "./chapter-meta"
import { parseFrontmatter } from "@/lib/frontmatter"
import { listSnapshots, loadSnapshot, type ChapterSnapshot } from "./chapter-ingest"
import { buildRevisionDirectives } from "./revision-feedback"
import { loadCognitionState, cognitionToContextText } from "./character-cognition"
import { getChapterVolumes } from "./volume"
import { buildCharacterAuraContext } from "./character-aura"
import { isAuthoritativeGenerationPath, isHistoricalProjectionSnippet, novelMixedSearch } from "./search-adapter"
import { rerankCandidates } from "@/lib/rerank"
import type { FileNode } from "@/types/wiki"
import { DataSourceRegistry, type ContextLoadContext } from "./context-data-source"
import { getAllDataSources } from "./context-data-sources"
import { buildEntityIndex, extractChapterEntities, createEmptyEntityScope, type EntityScope } from "./entity-scope"

const SECTION_PRIORITY: Record<string, number> = {
  "当前任务": 1,
  "当前章节目标": 2,
  "项目灵魂": 3,
  "大纲要求": 4,
  "禁止违背": 5,
  "最近剧情摘要": 6,
  "上一章结尾": 7,
  "当前人物状态": 8,
  "角色灵魂": 9,
  "当前伏笔状态": 10,
  "时间线": 11,
  "关键名词表": 12,
  "角色认知状态": 12,
  "相关地点/组织/物品": 13,
  "相关记忆检索": 14,
  "图谱关联节点": 15,
  "最近检查待修正项": 16,
  "下一章推进建议": 17,
  "写作风格": 18,
}

export interface ContextPack {
  task: string
  chapterGoal: string
  outline: string
  recentSummaries: string[]
  previousChapterEnding: string
  characterStates: string
  soulDoc: string
  characterAuras: string
  cognitionStates: string
  foreshadowingStates: string
  timeline: string
  terminologyGuard: string
  /** 关键名词表直读通道（2026-11-09 阶段3 D3）：仿 characterBioDataSource 直读分组文件 */
  keyTerms?: string
  relatedSettings: string
  canonRules: string
  characterBios: string
  writingStyle: string
  searchResults: string
  graphSearchResults: string
  mustDo: string
  mustAvoid: string
  nextChapterAdvice: string
  revisionDirectives: string
}

export interface ContextPackReport {
  title: string
  items: ContextPromptReportItem[]
}

export interface ContextPromptReportItem {
  title: string
  status: "injected" | "missing" | "truncated" | "not-injected"
  chars: number
  detail?: string
}

export interface ContextPromptResult {
  prompt: string
  items: ContextPromptReportItem[]
  missing: string[]
  taskGoalMissing: boolean
}

/** 构建字符预算的上下文提示，同时保留已有 token 预算接口。 */
export function buildContextPromptForBudget(pack: ContextPack, characterBudget?: number): ContextPromptResult {
  if (!characterBudget || characterBudget <= 0) return contextPackToPromptWithReport(pack)
  const report = contextPackToPromptWithReport(pack, Math.floor(characterBudget / 4))
  return {
    ...report,
    prompt: report.prompt.slice(0, characterBudget),
    items: report.items,
  }
}

/** 加载项目小说上下文，并返回真实注入情况。 */
export async function buildOutlineAssistantContext(
  projectPath: string,
  task: string,
  characterBudget?: number,
): Promise<{ prompt: string; report: ContextPackReport }> {
  const pack = await buildContextPack(projectPath, task)
  const result = buildContextPromptForBudget(pack, characterBudget)
  return { prompt: result.prompt, report: { title: "小说项目资料", items: result.items } }
}

export async function buildContextPack(
  projectPath: string,
  task: string,
  chapterNumber?: number,
): Promise<ContextPack> {
  const pp = normalizePath(projectPath)
  const novelMode = useWikiStore.getState().novelMode
  if (!novelMode) {
    return emptyPack(task)
  }

  // 构建加载上下文
  const context = await buildLoadContext(pp, task, chapterNumber)
  
  // 创建数据源注册器并加载所有数据
  const registry = createDataSourceRegistry()
  const rawData = await registry.loadAll(context)
  
  // 从原始数据构建上下文包，捕获并降级任何构建错误
  try {
    return buildContextPackFromRawData(rawData, context)
  } catch (error) {
    console.warn("[buildContextPack] Context pack building failed, using fallback:", error)
    return fallbackContextPack(context)
  }
}

/**
 * 构建加载上下文配置
 */
async function buildLoadContext(
  projectPath: string,
  task: string,
  chapterNumber?: number,
): Promise<ContextLoadContext> {
  const state = useWikiStore.getState()
  const novelConfig = state.novelConfig
  const revisionFeedbackWindowConfig = state.revisionFeedbackWindowConfig
  const selectedFile = state.selectedFile
  let selectedFrontmatter: Record<string, string | string[]> | null = null

  if (selectedFile) {
    try {
      selectedFrontmatter = parseFrontmatter(await readFile(selectedFile)).frontmatter
    } catch {
      selectedFrontmatter = null
    }
  }
  
  const effectiveChapterNumber = chapterNumber ?? extractChapterNumberFromTask(task)
  const entityScope = await resolveChapterEntityScope(projectPath, task, effectiveChapterNumber)

  return {
    projectPath,
    task,
    chapterNumber: effectiveChapterNumber,
    selectedFile,
    selectedFrontmatter,
    entityScope,
    config: {
      recentSummaryWindow: novelConfig.recentSummaryWindow > 0 ? novelConfig.recentSummaryWindow : 8,
      searchTopK: novelConfig.searchTopK > 0 ? novelConfig.searchTopK : 5,
      snapshotLookback: 3,
      revisionFeedbackWindowConfig,
    },
  }
}

async function resolveChapterEntityScope(projectPath: string, task: string, chapterNumber?: number): Promise<EntityScope> {
  try {
    const index = await buildEntityIndex(projectPath)
    if (index.entries.length === 0) return createEmptyEntityScope()
    const chapterOutline = chapterNumber ? await readChapterOutlineContent(projectPath, chapterNumber).catch(() => "") : ""
    let recentSummaries: string[] = []
    if (chapterNumber) {
      try {
        const numbers = (await listSnapshots(projectPath)).filter((number) => number < chapterNumber).slice(-3)
        const snapshots = await Promise.all(numbers.map((number) => loadSnapshot(projectPath, number)))
        recentSummaries = snapshots.filter((snapshot): snapshot is ChapterSnapshot => Boolean(snapshot)).map((snapshot) => snapshot.summary)
      } catch {
        recentSummaries = []
      }
    }
    return extractChapterEntities({ index, chapterOutline, task, recentSummaries })
  } catch {
    return createEmptyEntityScope()
  }
}

/**
 * 创建并配置数据源注册器
 */
function createDataSourceRegistry(): DataSourceRegistry {
  const registry = new DataSourceRegistry()
  registry.registerAll(getAllDataSources())
  
  return registry
}

/**
 * 从原始数据构建上下文包
 */
async function buildContextPackFromRawData(
  rawData: Record<string, any>,
  context: ContextLoadContext,
): Promise<ContextPack> {
  // 合并快照数据和降级数据
  const snapshotRecentSummaries = Array.isArray(rawData.snapshots?.recentSummaries)
    ? rawData.snapshots.recentSummaries
    : []
  const recentSummaries = snapshotRecentSummaries.length > 0 
    ? snapshotRecentSummaries 
    : rawData.fallbackRecentSummaries
  
  const previousChapterEnding = rawData.snapshots.previousChapterEnding 
    || rawData.fallbackPreviousEnding
  
  const characterStates = mergeNonDuplicateLines(rawData.snapshots?.characterStates, rawData.fallbackCharacterStates)

  const timeline = mergeNonDuplicateLines(rawData.snapshots?.timeline, rawData.fallbackTimeline)
  
  const snapshotForeshadowingSignals = Array.isArray(rawData.snapshots?.foreshadowingSignals)
    ? rawData.snapshots.foreshadowingSignals
    : []
  const foreshadowingStates = mergeForeshadowingSignals(
    snapshotForeshadowingSignals.length > 0 
      ? snapshotForeshadowingSignals 
      : [rawData.fallbackForeshadowingStates].filter(Boolean),
    rawData.searchResults,
  )
  
  // 构建章节目标
  const chapterGoal = buildChapterGoal(
    rawData.outline, 
    rawData.chapterOutline, 
    context.chapterNumber
  )
  
  // 合并大纲信息
  const mergedOutline = joinNonEmpty([
    rawData.outline,
    rawData.volumeContext,
    rawData.chapterOutline
  ], "\n\n")
  
  // 构建修订指令
  const revisionDirectives = buildRevisionDirectives(
    rawData.revisionFeedback && typeof rawData.revisionFeedback === 'object'
      ? rawData.revisionFeedback
      : { mustFix: [], shouldImprove: [], carryToNextChapter: [] },
  )
  
  // 构建角色氛围上下文（依赖其他数据）
  const characterAuras = await buildCharacterAuraContext(context.projectPath, context.task, {
    matchingText: joinNonEmpty([
      chapterGoal,
      rawData.chapterOutline,
      rawData.fallbackCharacterStates,
      rawData.snapshots?.characterStates,
      rawData.cognitionText,
    ], "\n\n"),
    entityScope: context.entityScope,
  })

  return {
    task: context.task,
    chapterGoal,
    outline: mergedOutline,
    recentSummaries,
    previousChapterEnding,
    characterStates,
    soulDoc: rawData.soulDoc,
    characterAuras,
    cognitionStates: rawData.cognitionText,
    foreshadowingStates,
    timeline,
    terminologyGuard: rawData.terminologyGuard,
    keyTerms: typeof rawData.keyTerms === "string" ? rawData.keyTerms : "",
    relatedSettings: rawData.relatedSettings,
    canonRules: rawData.canonRules,
    characterBios: rawData.characterBios ?? "",
    writingStyle: rawData.writingStyle,
    searchResults: rawData.searchResults,
    graphSearchResults: rawData.graphSearchResults,
    mustDo: buildMustDo(chapterGoal, previousChapterEnding, foreshadowingStates),
    mustAvoid: buildMustAvoid(rawData.canonRules, timeline, characterStates, rawData.characterBios ?? ""),
    nextChapterAdvice: buildNextChapterAdvice({
      chapterGoal,
      recentSummaries,
      previousChapterEnding,
      foreshadowingStates,
      timeline,
      searchResults: rawData.searchResults,
    }),
    revisionDirectives,
  }
}

export function extractChapterNumberFromTask(task: string): number | undefined {
  const patterns = [
    /\u7b2c\s*(\d+)\s*\u7ae0/i,
    /chapter\s*(\d+)/i,
    /ch\.?\s*(\d+)/i,
  ]
  for (const pattern of patterns) {
    const match = task.match(pattern)
    if (match) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value > 0) return value
    }
  }
  return undefined
}

export function selectLookbackChapterNumbers(chapterNumber: number, lookback: number): number[] {
  const result: number[] = []
  for (let current = chapterNumber - 1; current >= 1 && result.length < lookback; current -= 1) {
    result.push(current)
  }
  return result
}

export function mergeForeshadowingSignals(signals: string[], searchResults: string): string {
  const normalized = signals
    .map((signal) => signal.trim())
    .filter(Boolean)

  if (normalized.length === 0 && !searchResults.trim()) return ""

  const unresolved = normalized.filter(signal => /未回收|未解决|新增伏笔/i.test(signal))
  const repeated = unresolved.filter(signal => {
    const keyword = signal.split(/[：:]/)[0]?.trim()
    return keyword && searchResults.includes(keyword)
  })

  const sections = [normalized.join("\n")]
  if (repeated.length > 0) {
    const names = repeated
      .map(signal => signal.split(/[：:]/)[0]?.trim())
      .filter(Boolean)
    sections.push(`以下伏笔近期反复出现，但尚未明显推进，需注意是否在本章继续铺设或回收：${Array.from(new Set(names)).join("、")}`)
  }
  return sections.filter(Boolean).join("\n\n")
}

export function buildChapterGoal(outline: string, chapterOutline: string, chapterNumber?: number): string {
  const parts: string[] = []
  const fromOutline = extractChapterGoal(outline, chapterNumber)
  const fromChapterOutline = extractChapterGoal(chapterOutline, chapterNumber)
  if (fromOutline) parts.push(fromOutline)
  if (fromChapterOutline && !parts.includes(fromChapterOutline)) parts.push(fromChapterOutline)
  return parts.join("\n")
}

/**
 * 指令区摘录（2026-11-09 阶段3 去重A）：mustDo/mustAvoid/nextChapterAdvice 不再全文复制
 * 其它区块的内容，只保留「指令 + ≤100 字摘录」，全文由对应区块（禁止违背/时间线/当前人物状态等）承载。
 */
export function excerptForDirective(value: string, maxChars = 100): string {
  const compact = value.replace(/\s+/g, " ").trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, maxChars)}……`
}

export function buildMustDo(chapterGoal: string, previousChapterEnding: string, foreshadowingStates: string): string {
  const items: string[] = []
  chapterGoal.split("\n").map((line) => line.trim()).filter(Boolean).forEach((line) => items.push(`- ${excerptForDirective(line)}`))
  if (previousChapterEnding.trim()) {
    items.push(i18n.t("novel.contextPack.mustDo.previousChapterEnding", { value: excerptForDirective(previousChapterEnding) }))
  }
  if (foreshadowingStates.trim()) {
    const firstForeshadowing = foreshadowingStates.split("\n").find(Boolean)
    if (firstForeshadowing) {
      items.push(i18n.t("novel.contextPack.mustDo.foreshadowing", { value: excerptForDirective(firstForeshadowing) }))
    }
  }
  return items.join("\n")
}

export function buildMustAvoid(canonRules: string, timeline: string, characterStates: string, characterBios: string = ""): string {
  const items: string[] = []
  if (canonRules.trim()) items.push(i18n.t("novel.contextPack.mustAvoid.canonRules", { value: excerptForDirective(canonRules) }))
  if (timeline.trim()) items.push(i18n.t("novel.contextPack.mustAvoid.timeline", { value: excerptForDirective(timeline) }))
  if (characterStates.trim()) items.push(i18n.t("novel.contextPack.mustAvoid.characterStates", { value: excerptForDirective(characterStates) }))
  if (characterBios.trim()) items.push(i18n.t("novel.contextPack.mustAvoid.characterBios", { value: excerptForDirective(characterBios) }))
  return items.join("\n")
}

export function buildNextChapterAdvice(input: {
  chapterGoal: string
  recentSummaries: string[]
  previousChapterEnding: string
  foreshadowingStates: string
  timeline: string
  searchResults: string
}): string {
  const advice: string[] = []
  if (input.previousChapterEnding.trim()) {
    advice.push(i18n.t("novel.contextPack.nextChapterAdvice.previousChapterEnding", { value: excerptForDirective(input.previousChapterEnding) }))
  }
  if (input.chapterGoal.trim()) {
    advice.push(i18n.t("novel.contextPack.nextChapterAdvice.chapterGoal", { value: excerptForDirective(input.chapterGoal) }))
  }
  if (input.foreshadowingStates.trim()) {
    const firstForeshadowing = input.foreshadowingStates.split("\n").find(Boolean)
    if (firstForeshadowing) {
      advice.push(i18n.t("novel.contextPack.nextChapterAdvice.foreshadowing", { value: excerptForDirective(firstForeshadowing) }))
    }
  }
  if (input.timeline.trim()) {
    advice.push(i18n.t("novel.contextPack.nextChapterAdvice.timeline", { value: excerptForDirective(input.timeline) }))
  }
  if (input.searchResults.trim()) {
    advice.push(i18n.t("novel.contextPack.nextChapterAdvice.searchResults", { value: excerptForDirective(input.searchResults) }))
  }
  if (input.recentSummaries.length > 0) {
    advice.push(i18n.t("novel.contextPack.nextChapterAdvice.recentSummaries", { value: excerptForDirective(input.recentSummaries.slice(-2).join("；")) }))
  }
  return advice.join("\n")
}

export function joinNonEmpty(parts: string[], separator: string): string {
  return parts.map((part) => part.trim()).filter(Boolean).join(separator)
}

/**
 * 主通道 + 降级通道按行补缺（2026-11-09 阶段3 去重B）：
 * 主通道（快照）内容非空时，降级通道只追加主通道没有的行（按整行 trim 精确比对），
 * 消灭快照与 wiki/memory 派生文档同源内容的双份注入；主通道为空时维持原降级行为。
 */
export function mergeNonDuplicateLines(primary: string | undefined, fallback: string | undefined, blockSeparator = "\n\n"): string {
  const primaryText = (primary ?? "").trim()
  const fallbackText = (fallback ?? "").trim()
  if (!primaryText) return fallbackText
  if (!fallbackText) return primaryText
  const seen = new Set(
    primaryText.split("\n").map((line) => line.trim()).filter(Boolean),
  )
  const extraLines = fallbackText
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed && !seen.has(trimmed)
    })
  if (extraLines.length === 0) return primaryText
  return joinNonEmpty([primaryText, extraLines.join("\n")], blockSeparator)
}

/**
 * 终稿行级去重（2026-11-09 阶段3 去重C）：跨区块完全相同的行只保留首次出现。
 * 空行与纯分隔线（---/===/短符号线）原样保留，维持段落结构；不做模糊去重，防止误删语义相近但不同的约束行。
 */
export function dedupeLinesKeepFirst(text: string, seen: Set<string>): string {
  const kept: string[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || /^[—\-=_*#]{1,8}$/.test(trimmed)) {
      kept.push(line)
      continue
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    kept.push(line)
  }
  return kept.join("\n")
}

function emptyPack(task: string): ContextPack {
  return {
    task,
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
    keyTerms: "",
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
  }
}

// ---------------------------------------------------------------------------
// 大纲分组配置与幕/卷层级注入（2026-11-09 阶段3）
// ---------------------------------------------------------------------------

interface OutlineCategoryConfig {
  category: string
  outlineType?: string
  keywords: RegExp
  label: string
  budgetChars: number
  /** 全局型资料：整组注入前按「本章实体 + 任务词」相关性排序，超预算砍尾部（D4） */
  relevanceSorted?: boolean
}

const OUTLINE_CATEGORY_CONFIGS: OutlineCategoryConfig[] = [
  { category: "story", outlineType: "story-outline", keywords: /总大纲|故事大纲|剧情总纲|story outline|overall outline/i, label: "总大纲", budgetChars: 6000 },
  { category: "chapter", outlineType: "chapter-outline", keywords: /章节细纲|章纲|分章大纲|chapter outline/i, label: "章节细纲", budgetChars: 4000 },
  // 幕/卷走「按当前章号定位」的专用通道（不整组拼入，见 ②③）；关键名词表走直读数据源（keyTermsDataSource）。
  { category: "act", outlineType: "act-outline", keywords: /幕级大纲|幕纲|act outline|第\s*[一二三四五六七八九十百千\d]+\s*幕/i, label: "幕级大纲", budgetChars: 6000 },
  { category: "volume", outlineType: "volume-outline", keywords: /分卷大纲|分卷|卷纲|volume outline|卷定位|第\s*[一二三四五六七八九十百千\d]+\s*卷/i, label: "分卷大纲", budgetChars: 4000 },
  { category: "characters", keywords: /人物小传|人物设定|角色设定|character brief|character profile/i, label: "人物小传", budgetChars: 5000 },
  { category: "locations", keywords: /地点设定|场景设定|地图设定|location|place setting/i, label: "地点设定", budgetChars: 4000, relevanceSorted: true },
  { category: "organizations", keywords: /组织势力|势力设定|阵营|组织设定|faction|organization/i, label: "势力设定", budgetChars: 3000, relevanceSorted: true },
  { category: "power-system", keywords: /金手指|能力体系|力量体系|规则体系|power system|ability system/i, label: "能力体系", budgetChars: 4000, relevanceSorted: true },
  { category: "foreshadowing", keywords: /伏笔计划|伏笔|回收计划|foreshadow/i, label: "伏笔计划", budgetChars: 3000 },
  { category: "writing-method", keywords: /创作方法|写作方法|writing method/i, label: "创作方法", budgetChars: 3000 },
  { category: "key-terms", keywords: /关键名词|名词表|术语表|key terms/i, label: "关键名词表", budgetChars: 2500 },
  { category: "ecology", keywords: /生态设定|生态体系|生态圈|ecology/i, label: "生态设定", budgetChars: 3000, relevanceSorted: true },
  { category: "world-history", keywords: /世界历史|历史年表|编年史|world history/i, label: "世界历史", budgetChars: 3000, relevanceSorted: true },
]

function classifyOutlineFile(fileName: string, content: string, folderName: string): OutlineCategoryConfig | null {
  const fm = parseFrontmatter(content).frontmatter as Record<string, unknown> | null
  const category = typeof fm?.outline_category === "string" ? fm.outline_category.trim() : ""
  const outlineType = typeof fm?.outline_type === "string" ? fm.outline_type.trim() : ""
  // 幕/卷按 outline_type 先行分流（优先于 outline_category）：兼容旧数据——旧导入的
  // volume_outline 条目 outline_category 曾写为 "story"（会混入总大纲组），幕条目则不在旧白名单里。
  if (outlineType === "act-outline") return OUTLINE_CATEGORY_CONFIGS.find((config) => config.category === "act") ?? null
  if (outlineType === "volume-outline") return OUTLINE_CATEGORY_CONFIGS.find((config) => config.category === "volume") ?? null
  if (category) {
    const match = OUTLINE_CATEGORY_CONFIGS.find((config) => config.category === category)
    if (match) return match
  }
  if (outlineType) {
    const match = OUTLINE_CATEGORY_CONFIGS.find((config) => config.outlineType === outlineType)
    if (match) return match
  }
  const byFolder = OUTLINE_CATEGORY_CONFIGS.find((config) => folderName.includes(config.label))
    ?? (folderName.includes("分卷大纲") || folderName.includes("卷纲") ? OUTLINE_CATEGORY_CONFIGS.find((config) => config.category === "volume") : undefined)
  if (byFolder) return byFolder
  const combined = `${folderName}\n${fileName.toLowerCase()}\n${content.slice(0, 4000)}`
  return OUTLINE_CATEGORY_CONFIGS.find((config) => config.keywords.test(combined)) ?? null
}

// ---------------------------------------------------------------------------
// 幕/卷章号区间解析与定位（2026-11-09 阶段3：层级自适应注入）
// ---------------------------------------------------------------------------

export interface ChapterRange {
  start: number
  end: number
}

const ARABIC_CHAPTER_RANGE_RE = /第\s*(\d{1,4})\s*(?:章)?\s*[—–\-~～至到]\s*(?:第\s*)?(\d{1,4})\s*章/
const CHINESE_CHAPTER_RANGE_RE = /第\s*([一二三四五六七八九十百千零]+)\s*(?:章)?\s*[—–\-~～至到]\s*(?:第\s*)?([一二三四五六七八九十百千零]+)\s*章/

/** 中文数字 → 阿拉伯数字（支持 一~九百九十九；解析失败返回 null）。 */
export function chineseNumeralToInt(text: string): number | null {
  const digitMap: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  let total = 0
  let current = 0
  let sawDigit = false
  for (const char of text) {
    if (char in digitMap) {
      current = current * 10 + digitMap[char]!
      sawDigit = true
      continue
    }
    if (char === "十") {
      total += (current || 1) * 10
      current = 0
      sawDigit = true
      continue
    }
    if (char === "百") {
      total += (current || 1) * 100
      current = 0
      sawDigit = true
      continue
    }
    return null
  }
  if (!sawDigit) return null
  return total + current
}

/**
 * 解析幕/卷条目的章号区间（如「约第65—75章」「第10-19章」「第六十五章至第七十五章」）：
 * 两级解析——先标题（剥离 frontmatter 后的首个非空行），再正文前 500 字；
 * 都没有则返回 null（「无区间幕/卷」），调用方不参与精准匹配、不报错。
 */
export function parseChapterRange(text: string): ChapterRange | null {
  if (!text || !text.trim()) return null
  const withoutFrontmatter = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
  const lines = withoutFrontmatter.split(/\r?\n/)
  const titleLine = lines.map((line) => line.trim()).find(Boolean) ?? ""
  const titleIndex = withoutFrontmatter.indexOf(titleLine)
  const bodyWindow = (titleIndex >= 0 ? withoutFrontmatter.slice(titleIndex + titleLine.length) : withoutFrontmatter)
    .replace(/^[#>*\s]+/, "")
    .slice(0, 500)
  for (const zone of [titleLine, bodyWindow]) {
    const arabic = ARABIC_CHAPTER_RANGE_RE.exec(zone)
    if (arabic) {
      const start = Number.parseInt(arabic[1]!, 10)
      const end = Number.parseInt(arabic[2]!, 10)
      if (Number.isFinite(start) && Number.isFinite(end) && start > 0 && end >= start) return { start, end }
    }
    const chinese = CHINESE_CHAPTER_RANGE_RE.exec(zone)
    if (chinese) {
      const start = chineseNumeralToInt(chinese[1]!)
      const end = chineseNumeralToInt(chinese[2]!)
      if (start != null && end != null && start > 0 && end >= start) return { start, end }
    }
  }
  return null
}

/** 从幕/卷标题文本提取卷号数字（如「第一卷」→ 1、「第2卷」→ 2）；无卷号返回 null。 */
export function extractVolumeNumberFromText(text: string): number | null {
  const match = /第\s*([一二三四五六七八九十百千零\d]+)\s*卷/.exec(text)
  if (!match) return null
  const raw = match[1]!
  if (/^\d+$/.test(raw)) {
    const value = Number.parseInt(raw, 10)
    return Number.isFinite(value) && value > 0 ? value : null
  }
  return chineseNumeralToInt(raw)
}

/** 幕内位置提示（D7）：如「本章约为该幕第 6/11 章（幕内后段）」。 */
export function describeActPosition(chapterNumber: number, range: ChapterRange): string {
  const total = range.end - range.start + 1
  if (total <= 0) return ""
  const index = chapterNumber - range.start + 1
  const ratio = index / total
  const stage = ratio <= 1 / 3 ? "幕内前段" : ratio <= 2 / 3 ? "幕内中段" : "幕内后段"
  return `本章约为该幕第 ${index}/${total} 章（${stage}）`
}

export interface ActOutlineHit {
  name: string
  content: string
  range: ChapterRange | null
}

/**
 * 幕定位（2026-11-09 阶段3 D1）：第 N 章落在哪幕就注入哪幕。
 * 多卷文档的幕区间常按卷重新计数（《敛骨人》：每卷第一幕都从「约第1章」起），单靠章号会同时
 * 命中多卷的幕。消歧顺序：
 *  1) 已知当前卷号 → 只在当前卷的幕中匹配：先用「章号 − 前面各卷规划章数」的卷内号
 *     （兼容全书连续编号的写作推进），再退回章号本身（写作按卷内重新编号的场景）；
 *  2) 未知卷号 → 取所有区间包含章号的幕中卷号最小者；
 *  3) 仍无法消歧 → 返回 null（不注入、不报错，降级链走卷/总纲）。
 */
export function findActForChapter(
  files: Array<{ name: string; content: string }>,
  chapterNumber: number,
  volumeNumber?: number,
): ActOutlineHit | null {
  const withRange: Array<{ name: string; content: string; range: ChapterRange; volumeNumber: number | null }> = []
  for (const file of files) {
    const range = parseChapterRange(`${file.name}\n${file.content}`)
    if (!range) continue
    const heading = file.content.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ""
    withRange.push({
      name: file.name.replace(/\.md$/i, ""),
      content: file.content,
      range,
      volumeNumber: extractVolumeNumberFromText(`${file.name}\n${heading}`),
    })
  }
  if (withRange.length === 0) return null

  const toHit = (entry: { name: string; content: string; range: ChapterRange }): ActOutlineHit =>
    ({ name: entry.name, content: entry.content, range: entry.range })
  const inRange = (entry: { range: ChapterRange }, n: number) => entry.range.start <= n && n <= entry.range.end

  // 1) 已知当前卷：卷内匹配（双候选章号）
  if (volumeNumber != null) {
    const volumeActs = withRange.filter((entry) => entry.volumeNumber === volumeNumber)
    if (volumeActs.length > 0) {
      // 卷内起始偏移 = 卷号小于当前卷的各卷「最大规划章数」之和（按各卷幕区间的最大 end 估计）
      let offset = 0
      for (let v = 1; v < volumeNumber; v++) {
        const volumeMaxEnd = withRange
          .filter((entry) => entry.volumeNumber === v)
          .reduce((max, entry) => Math.max(max, entry.range.end), 0)
        offset += volumeMaxEnd
      }
      for (const candidate of [chapterNumber - offset, chapterNumber]) {
        if (candidate < 1) continue
        const hits = volumeActs.filter((entry) => inRange(entry, candidate))
        if (hits.length === 1) return toHit(hits[0]!)
        if (hits.length > 1) {
          const narrowest = [...hits].sort((a, b) => (a.range.end - a.range.start) - (b.range.end - b.range.start))[0]!
          return toHit(narrowest)
        }
      }
    }
  }

  // 2) 通用：区间包含章号的所有幕，唯一命中直接用；多命中且都有卷号 → 取最小卷
  const hits = withRange.filter((entry) => inRange(entry, chapterNumber))
  if (hits.length === 1) return toHit(hits[0]!)
  if (hits.length > 1) {
    const resolved = hits.filter((entry) => entry.volumeNumber != null)
    if (resolved.length === hits.length) {
      resolved.sort((a, b) => (a.volumeNumber! - b.volumeNumber!) || (a.range.start - b.range.start))
      return toHit(resolved[0]!)
    }
  }
  return null
}

/**
 * 卷定位（2026-11-09 阶段3 D3）：仅当幕未命中（或无幕）时作为中颗粒度顶替。
 * - 已知当前卷号 → 取标题含该卷号的卷条目；
 * - 未知卷号 → 卷条目带章号区间且唯一命中时注入（多命中取最小卷）；
 * - 都不行 → null（降级链走总大纲）。
 */
export function findVolumeOutlineForChapter(
  files: Array<{ name: string; content: string }>,
  chapterNumber: number,
  volumeNumber?: number,
): ActOutlineHit | null {
  const entries = files.map((file) => {
    const heading = file.content.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ""
    return {
      name: file.name.replace(/\.md$/i, ""),
      content: file.content,
      volumeNumber: extractVolumeNumberFromText(`${file.name}\n${heading}`),
      range: parseChapterRange(`${file.name}\n${file.content}`),
    }
  })
  if (entries.length === 0) return null
  if (volumeNumber != null) {
    const hit = entries.find((entry) => entry.volumeNumber === volumeNumber)
    if (hit) return { name: hit.name, content: hit.content, range: hit.range }
  }
  const rangedHits = entries.filter(
    (entry): entry is { name: string; content: string; volumeNumber: number | null; range: ChapterRange } =>
      entry.range != null && entry.range.start <= chapterNumber && chapterNumber <= entry.range.end,
  )
  if (rangedHits.length === 1) return { name: rangedHits[0]!.name, content: rangedHits[0]!.content, range: rangedHits[0]!.range }
  if (rangedHits.length > 1 && entries.every((entry) => entry.volumeNumber != null)) {
    const sorted = [...rangedHits].sort((a, b) => (a.volumeNumber ?? 0) - (b.volumeNumber ?? 0))
    return { name: sorted[0]!.name, content: sorted[0]!.content, range: sorted[0]!.range }
  }
  return null
}

function normalizeOutlineEntityText(value: string): string {
  return value.replace(/[\s，。、『』《》：:；;,.!?！？\-·"'“”（）()]+/g, "").toLowerCase()
}

/**
 * 全局型资料相关性打分（2026-11-09 阶段3 D4，推广 P2-9 entityScope 思路）：
 * 本章实体命中权重高于任务词命中，用于整组注入前的排序，超预算时砍掉尾部低相关条目。
 */
export function scoreOutlineFileRelevance(content: string, scope?: EntityScope, task?: string): number {
  const haystack = normalizeOutlineEntityText(content)
  if (!haystack) return 0
  let score = 0
  if (scope && !scope.isEmpty()) {
    const bump = (name: string, weight: number) => {
      const normalized = normalizeOutlineEntityText(name)
      if (normalized && haystack.includes(normalized)) score += weight
    }
    scope.characters.forEach((name) => bump(name, 3))
    scope.locations.forEach((name) => bump(name, 4))
    scope.organizations.forEach((name) => bump(name, 4))
    scope.items.forEach((name) => bump(name, 4))
    scope.powers.forEach((name) => bump(name, 5))
  }
  if (task) {
    for (const token of tokenizeQuery(task)) {
      if (token.length >= 2 && haystack.includes(token.toLowerCase())) score += 1
    }
  }
  return score
}

function joinOutlineGroup(
  group: { label: string; files: Array<{ name: string; content: string }> },
  config: OutlineCategoryConfig,
  options: OutlineReadOptions,
): string {
  let files = group.files
  if (config.relevanceSorted) {
    files = [...group.files].sort((a, b) =>
      scoreOutlineFileRelevance(b.content, options.entityScope, options.task) -
      scoreOutlineFileRelevance(a.content, options.entityScope, options.task))
  }
  return files.map((file) => file.content).join("\n\n---\n\n").slice(0, config.budgetChars)
}

export interface OutlineReadOptions {
  /** 当前章号（幕/卷定位与相关性排序用） */
  chapterNumber?: number
  /** 当前卷号（来自章节元数据/卷配置；用于跨卷同号区间的幕消歧） */
  volumeNumber?: number
  /** 章细纲是否已命中：命中时按降级链不再注入幕/卷（①已是最细剧情层级） */
  chapterOutlineHit?: boolean
  /** 本章实体范围（P2-9）：全局型资料相关性排序用 */
  entityScope?: EntityScope
  /** 当前任务文本：相关性排序用 */
  task?: string
}

export interface OutlineReadingResult {
  text: string
  diagnostics: Array<{ label: string; fileCount: number; charCount: number }>
}

export async function readOutlineContent(pp: string, options?: OutlineReadOptions): Promise<string> {
  return (await readOutlineContentCategorized(pp, options)).text
}

/**
 * 大纲内容分级读取（2026-11-09 阶段3 层级自适应注入）：
 * ① 章细纲（专用数据源）→ ② 幕级大纲（按章号定位，全文 + 幕内位置提示）→
 * ③ 分卷大纲（仅幕未命中时按当前卷注入）→ ④ 总大纲等整组拼入兜底；
 * 全部落空时由资料质量门警告（不静默）。缺层自动降级，不要求项目具备完整三层。
 */
export async function readOutlineContentCategorized(pp: string, options: OutlineReadOptions = {}): Promise<OutlineReadingResult> {
  const diagnostics: OutlineReadingResult["diagnostics"] = []
  const groups = new Map<string, { label: string; files: Array<{ name: string; content: string }> }>()
  try {
    const files = flattenOutlineMarkdownFiles(await listDirectory(`${pp}/wiki/outlines`))
    for (const file of files) {
      const content = await readFile(file.path).catch(() => "")
      if (!content.trim()) continue
      const folderName = file.path.replace(/\\/g, "/").split("/wiki/outlines/")[1]?.split("/")[0] ?? ""
      const category = classifyOutlineFile(file.name, content, folderName)
      if (!category) continue
      if (!groups.has(category.category)) groups.set(category.category, { label: category.label, files: [] })
      groups.get(category.category)!.files.push({ name: file.name, content })
    }
  } catch {
    return readOutlineContentFallback(pp)
  }
  if (groups.size === 0) return readOutlineContentFallback(pp)

  const sections: string[] = []
  // 专用通道：章细纲/人物小传（原有）+ 幕级/卷级（②③ 层级注入）+ 关键名词表（直读数据源）
  const targetedCategories = new Set(["chapter", "characters", "act", "volume", "key-terms"])
  for (const config of OUTLINE_CATEGORY_CONFIGS) {
    if (targetedCategories.has(config.category)) continue
    const group = groups.get(config.category)
    if (!group) continue
    const joined = joinOutlineGroup(group, config, options)
    sections.push(`## ${group.label}\n\n${joined}`)
    diagnostics.push({ label: group.label, fileCount: group.files.length, charCount: joined.replace(/\s+/g, "").length })
  }

  // ② 幕级大纲：章细纲落空时，按当前章号推断所在幕，整幕注入 + 幕内位置提示（D1/D7/D8）
  let actHitName: string | null = null
  const actGroup = groups.get("act")
  if (actGroup) {
    const actHit = options.chapterNumber && !options.chapterOutlineHit
      ? findActForChapter(actGroup.files, options.chapterNumber, options.volumeNumber)
      : null
    if (actHit) {
      actHitName = actHit.name
      const position = actHit.range && options.chapterNumber ? describeActPosition(options.chapterNumber, actHit.range) : ""
      const body = position ? `${position}\n\n${actHit.content}` : actHit.content
      sections.push(`## 本章剧情上下文（幕级大纲：${actHit.name}）\n\n${body}`)
      diagnostics.push({ label: `幕级大纲（命中：${actHit.name}）`, fileCount: 1, charCount: body.replace(/\s+/g, "").length })
    } else if (options.chapterNumber) {
      diagnostics.push({
        label: options.chapterOutlineHit
          ? "幕级大纲（未注入：章细纲已命中）"
          : "幕级大纲（未命中：章号超出幕区间或跨卷重合，已降级）",
        fileCount: actGroup.files.length,
        charCount: 0,
      })
    }
  }

  // ③ 分卷大纲：幕未命中（或无幕）时按当前卷注入卷定位（D3）；幕已命中时不注入分卷
  if (!actHitName) {
    const volumeGroup = groups.get("volume")
    if (volumeGroup) {
      const volumeHit = options.chapterNumber && !options.chapterOutlineHit
        ? findVolumeOutlineForChapter(volumeGroup.files, options.chapterNumber, options.volumeNumber)
        : null
      if (volumeHit) {
        sections.push(`## 本章剧情上下文（分卷大纲：${volumeHit.name}）\n\n${volumeHit.content}`)
        diagnostics.push({ label: `分卷大纲（命中：${volumeHit.name}）`, fileCount: 1, charCount: volumeHit.content.replace(/\s+/g, "").length })
      } else if (options.chapterNumber) {
        diagnostics.push({ label: "分卷大纲（未命中当前卷）", fileCount: volumeGroup.files.length, charCount: 0 })
      }
    }
  }

  return { text: sections.join("\n\n"), diagnostics }
}

async function readOutlineContentFallback(pp: string): Promise<OutlineReadingResult> {
  try {
    const results = await searchWiki(pp, "outline type:outline")
    if (results.length > 0) {
      const contents = await Promise.all(
        results.slice(0, 12).map(async (result) => {
          try {
            return (await readFile(result.path)).slice(0, 2500)
          } catch {
            return ""
          }
        }),
      )
      const text = joinNonEmpty(contents, "\n\n---\n\n").slice(0, 12000)
      return { text, diagnostics: [{ label: "大纲(搜索召回)", fileCount: results.length, charCount: text.replace(/\s+/g, "").length }] }
    }
  } catch {}
  return { text: "", diagnostics: [] }
}

function flattenOutlineMarkdownFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) files.push(...flattenOutlineMarkdownFiles(node.children))
    } else if (node.name.toLowerCase().endsWith(".md")) files.push(node)
  }
  return files
}

function readFrontmatterChapterNumber(content: string): number | undefined {
  const raw = parseFrontmatter(content).frontmatter?.chapter_number
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function numberToChineseChapter(value: number): string {
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"]
  if (value <= 10) {
    if (value === 10) return "十"
    return digits[value] ?? String(value)
  }
  if (value < 20) return `十${digits[value - 10]}`
  if (value < 100) {
    const tens = Math.floor(value / 10)
    const ones = value % 10
    return `${digits[tens]}十${ones === 0 ? "" : digits[ones]}`
  }
  if (value < 1000) {
    const hundreds = Math.floor(value / 100)
    const rest = value % 100
    if (rest === 0) return `${digits[hundreds]}百`
    if (rest < 10) return `${digits[hundreds]}百零${digits[rest]}`
    return `${digits[hundreds]}百${numberToChineseChapter(rest)}`
  }
  return String(value)
}

function chapterLabels(chapterNumber: number): string[] {
  return [`第${chapterNumber}章`, `第${numberToChineseChapter(chapterNumber)}章`]
}

function includesChapterMarker(text: string, chapterNumber: number): boolean {
  const compact = text.replace(/\s+/g, "")
  return chapterLabels(chapterNumber).some((label) => compact.includes(label)) ||
    new RegExp(`chapter\\s*${chapterNumber}\\b`, "i").test(text)
}

export function pickChapterOutlineByNumber(
  candidates: Array<{ path: string; content: string }>,
  chapterNumber: number,
): string {
  const frontmatterMatch = candidates.find((candidate) => readFrontmatterChapterNumber(candidate.content) === chapterNumber)
  if (frontmatterMatch) return frontmatterMatch.content.slice(0, 4000)

  const headingMatch = candidates.find((candidate) =>
    includesChapterMarker(candidate.content, chapterNumber) || includesChapterMarker(candidate.path, chapterNumber),
  )
  if (headingMatch) return headingMatch.content.slice(0, 4000)

  return ""
}

async function readChapterOutlineDirect(pp: string, chapterNumber: number): Promise<string> {
  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    const files = flattenOutlineMarkdownFiles(tree)
    const candidates = await Promise.all(
      files.slice(0, 80).map(async (file) => ({
        path: file.path,
        content: await readFile(file.path).catch(() => ""),
      })),
    )
    return pickChapterOutlineByNumber(
      candidates.filter((candidate) => candidate.content.trim()),
      chapterNumber,
    )
  } catch {
    return ""
  }
}

export async function readChapterOutlineContent(pp: string, chapterNumber?: number): Promise<string> {
  if (!chapterNumber) return ""
  const direct = await readChapterOutlineDirect(pp, chapterNumber)
  if (direct.trim()) return direct
  const queries = [
    `第${chapterNumber}章细纲 outline`,
    `chapter ${chapterNumber} outline`,
    `chapter_number:${chapterNumber} outline_type:chapter-outline`,
  ]
  for (const query of queries) {
    try {
      const results = await searchWiki(pp, query)
      if (results.length > 0) {
        return (await readFile(results[0].path)).slice(0, 3000)
      }
    } catch {}
  }
  return ""
}

// 以下函数已被数据源模式使用，但通过动态导入，TypeScript 无法检测到
// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readSnapshotContext(
  pp: string,
  chapterNumber: number | undefined,
  recentSummaryWindow: number,
  snapshotLookback: number,
): Promise<{
  recentSummaries: string[]
  previousChapterEnding: string
  characterStates: string
  foreshadowingSignals: string[]
  timeline: string
}> {
  const snapshotNumbers = await listSnapshots(pp)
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
    ? selectLookbackChapterNumbers(chapterNumber, snapshotLookback)
    : [...snapshotNumbers].sort((a, b) => b - a).slice(0, snapshotLookback)
  const summaryNumbers = chapterNumber
    ? snapshotNumbers.filter((n) => n < chapterNumber).slice(-recentSummaryWindow)
    : snapshotNumbers.slice(-recentSummaryWindow)

  const [lookbackSnapshots, summarySnapshots] = await Promise.all([
    Promise.all(lookbackNumbers.map((n) => loadSnapshot(pp, n))),
    Promise.all(summaryNumbers.map((n) => loadSnapshot(pp, n))),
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
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readRecentChapterSummaries(pp: string, count: number): Promise<string[]> {
  const summaries: string[] = []
  try {
    const results = await searchWiki(pp, "type:chapter")
    for (const r of results.slice(0, count)) {
      try {
        const content = await readFile(r.path)
        const parsed = parseFrontmatter(content)
        const fm = parsed.frontmatter as Record<string, unknown> | null
        const meta = fm ? parseChapterMeta(fm) : null
        if (meta) {
          const bodyStart = content.indexOf("---", 4)
          const body = bodyStart >= 0 ? content.slice(bodyStart + 3).trim() : content
          summaries.push(`第${meta.chapterNumber}章 (${meta.status}): ${body.slice(0, 500)}`)
        }
      } catch {}
    }
  } catch {}
  return summaries
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readPreviousChapterEnding(pp: string, chapterNumber?: number): Promise<string> {
  if (!chapterNumber || chapterNumber <= 1) return ""
  try {
    const results = await searchWiki(pp, `chapter_number:${chapterNumber - 1}`)
    if (results.length > 0) {
      const content = await readFile(results[0].path)
      const lines = content.split("\n")
      const lastLines = lines.slice(-10).join("\n")
      return lastLines
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readCharacterStates(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "type:entity character")
    if (results.length > 0) {
      const contents = await Promise.all(results.slice(0, 5).map(r => readFile(r.path).catch(() => "")))
      return contents.filter(Boolean).join("\n---\n").slice(0, 3000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readCognitionStates(pp: string): Promise<string> {
  try {
    const state = await loadCognitionState(pp)
    if (!state) return ""
    return cognitionToContextText(state)
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readForeshadowingStates(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "伏笔 foreshadowing")
    if (results.length > 0) {
      const contents = await Promise.all(results.slice(0, 3).map(r => readFile(r.path).catch(() => "")))
      return contents.filter(Boolean).join("\n---\n").slice(0, 2000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readTimeline(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "timeline 时间线")
    if (results.length > 0) {
      const content = await readFile(results[0].path)
      return content.slice(0, 2000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readRelatedSettings(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "setting 设定 location 地点")
    if (results.length > 0) {
      const contents = await Promise.all(results.slice(0, 3).map(r => readFile(r.path).catch(() => "")))
      return contents.filter(Boolean).join("\n---\n").slice(0, 2000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readCanonRules(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "canon 正史 rule 规则")
    if (results.length > 0) {
      const content = await readFile(results[0].path)
      return content.slice(0, 2000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readWritingStyle(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "style 风格 writing 写作")
    if (results.length > 0) {
      const content = await readFile(results[0].path)
      return content.slice(0, 1000)
    }
  } catch {}
  return ""
}

// @ts-expect-error - 函数通过动态导入在 context-data-sources.ts 中使用
async function readVolumeContext(
  pp: string,
  chapterNumber: number | undefined,
): Promise<string> {
  if (!chapterNumber) return ""
  try {
    const volumes = await getChapterVolumes(pp, chapterNumber)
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
}

export async function searchRelevantContent(
  pp: string,
  task: string,
  chapterNumber: number | undefined,
  limit: number,
): Promise<string> {
  const tokens = tokenizeQuery(task)
  const entityHints = tokens.filter(t => t.length >= 2).slice(0, 5)
  const queryParts = [task]
  if (chapterNumber) {
    queryParts.push(`第${chapterNumber}章`)
  }
  if (entityHints.length > 0) {
    queryParts.push(entityHints.join(" "), "伏笔", "人物", "设定", "时间线")
  } else {
    queryParts.push("伏笔", "人物", "设定")
  }
  const query = queryParts.join(" ")

  const [keywordResults, indexResults, vectorResults] = await Promise.all([
    searchWiki(pp, query).catch(() => []),
    searchWiki(pp, `关键词索引 向量索引 ${task}`).catch(() => []),
    runVectorSearchForContext(pp, query, limit).catch(() => []),
  ])

  const seen = new Set<string>()
  const merged: string[] = []

  const add = (title: string, snippet: string) => {
    const key = `${title}|${snippet.slice(0, 50)}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(`- ${title}: ${snippet}`)
    }
  }

  for (const r of keywordResults.slice(0, limit)) {
    add(r.title, r.snippet ?? "")
  }
  for (const r of indexResults.slice(0, limit)) {
    add(r.title, r.snippet ?? "")
  }
  for (const r of vectorResults.slice(0, limit)) {
    add(r.title, r.snippet)
  }

  return merged.slice(0, Math.max(limit, limit * 2)).join("\n")
}

export async function searchRelevantContentUnified(
  pp: string,
  task: string,
  chapterNumber: number | undefined,
  limit: number,
): Promise<string> {
  const tokens = tokenizeQuery(task)
  const entityHints = tokens.filter((t) => t.length >= 2).slice(0, 5)
  const queryParts = [task]
  if (chapterNumber) {
    queryParts.push(`chapter ${chapterNumber}`)
  }
  if (entityHints.length > 0) {
    queryParts.push(entityHints.join(" "), "伏笔", "人物", "设定", "时间线")
  } else {
    queryParts.push("伏笔", "人物", "设定")
  }
  const query = queryParts.join(" ")

  const [semanticResults, indexResults, vectorResults] = await Promise.all([
    novelMixedSearch({
      projectPath: pp,
      query,
      chapterNumber,
      topK: Math.max(limit * 2, 6),
      authoritativeOnly: true,
      includeKeyword: true,
      includeVector: true,
      includeGraph: true,
      includeRecentChapters: true,
      includeCanon: true,
    }).catch(() => []),
    searchWiki(pp, `关键词索引 向量索引 ${task}`, {
      rerank: true,
      topK: Math.max(limit, 4),
      rerankPurpose: "用于补充剧情上下文中的索引和记忆条目。",
    }).catch(() => []),
    runVectorSearchForContext(pp, query, limit).catch(() => []),
  ])

  const candidates = [
    ...semanticResults.map((result) => ({
      id: `${result.type}:${result.path}`,
      path: result.path,
      title: result.title,
      snippet: result.snippet ?? "",
      source: result.type,
    })),
    ...indexResults.map((result) => ({
      id: `index:${result.path}`,
      path: result.path,
      title: result.title,
      snippet: result.snippet ?? "",
      source: "index",
    })),
    ...vectorResults.map((result, index) => ({
      id: `vector-context:${index}:${result.title}`,
      path: result.path,
      title: result.title,
      snippet: result.snippet,
      source: "vector_context",
    })),
  ].filter((item) => {
    const path = typeof (item as { path?: unknown }).path === "string"
      ? (item as { path?: string }).path ?? ""
      : ""
    const snippet = item.snippet ?? ""
    if (!path || isHistoricalProjectionSnippet(path, snippet)) return false
    return isAuthoritativeGenerationPath(path)
  })

  const reranked = await rerankCandidates(query, candidates, {
    topK: Math.max(limit * 2, limit),
    purpose: "用于构建小说写作上下文，优先保留最能支撑当前章节任务的记忆、设定、伏笔和正史约束。",
  }).catch(() => candidates)

  const merged: string[] = []
  const seen = new Set<string>()
  for (const result of reranked) {
    const key = `${result.title}|${result.snippet.slice(0, 50)}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(`- ${result.title}: ${result.snippet}`)
  }

  return merged.slice(0, Math.max(limit * 2, limit)).join("\n")
}

async function runVectorSearchForContext(
  pp: string,
  query: string,
  limit: number,
): Promise<{ title: string; snippet: string; path: string }[]> {
  const embCfg = useWikiStore.getState().embeddingConfig
  if (!embCfg.enabled || !embCfg.model) return []

  try {
    const { searchByEmbedding } = await import("@/lib/embedding")
    const vectorResults = await searchByEmbedding(pp, query, embCfg, Math.max(limit * 2, 10))
    if (vectorResults.length === 0) return []

    const items: { title: string; snippet: string; path: string }[] = []
    const dirs = ["entities", "concepts", "sources", "synthesis", "comparison", "queries"]

    for (const vr of vectorResults.slice(0, limit)) {
      let found = false
      for (const dir of dirs) {
        const tryPath = `${pp}/wiki/${dir}/${vr.id}.md`
        try {
          const content = await readFile(tryPath)
          const title = content.match(/^#\s+(.+)/m)?.[1]?.trim()
            ?? content.match(/^---\ntitle:\s*(.+)/m)?.[1]?.trim()
            ?? vr.id
          items.push({ title, snippet: content.slice(0, 300).replace(/\n/g, " "), path: tryPath })
          found = true
          break
        } catch {}
      }
      if (!found) {
        const tryPath = `${pp}/wiki/${vr.id}.md`
        try {
          const content = await readFile(tryPath)
          items.push({ title: vr.id, snippet: content.slice(0, 300).replace(/\n/g, " "), path: tryPath })
        } catch {}
      }
    }
    return items
  } catch {
    return []
  }
}

export async function searchGraphRelevantContent(
  pp: string,
  task: string,
  _chapterNumber: number | undefined,
): Promise<string> {
  try {
    const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
    const graph = await buildRetrievalGraph(pp)
    if (graph.nodes.size === 0) return ""

    const tokens = tokenizeQuery(task)
    const candidateNames = new Set<string>()

    for (const token of tokens) {
      if (token.length >= 2) candidateNames.add(token)
    }

    for (const [, node] of graph.nodes) {
      if (task.includes(node.title) || task.includes(node.id)) {
        candidateNames.add(node.title)
        candidateNames.add(node.id)
      }
      for (const name of candidateNames) {
        if (node.title.includes(name) || node.id.includes(name)) {
          candidateNames.add(node.title)
          candidateNames.add(node.id)
        }
      }
    }

    const seenIds = new Set<string>()
    const scoredNodes: { title: string; snippet: string; relevance: number }[] = []

    for (const name of candidateNames) {
      const matchedNodes = Array.from(graph.nodes.values()).filter(
        n => n.title.includes(name) || n.id.includes(name),
      )
      for (const matchedNode of matchedNodes) {
        if (seenIds.has(matchedNode.id)) continue
        seenIds.add(matchedNode.id)

        const related = getRelatedNodes(matchedNode.id, graph, 5)
        for (const { node, relevance } of related) {
          if (seenIds.has(node.id)) continue
          seenIds.add(node.id)
          try {
            const content = await readFile(node.path)
            scoredNodes.push({
              title: node.title,
              snippet: content.slice(0, 300).replace(/\n/g, " "),
              relevance: Math.round(relevance * 100) / 100,
            })
          } catch {}
        }
      }
    }

    scoredNodes.sort((a, b) => b.relevance - a.relevance)
    const topNodes = await rerankCandidates(
      task,
      scoredNodes.slice(0, 10).map((node, index) => ({
        id: `graph:${index}:${node.title}`,
        title: node.title,
        snippet: node.snippet,
        source: "graph_context",
        relevance: node.relevance,
      })),
      {
        topK: 10,
        purpose: "用于补充图谱关联上下文，优先保留和当前任务最直接相关的关联节点。",
      },
    ).catch(() => scoredNodes.slice(0, 10))
    if (topNodes.length === 0) return ""

    return topNodes.map(
      n => `- 【${n.title}】(关联度 ${n.relevance}): ${n.snippet}`,
    ).join("\n")
  } catch {
    return ""
  }
}

export function extractChapterGoal(outline: string, chapterNumber?: number): string {
  if (!chapterNumber || !outline) return ""
  const cleaned = outline.replace(/^---[\s\S]*?---\s*/m, "").trim()
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const compact = trimmed.replace(/\s+/g, "")
    for (const label of chapterLabels(chapterNumber)) {
      if (compact.includes(label)) {
        const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const rest = trimmed.replace(new RegExp(`^#*\\s*${escapedLabel}[：:、\\s-]*`), "").trim()
        return (rest || cleaned).slice(0, 2500)
      }
    }
    const englishMatch = trimmed.match(new RegExp(`^#*\\s*Chapter\\s*${chapterNumber}[：:\\s-]*(.+)?$`, "i"))
    if (englishMatch) {
      return ((englishMatch[1] ?? "").trim() || cleaned).slice(0, 2500)
    }
  }
  if (includesChapterMarker(cleaned, chapterNumber)) return cleaned.slice(0, 2500)
  return ""
}

interface FieldConfig {
  titleKey: string
  fieldKey: keyof ContextPack
}

const FIELD_CONFIGS: FieldConfig[] = [
  { titleKey: "novel.contextPack.currentChapterGoal", fieldKey: "chapterGoal" },
  { titleKey: "novel.contextPack.mustDo.title", fieldKey: "mustDo" },
  { titleKey: "novel.contextPack.mustAvoid.title", fieldKey: "mustAvoid" },
  { titleKey: "novel.contextPack.nextChapterAdvice.title", fieldKey: "nextChapterAdvice" },
  { titleKey: "novel.contextPack.soulDoc", fieldKey: "soulDoc" },
  { titleKey: "novel.contextPack.recentRevisionDirectives", fieldKey: "revisionDirectives" },
  { titleKey: "novel.contextPack.requiredOutline", fieldKey: "outline" },
  { titleKey: "novel.contextPack.recentPlotSummaries", fieldKey: "recentSummaries" },
  { titleKey: "novel.contextPack.previousChapterEnding", fieldKey: "previousChapterEnding" },
  { titleKey: "novel.contextPack.characterStates", fieldKey: "characterStates" },
  { titleKey: "novel.contextPack.characterAuras", fieldKey: "characterAuras" },
  { titleKey: "novel.contextPack.cognitionStates", fieldKey: "cognitionStates" },
  { titleKey: "novel.contextPack.foreshadowingStates", fieldKey: "foreshadowingStates" },
  { titleKey: "novel.contextPack.timeline", fieldKey: "timeline" },
  { titleKey: "novel.contextPack.terminologyGuard", fieldKey: "terminologyGuard" },
  { titleKey: "novel.contextPack.keyTerms", fieldKey: "keyTerms" },
  { titleKey: "novel.contextPack.relatedSettings", fieldKey: "relatedSettings" },
  { titleKey: "novel.contextPack.canonRules", fieldKey: "canonRules" },
  { titleKey: "novel.contextPack.characterBios", fieldKey: "characterBios" },
  { titleKey: "novel.contextPack.writingStyle", fieldKey: "writingStyle" },
  { titleKey: "novel.contextPack.searchResults", fieldKey: "searchResults" },
  { titleKey: "novel.contextPack.graphSearchResults", fieldKey: "graphSearchResults" },
]

export function contextPackToPrompt(pack: ContextPack, tokenBudget?: number): string {
  return contextPackToPromptWithReport(pack, tokenBudget).prompt
}

export function contextPackToPromptWithReport(pack: ContextPack, tokenBudget?: number): ContextPromptResult {
  const sections: string[] = []

  sections.push(i18n.t("novel.contextPack.title"))
  sections.push("")
  sections.push(i18n.t("novel.contextPack.currentTask"))
  sections.push(pack.task)
  sections.push("")

  const fieldSections: { title: string; content: string | string[] }[] = []
  for (const config of FIELD_CONFIGS) {
    const content = pack[config.fieldKey] as string | string[]
    const hasContent = Array.isArray(content) ? content.length > 0 : Boolean(content)
    if (!hasContent) continue
    fieldSections.push({ title: i18n.t(config.titleKey), content })
  }

  fieldSections.sort((a, b) => {
    const keyA = a.title.replace(/^##\s*/, "")
    const keyB = b.title.replace(/^##\s*/, "")
    const priorityA = SECTION_PRIORITY[keyA] ?? 999
    const priorityB = SECTION_PRIORITY[keyB] ?? 999
    return priorityA - priorityB
  })

  // 终稿行级去重（2026-11-09 阶段3 去重C）：按优先级序跨区块去重——完全相同的行只保留
  // 首次出现，兜住指令区瘦身与降级补缺漏掉的字面重复。空行与纯分隔线原样保留。
  const seenLines = new Set<string>()
  for (const section of fieldSections) {
    if (Array.isArray(section.content)) {
      section.content = section.content
        .map((item) => dedupeLinesKeepFirst(item, seenLines))
        .filter((item) => item.trim().length > 0)
    } else {
      section.content = dedupeLinesKeepFirst(section.content, seenLines)
    }
  }

  for (const { title, content } of fieldSections) {
    sections.push(title)
    if (Array.isArray(content)) {
      content.forEach(item => sections.push(item))
    } else {
      sections.push(content)
    }
    sections.push("")
  }

  const fullPrompt = sections.join("\n")

  if (tokenBudget && tokenBudget > 0 && fullPrompt.length > tokenBudget) {
    const targetChars = tokenBudget
    const taskBlock = `${i18n.t("novel.contextPack.title")}\n\n${i18n.t("novel.contextPack.currentTask")}\n${pack.task}`
    if (taskBlock.length >= targetChars) {
      const prompt = taskBlock.slice(0, targetChars)
      return {
        prompt,
        items: createContextPromptReportItems(fieldSections, []),
        missing: getMissingContextFieldTitles(pack),
        taskGoalMissing: !pack.chapterGoal.trim() && !pack.outline.trim(),
      }
    }
    const ordered = [...fieldSections].sort((a, b) =>
      (SECTION_PRIORITY[a.title.replace(/^##\s*/, "")] ?? 999) -
      (SECTION_PRIORITY[b.title.replace(/^##\s*/, "")] ?? 999))
    const selected: typeof ordered = []
    const omitted: string[] = []
    const omittedTitle = "## 省略区块"
    const taskPrefix = `${taskBlock}\n\n`
    const omissionPrefix = `\n\n${omittedTitle}\n`
    const availableSectionChars = Math.max(0, targetChars - taskPrefix.length - (ordered.length ? omissionPrefix.length : 0) - (ordered.length ? 2 : 0))
    let remainingSectionChars = availableSectionChars
    for (const section of ordered) {
      const content = Array.isArray(section.content) ? section.content.join("\n") : section.content
      const sectionChars = section.title.length + content.length + 3
      const existingOmissionChars = omitted.length ? 0 : omissionPrefix.length
      if (sectionChars <= remainingSectionChars - existingOmissionChars) {
        selected.push(section)
        remainingSectionChars -= sectionChars
        continue
      }

      const partialChars = remainingSectionChars - existingOmissionChars - section.title.length - 1
      if (partialChars > 0 && omitted.length === 0) {
        selected.push({ ...section, content: content.slice(0, partialChars) })
        remainingSectionChars = 0
      }
      omitted.push(section.title.replace(/^##\s*/, ""))
    }

    const buildPrompt = () => {
      const result = [taskBlock, ...selected.map(({ title, content }) => `${title}\n${Array.isArray(content) ? content.join("\n") : content}`)]
      if (omitted.length) result.push(`${omittedTitle}\n${omitted.map((title) => `- ${title}`).join("\n")}`)
      return result.join("\n\n")
    }
    let prompt = buildPrompt()
    if (prompt.length > targetChars) {
      const marker = "\n\n## 省略区块"
      const taskText = taskBlock.slice(0, Math.max(0, targetChars - marker.length))
      prompt = `${taskText}${marker.slice(0, Math.max(0, targetChars - taskText.length))}`
      selected.splice(0)
    }
    return {
      prompt,
      items: createContextPromptReportItems(fieldSections, selected),
      missing: getMissingContextFieldTitles(pack),
      taskGoalMissing: !pack.chapterGoal.trim() && !pack.outline.trim(),
    }
  }

  return {
    prompt: fullPrompt,
    items: createContextPromptReportItems(fieldSections, fieldSections),
    missing: getMissingContextFieldTitles(pack),
    taskGoalMissing: !pack.chapterGoal.trim() && !pack.outline.trim(),
  }
}

function createContextPromptReportItems(
  allSections: Array<{ title: string; content: string | string[] }>,
  includedSections: Array<{ title: string; content: string | string[] }>,
): ContextPromptReportItem[] {
  // 直接读取结构化装配结果，不在 prompt 中搜索“##”。
  // 项目灵魂/大纲等正文本身也含 Markdown 标题，旧扫描法会把正文小标题误判为区块结束。
  const injectedCharsByTitle = new Map<string, number>()
  for (const section of includedSections) {
    const contentText = Array.isArray(section.content) ? section.content.join("\n") : section.content
    injectedCharsByTitle.set(section.title, contentText.length)
  }
  return allSections.map(({ title, content }) => {
    const contentText = Array.isArray(content) ? content.join("\n") : content
    const injectedChars = injectedCharsByTitle.get(title) ?? 0
    const isIncluded = injectedCharsByTitle.has(title)
    return {
      title: title.replace(/^##\s*/, ""),
      status: !isIncluded ? "not-injected" : injectedChars < contentText.length ? "truncated" : "injected",
      chars: injectedChars,
    }
  })
}

function getMissingContextFieldTitles(pack: ContextPack): string[] {
  return pack.chapterGoal.trim() || pack.outline.trim() ? [] : ["当前章节目标/章纲"]
}

/**
 * 上下文构建降级：当 buildContextPackFromRawData 因数据问题崩溃时，返回一个最小可用上下文包。
 */
function fallbackContextPack(context: ContextLoadContext): ContextPack {
  return {
    task: context.task,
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
    keyTerms: "",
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
  }
}
