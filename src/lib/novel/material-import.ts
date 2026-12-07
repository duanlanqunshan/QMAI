import { createDirectory, listDirectory, readFile, writeFile, deleteFile } from "@/commands/fs"
import { getFileName, getFileStem, normalizePath } from "@/lib/path-utils"
import { OUTLINE_IMPORT_EXTENSIONS } from "@/lib/novel/outline-import"
import { writeSoulDoc } from "@/lib/novel/soul-doc"
import { createCustomCharacterAura, listCharacterAuras, type CharacterAuraInput } from "@/lib/novel/character-aura"
import { resolveNovelModelConfig } from "@/lib/novel/model-resolver"
import { makeSafeFileSlug } from "@/lib/wiki-filename"
import { analyzeSingleMaterial, extractVolumeKeyFromTitle, type MaterialImportMode } from "@/lib/novel/material-analyze"
import type { MaterialAnalysisItem } from "@/lib/novel/material-analyze"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"

export type MaterialTargetType =
  | "chapter_outline"
  | "character_profile"
  | "organization"
  | "power_system"
  | "foreshadowing"
  | "location"
  | "story_outline"
  | "volume_outline"
  | "act_outline"
  | "writing_method"
  | "project_soul"
  | "character_soul"
  | "unknown"
  | "custom"

interface MaterialClassification {
  targetType: MaterialTargetType
  title: string
  summary: string
  chapterNumber?: number
  characterName?: string
}

interface MaterialImportResultItem {
  sourcePath: string
  targetType: MaterialTargetType
  title: string
  outputPath: string
  verified: boolean
  verificationMessage?: string
}

export interface MaterialImportResult {
  items: MaterialImportResultItem[]
  errors: string[]
}





function heuristicClassify(fileName: string, content: string): MaterialClassification {
  const loweredName = fileName.toLowerCase()
  const loweredContent = content.slice(0, 4000).toLowerCase()
  const combined = `${loweredName}\n${loweredContent}`

  const chapterMatch = fileName.match(/第\s*(\d+)\s*[章节回]/i)
  const chapterNumber = chapterMatch ? Number.parseInt(chapterMatch[1], 10) : undefined

  if (/章节细纲|章纲|分章大纲|chapter outline/.test(combined)) {
    return { targetType: "chapter_outline", title: getFileStem(fileName) || fileName, summary: "", chapterNumber }
  }
  if (/人物小传|人物设定|角色设定|character brief|character profile/.test(combined)) {
    return { targetType: "character_profile", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/组织势力|势力设定|阵营|组织设定|faction|organization/.test(combined)) {
    return { targetType: "organization", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/金手指|能力体系|力量体系|规则体系|power system|ability system/.test(combined)) {
    return { targetType: "power_system", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/伏笔计划|伏笔|回收计划|foreshadow/.test(combined)) {
    return { targetType: "foreshadowing", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/地点设定|场景设定|地图设定|location|place setting/.test(combined)) {
    return { targetType: "location", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/总大纲|故事大纲|剧情总纲|世界观总纲|世界观总述|story outline|overall outline/.test(combined)) {
    return { targetType: "story_outline", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/写作方法|创作方法|写作技巧|创作技巧|篇幅控制|字数控制|检查清单|自查清单|写作检查/.test(combined)) {
    return { targetType: "writing_method", title: getFileStem(fileName) || fileName, summary: "" }
  }
  // 幕级大纲（2026-11-09 阶段3，先于分卷）：非 AI 模式按文件级信号分拣——幕信号取自文件名或显式词，
  // 不看正文（整本文档正文常含「第X幕」引用，避免整本文档被整文件拖成幕）。
  if (/幕级大纲|幕纲|act outline/.test(combined) || /第\s*[一二三四五六七八九十百千\d]+\s*幕/.test(fileName)) {
    return { targetType: "act_outline", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/分卷大纲|卷定位|分卷|卷纲|volume outline/.test(combined) || /第\s*[一二三四五六七八九十百千\d]+\s*卷/.test(fileName)) {
    return { targetType: "volume_outline", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/项目灵魂|写作风格|创作理念|soul doc|project soul/.test(combined)) {
    return { targetType: "project_soul", title: getFileStem(fileName) || fileName, summary: "" }
  }
  if (/角色灵魂|人物灵魂|性格内核|说话风格|人物行为|aura/.test(combined)) {
    return { targetType: "character_soul", title: getFileStem(fileName) || fileName, summary: "" }
  }

  return { targetType: "unknown", title: getFileStem(fileName) || fileName, summary: "" }
}

function yamlEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function generateImportId(): string {
  return `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function normalizeLooseTitle(title: string): string {
  return title.trim().toLowerCase().replace(/[\s\u00a0\u3000，。、：；！？·\-—–_《》【】（）""''「」『』]/g, "")
}

function getChapterDedupKey(item: MaterialAnalysisItem): string {
  if (item.chapter_number != null) {
    // 2026-11-09 阶段3：键带卷号——跨卷同章号（不同卷各自的第1章）不再互相吞并
    const volumeKey = extractVolumeKeyFromTitle(item.title) ?? "-"
    return `ch:${volumeKey}:${item.chapter_number}`
  }
  return `ch:${normalizeLooseTitle(item.title)}:${normalizePath(item.sourcePath)}`
}

async function ensureOutlineDirectory(projectPath: string, folderName: string): Promise<string> {
  const current = `${normalizePath(projectPath)}/wiki/outlines/${makeSafeFileSlug(folderName, "folder")}`
  await createDirectory(`${normalizePath(projectPath)}/wiki`).catch(() => {})
  await createDirectory(`${normalizePath(projectPath)}/wiki/outlines`).catch(() => {})
  await createDirectory(current).catch(() => {})
  return current
}

function buildOutlineMarkdown(item: MaterialAnalysisItem, importBatch: string): string {
  const lines = [
    "---",
    "type: outline",
    `title: "${yamlEscape(item.title)}"`,
    ...(item.outline_type ? [`outline_type: ${item.outline_type}`] : []),
    ...(item.outline_category ? [`outline_category: ${item.outline_category}`] : []),
    `outline_folder: "${yamlEscape(item.outline_folder)}"`,
    ...(item.chapter_number ? [`chapter_number: ${item.chapter_number}`] : []),
    `sources: [${item.sources.map((source) => `"${yamlEscape(source)}"`).join(", ")}]`,
    `import_id: "${importBatch}"`,
    `imported_at: ${new Date().toISOString()}`,
    "---",
    "",
    `# ${item.title}`,
    "",
    item.content.trim(),
    "",
  ]
  return lines.join("\n")
}

async function saveOutlineItem(projectPath: string, item: MaterialAnalysisItem, importBatch: string): Promise<string> {
  const folder = item.outline_folder || "未分类导入"
  const dir = await ensureOutlineDirectory(projectPath, folder)
  let fileName: string
  if (item.targetType === "chapter_outline" && item.chapter_number != null) {
    const padded = String(item.chapter_number).padStart(3, "0")
    const namePart = item.title.replace(/^第\s*\d+\s*[章节回]\s*/, "").trim()
    const slug = namePart ? makeSafeFileSlug(namePart) : ""
    fileName = slug ? `${padded}-第${item.chapter_number}章-${slug}.md` : `${padded}-第${item.chapter_number}章.md`
  } else if (item.targetType === "chapter_outline") {
    const chMatch = item.title.match(/第\s*(\d+)\s*[章节回]/)
    if (chMatch) {
      const chNum = Number.parseInt(chMatch[1], 10)
      const padded = String(chNum).padStart(3, "0")
      const namePart = item.title.replace(/^第\s*\d+\s*[章节回]\s*/, "").trim()
      const slug = namePart ? makeSafeFileSlug(namePart) : ""
      fileName = slug ? `${padded}-第${chNum}章-${slug}.md` : `${padded}-第${chNum}章.md`
    } else {
      fileName = `${makeSafeFileSlug(item.title)}.md`
    }
  } else {
    fileName = `${makeSafeFileSlug(item.title)}.md`
  }
  const targetPath = `${dir}/${fileName}`
  await writeFile(targetPath, buildOutlineMarkdown(item, importBatch))
  return targetPath
}

async function saveToProjectSoul(
  projectPath: string,
  item: MaterialAnalysisItem,
  importBatch: string,
): Promise<string> {
  const trimmed = item.content.trim().slice(0, 12000)
  const newContent = [
    "# 项目灵魂",
    "",
    "---",
    "",
    `## ${item.title}`,
    "",
    `> 来源：${item.sources.join(" / ")}`,
    `> 导入批次：${importBatch}`,
    `> 导入时间：${new Date().toISOString().slice(0, 10)}`,
    "",
    trimmed,
    "",
  ].join("\n")

  await writeSoulDoc(projectPath, newContent)
  return `${normalizePath(projectPath)}/soul.md`
}

async function saveUnknown(
  projectPath: string,
  item: MaterialAnalysisItem,
  importBatch: string,
): Promise<string> {
  const dir = `${normalizePath(projectPath)}/wiki/outlines/未分类导入`
  await createDirectory(dir).catch(() => {})
  const slug = makeSafeFileSlug(item.title)
  const targetPath = `${dir}/${slug}.md`

  const markdown = [
    "---",
    "type: outline",
    `title: "${yamlEscape(item.title)}"`,
    'outline_folder: "未分类导入"',
    `sources: [${item.sources.map((source) => `"${yamlEscape(source)}"`).join(", ")}]`,
    `import_id: "${importBatch}"`,
    `imported_at: ${new Date().toISOString()}`,
    "---",
    "",
    `# ${item.title}`,
    "",
    item.content.trim(),
    "",
  ].join("\n")

  await writeFile(targetPath, markdown)
  return targetPath
}

function splitSoulSections(content: string): {
  styleDescription: string
  behaviorRules: string
  boundaries: string
  notes: string
  expressionDna: string
  mentalModel: string
  decisionHeuristics: string
  valueAntiPatterns: string
} {
  const text = content.trim()
  const short = text.slice(0, 600)
  return {
    styleDescription: short || "（待补充）",
    behaviorRules: text.includes("## 行为") ? text : "请基于该角色灵魂补完稳定行为规则。",
    boundaries: text.includes("## 边界") ? text : "不得覆盖人物小传与剧情硬设定。",
    notes: text.slice(0, 1200),
    expressionDna: text.includes("说话") || text.includes("表达") ? short : "（待补充）",
    mentalModel: text.includes("思维") || text.includes("判断") ? short : "（待补充）",
    decisionHeuristics: text.includes("决策") || text.includes("选择") ? short : "（待补充）",
    valueAntiPatterns: text.includes("厌恶") || text.includes("反感") ? short : "（待补充）",
  }
}

async function saveCharacterSoul(projectPath: string, item: MaterialAnalysisItem): Promise<string> {
  const characterName = item.character_name?.trim() || item.title
  const existingAuras = await listCharacterAuras(projectPath)
  const existingMatch = existingAuras.find(
    (a) => a.name.trim().toLowerCase() === characterName.toLowerCase(),
  )

  if (existingMatch) return `角色灵魂: ${existingMatch.name} (已存在)`

  const sections = splitSoulSections(item.content)
  const input: CharacterAuraInput = {
    name: characterName,
    category: "已命名角色",
    sourceNote: `自动导入来源：${item.sources.join(" / ")}\n时间：${new Date().toISOString().slice(0, 10)}`,
    corpus: item.content.slice(0, 8000),
    styleDescription: item.aura_style_description ?? sections.styleDescription,
    behaviorRules: item.aura_behavior_rules ?? sections.behaviorRules,
    boundaries: item.aura_boundaries ?? sections.boundaries,
    notes: item.aura_notes ?? sections.notes,
    expressionDna: item.aura_expression_dna ?? sections.expressionDna,
    mentalModel: item.aura_mental_model ?? sections.mentalModel,
    decisionHeuristics: item.aura_decision_heuristics ?? sections.decisionHeuristics,
    valueAntiPatterns: item.aura_value_anti_patterns ?? sections.valueAntiPatterns,
    honestyBoundaries: "仅作为小说角色灵魂使用，不覆盖人物小传与大纲硬设定。",
  }

  await createCustomCharacterAura(projectPath, input)
  return `角色灵魂: ${characterName} (新建)`
}

async function verifyImportedItem(
  projectPath: string,
  item: MaterialAnalysisItem,
  outputPath: string,
): Promise<{ verified: boolean; verificationMessage?: string }> {
  try {
    if (item.targetType === "character_soul") {
      const characterName = item.character_name?.trim() || item.title.trim()
      const auras = await listCharacterAuras(projectPath)
      const exists = auras.some((a) => a.name.trim().toLowerCase() === characterName.toLowerCase())
      return exists
        ? { verified: true }
        : { verified: false, verificationMessage: `角色灵魂未在列表中确认：${characterName}` }
    }

    const saved = await readFile(outputPath)
    if (!saved.trim()) {
      return { verified: false, verificationMessage: "目标文件为空" }
    }

    if (item.targetType !== "project_soul" && !saved.includes(item.title)) {
      return { verified: false, verificationMessage: `目标文件缺少标题：${item.title}` }
    }

    return { verified: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { verified: false, verificationMessage: message }
  }
}

async function cleanOutlineFolderForBatch(projectPath: string, folderName: string, importBatch: string): Promise<void> {
  const dir = `${normalizePath(projectPath)}/wiki/outlines/${makeSafeFileSlug(folderName, "folder")}`
  let tree: unknown[]
  try {
    tree = await listDirectory(dir)
  } catch {
    return
  }

  type FileNode = { name: string; path: string; is_dir: boolean; children?: FileNode[] }
  const collectFiles = (nodes: FileNode[]): string[] => {
    const result: string[] = []
    for (const node of nodes) {
      if (node.name.startsWith(".")) continue
      if (node.is_dir) {
        if (Array.isArray(node.children)) result.push(...collectFiles(node.children))
        continue
      }
      if (node.name.endsWith(".md")) result.push(node.path)
    }
    return result
  }

  const files = collectFiles(tree as FileNode[])
  for (const filePath of files) {
    try {
      const content = await readFile(filePath)
      if (content.includes(`import_id: "${importBatch}"`)) {
        await deleteFile(filePath).catch(() => {})
      }
    } catch {
      // ignore read failures for individual files
    }
  }
}

export async function importAnalyzedMaterials(
  projectPath: string,
  items: MaterialAnalysisItem[],
): Promise<MaterialImportResult> {
  const importBatch = generateImportId()

  const dedupMap = new Map<string, MaterialAnalysisItem>()
  const soulItems: MaterialAnalysisItem[] = []
  const soulItemKeys = new Set<string>()

  const foldersToClean = new Set<string>()

  for (const item of items) {
    if (item.targetType === "project_soul") {
      const key = `soul:${item.title.trim().toLowerCase()}`
      if (!soulItemKeys.has(key)) {
        soulItemKeys.add(key)
        soulItems.push(item)
      }
    } else if (item.targetType === "character_soul") {
      const key = `char:${(item.character_name || item.title).toLowerCase().trim()}`
      dedupMap.set(key, item)
    } else if (item.targetType === "chapter_outline") {
      const key = getChapterDedupKey(item)
      dedupMap.set(key, item)
      const folder = item.outline_folder || "章节细纲"
      foldersToClean.add(folder)
    } else {
      const folder = item.outline_folder || "未分类导入"
      const key = `${folder}/${makeSafeFileSlug(item.title)}`
      dedupMap.set(key, item)
      foldersToClean.add(folder)
    }
  }
  const dedupedItems = [...soulItems, ...Array.from(dedupMap.values())]

  for (const folder of foldersToClean) {
    await cleanOutlineFolderForBatch(projectPath, folder, importBatch)
  }

  const imported: MaterialImportResultItem[] = []
  const errors: string[] = []

  for (const item of dedupedItems) {
    try {
      let outputPath: string
      if (item.targetType === "project_soul") {
        outputPath = await saveToProjectSoul(projectPath, item, importBatch)
      } else if (item.targetType === "character_soul") {
        outputPath = await saveCharacterSoul(projectPath, item)
      } else if (item.targetType === "unknown") {
        outputPath = await saveUnknown(projectPath, item, importBatch)
      } else {
        outputPath = await saveOutlineItem(projectPath, item, importBatch)
      }

      const verification = await verifyImportedItem(projectPath, item, outputPath)
      console.warn(
        `[material-import] saved ${item.targetType} "${item.title}" -> ${normalizePath(outputPath)} (${verification.verified ? "verified" : `verify-failed: ${verification.verificationMessage || "unknown"}`})`,
      )

      imported.push({
        sourcePath: item.sourcePath,
        targetType: item.targetType,
        title: item.title,
        outputPath,
        verified: verification.verified,
        verificationMessage: verification.verificationMessage,
      })
      if (!verification.verified) {
        errors.push(`保存校验失败 ${item.title}: ${verification.verificationMessage || "未知原因"}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`保存失败 ${item.title}: ${message}`)
    }
  }

  return { items: imported, errors }
}


async function processSingleSourceFile(
  projectPath: string,
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  useLlmClassification: boolean,
  mode: MaterialImportMode = "auto",
): Promise<MaterialImportResultItem[]> {
  const normalizedPath = normalizePath(sourcePath)
  const fileName = getFileName(normalizedPath)
  if (!fileName || fileName.startsWith(".")) return []

  const content = await readFile(normalizedPath)

  let items: MaterialAnalysisItem[]
  if (useLlmClassification) {
    // AI 分析模式：直接让错误向上冒泡，由上层 analyzeMaterials 统一收集为错误条目
    items = await analyzeSingleMaterial(llmConfig, novelConfig, normalizedPath, content, mode)
  } else {
    // 非 AI 模式：使用关键词规则快速分拣，但明确告知这是降级处理
    const classification = heuristicClassify(fileName, content)
    const folderMap: Record<string, string> = {
      chapter_outline: "章节细纲",
      character_profile: "人物小传",
      organization: "组织势力设定",
      power_system: "金手指与能力体系",
      foreshadowing: "伏笔计划",
      location: "地点设定",
      story_outline: "总大纲",
      volume_outline: "分卷大纲",
      act_outline: "幕级大纲",
      writing_method: "创作方法",
      project_soul: "项目灵魂",
      character_soul: "角色灵魂",
    }
    const outlineTypeMap: Record<string, MaterialAnalysisItem["outline_type"]> = {
      chapter_outline: "chapter-outline",
      story_outline: "story-outline",
      volume_outline: "volume-outline",
      act_outline: "act-outline",
    }
    const outlineCategoryMap: Record<string, MaterialAnalysisItem["outline_category"]> = {
      character_profile: "characters",
      organization: "organizations",
      power_system: "power-system",
      foreshadowing: "foreshadowing",
      location: "locations",
      chapter_outline: "chapter",
      story_outline: "story",
      volume_outline: "volume",
      act_outline: "act",
    }
    items = [{
      sourcePath: normalizedPath,
      sourceName: fileName,
      targetType: classification.targetType,
      type: classification.targetType === "project_soul" ? "project_soul" : classification.targetType === "unknown" ? "unknown" : "outline",
      title: classification.title,
      outline_type: outlineTypeMap[classification.targetType] ?? null,
      outline_category: outlineCategoryMap[classification.targetType] ?? null,
      outline_folder: folderMap[classification.targetType] ?? "未分类导入",
      chapter_number: classification.chapterNumber ?? null,
      character_name: classification.characterName ?? null,
      content: content.slice(0, 12000),
      sources: [fileName],
      custom_category: null,
      aura_style_description: null,
      aura_behavior_rules: null,
      aura_boundaries: null,
      aura_notes: null,
      aura_expression_dna: null,
      aura_mental_model: null,
      aura_decision_heuristics: null,
      aura_value_anti_patterns: null,
    }]
  }

  const result = await importAnalyzedMaterials(projectPath, items)
  return result.items
}

export async function importRawMaterials(
  projectPath: string,
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePaths: string[],
  useLlmClassification = true,
  mode: MaterialImportMode = "auto",
): Promise<MaterialImportResult> {
  const items: MaterialImportResultItem[] = []
  const errors: string[] = []

  for (const sourcePath of sourcePaths) {
    try {
      const results = await processSingleSourceFile(
        projectPath,
        llmConfig,
        novelConfig,
        sourcePath,
        useLlmClassification,
        mode,
      )
      if (results) items.push(...results)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`导入失败 ${getFileName(sourcePath)}: ${message}`)
    }
  }

  return { items, errors }
}

export async function collectRawMaterialFiles(folderPath: string): Promise<string[]> {
  const normalizedPath = normalizePath(folderPath)
  const tree = await listDirectory(normalizedPath)
  const files: string[] = []

  type FileNode = { name: string; path: string; is_dir: boolean; children?: FileNode[] }
  const collect = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (node.name.startsWith(".")) continue
      if (node.is_dir && Array.isArray(node.children)) {
        collect(node.children)
        continue
      }
      if (!node.is_dir) {
        const extension = node.name.includes(".")
          ? node.name.split(".").pop()?.toLowerCase() ?? ""
          : ""
        if ((OUTLINE_IMPORT_EXTENSIONS as readonly string[]).includes(extension)) {
          files.push(node.path)
        }
      }
    }
  }

  collect(tree as FileNode[])
  return files
}

export function resolveModelForImport(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
): LlmConfig {
  return resolveNovelModelConfig(llmConfig, novelConfig, "materialImport").config
}
