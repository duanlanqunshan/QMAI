import { getFileName, getFileStem, normalizePath } from "@/lib/path-utils"
import { resolveNovelModelConfig } from "@/lib/novel/model-resolver"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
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
  | "project_soul"
  | "unknown"

export interface MaterialAnalysisItem {
  sourcePath: string
  sourceName: string
  targetType: MaterialAnalysisTargetType
  type: "outline" | "project_soul" | "unknown"
  title: string
  outline_type: "chapter-outline" | "volume-outline" | "story-outline" | null
  outline_category: "chapter" | "characters" | "locations" | "organizations" | "power-system" | "foreshadowing" | "story" | null
  outline_folder: string
  chapter_number: number | null
  character_name: string | null
  content: string
  sources: string[]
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

const VALID_TARGET_TYPES = new Set<MaterialAnalysisTargetType>([
  "chapter_outline",
  "character_profile",
  "character_soul",
  "organization",
  "power_system",
  "foreshadowing",
  "location",
  "story_outline",
  "volume_outline",
  "project_soul",
  "unknown",
])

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
  "项目灵魂",
  "角色灵魂",
  "未分类导入",
])

function heuristicTargetType(title: string, content: string, fileName: string): MaterialAnalysisTargetType {
  const combined = `${fileName}\n${title}\n${content.slice(0, 2000)}`.toLowerCase()

  // 1. project_soul
  if (/项目灵魂|写作风格|创作理念|世界观总纲|soul doc|project soul|作者取向|创作准则|绝对禁忌/i.test(combined)) {
    return "project_soul"
  }
  // 2. character_soul
  if (/角色灵魂|人物灵魂|性格内核|说话风格|行为模式|思维模式|决策偏好|价值排序|情绪触发|表达风格|aura/i.test(combined)) {
    return "character_soul"
  }
  // 3. volume_outline
  if (/分卷大纲|分卷|卷纲|volume outline/i.test(combined)) {
    return "volume_outline"
  }
  // 4. story_outline
  if (/总大纲|全局大纲|世界大纲|故事大纲|剧情总纲|story outline|overall outline/i.test(combined)) {
    return "story_outline"
  }
  // 5. chapter_outline
  if (/章节细纲|章纲|分章大纲|章节纲|细纲|chapter outline/i.test(combined) || /第\s*\d+\s*[章节回]/i.test(combined)) {
    return "chapter_outline"
  }
  // 6. character_profile
  if (/人物小传|人物设定|角色设定|character brief|character profile|角色卡|人物|角色|people|character/i.test(combined)) {
    return "character_profile"
  }
  // 7. organization
  if (/组织势力|势力设定|阵营|组织设定|faction|organization|组织|势力|派系/i.test(combined)) {
    return "organization"
  }
  // 8. power_system
  if (/金手指|能力体系|力量体系|规则体系|power system|ability system|能力|升级路径/i.test(combined)) {
    return "power_system"
  }
  // 9. foreshadowing
  if (/伏笔计划|伏笔|回收计划|foreshadow|暗线|回收点/i.test(combined)) {
    return "foreshadowing"
  }
  // 10. location
  if (/地点设定|场景设定|地图设定|location|place setting|地点|地图|场景/i.test(combined)) {
    return "location"
  }

  return "unknown"
}

function buildAnalysisPrompt(fileName: string, content: string): string {
  const snippet = content.slice(0, 48000)
  return [
    "【重要任务说明】",
    "你是一个极其专业的小说项目设定与大纲拆解提炼专家。你现在的任务是：深入阅读、理解输入的小说原始材料，对其进行**逻辑拆解与内容提炼**，然后根据每部分内容的实际意义重新分配到最合适的目标分类中。",
    "你的核心使命是把“庞杂的一整个大文件”打碎提炼，重新整理为“多个高密度的、分类精准的设定/大纲小条目”，落盘到各自对应的位置，而不是原封不动搬运原文！",
    "",
    "【单一职责约束 - 极其重要】",
    "每个文件只应提取属于其核心领域的内容：",
    "- 如果文件名或内容主体明确是“角色卡/人物设定”，就只提取 character_profile 和 character_soul，不要额外输出 project_soul 或 story_outline。",
    "- 如果文件名或内容主体明确是“章节细纲/章纲”，就专注拆分 chapter_outline 和 volume_outline，不要额外输出 project_soul。",
    "- 只有文件内容确实以“创作理念/禁忌/基调”为主题时，才输出 project_soul。",
    "- 只有文件内容确实以“故事主线/宏观冲突/结局走向”为核心时，才输出 story_outline。",
    "- 一个文件中混有少量提及创作理念的段落（如开头引言）不构成输出 project_soul 的理由，应忽略。",
    "",
    "【核心拆解与提炼指令 - 必须严格遵守】",
    "1. 拒绝整段复制或原封不动搬运原文：",
    "   - 严禁原封不动地复制大段或整篇原文。你的 content 必须是理解原作后，按照对应【内容标准 (Schema)】重写的 Markdown 文本。",
    "   - 剔除寒暄、作者废话、大段流水账式的原文，仅保留核心要素。",
    "2. 强制将复合资料物理拆分为多个条目输出：",
    "   - 绝对不要把整个复合文档全部塞进一个 unknown 或者大纲条目里输出！",
    "   - 物理拆分：判断文档内容，如果有多个独立的部分，分别生成独立的 JSON 对象。例如：文档包含多个角色，输出多个 `character_profile`；文档包含十几章甚至上百章的细纲，必须全部拆分为独立的 `chapter_outline`，绝不能合并或遗漏！",
    "3. 限制输出长度以防截断：",
    "   - 常规设定内容长度控制在 300~800 字。若是批量拆分的章节细纲，为防截断可精简至 50~200 字，语言要高密度精炼。",
    "4. 条目标题规范：",
    "   - title 必须是具体的子条目名字（例如具体的角色姓名「林惊羽」，或者「第1章细纲」），严禁直接使用或包含原始文件名。",
    "5. 兜底与防遗漏设计：",
    "   - 如果原始材料中包含预设小标题无法完全涵盖的重要信息（如角色的特殊设定、额外的世界观信息、组织历史渊源等），必须将其提取并归纳到【其他/补充设定】（或【其他补充】）小标题下，绝对不允许直接丢弃！",
    "",
    "【分类目标与内容标准 (Schema) 指南】",
    "提取资料时，你的 `content` 必须严格按照以下对应的 Markdown 格式重写：",
    "",
    "1. project_soul (项目灵魂): 整个小说的创作规范、理念、禁忌。",
    "   - 提取标准：核心立意、故事基调、一句话简介、创作禁忌。",
    "   - content 格式：包含【核心立意】、【故事基调】、【一句话简介】、【创作禁忌】以及【其他补充】（若有）的小标题结构。",
    "",
    "2. story_outline (总大纲/全局大纲): 整个故事在宏观层面上的主线大纲、世界观大纲。",
    "   - 提取标准：宏观起承转合、主线脉络、核心冲突、结局走向。",
    "   - content 格式：包含【主线脉络】、【核心冲突】、【结局走向】以及【其他补充】（若有）的小标题结构。",
    "",
    "3. chapter_outline (章节细纲): 某一章具体的剧情推进、冲突。",
    "   - 提取标准：具体故事片段、情节推进、出场人物。",
    "   - content 格式：包含【本章提要】、【出场人物】、【主要情节】、【核心矛盾】以及【其他补充】（若有）的小标题结构。",
    "",
    "4. character_profile (人物小传): 人物名字、生平履历、关系卡。",
    "   - 提取标准：姓名、外貌、背景、动机、人际关系。【严禁混淆】：此处偏向客观事实与表面特征。",
    "   - content 格式：包含【基础信息】、【核心动机】、【生平履历】、【人际网络】以及【其他/补充设定】（若有）的小标题结构。title 直接设为人物姓名。",
    "",
    "5. character_soul (角色灵魂): 某一核心角色的思维模式、行事逻辑。",
    "   - 提取标准：决策偏好、性格内核、价值边界。【严禁混淆】：此处纯粹为心理学模型与行为禁忌。如果原始材料同时包含小传和灵魂，必须拆分为两个独立的 JSON 对象！",
    "   - content 格式：不需要特定小标题，但需侧重心理和行为分析。character_name 必须填写角色名。",
    "",
    "6. organization (组织势力设定): 门派、家族、阵营等。",
    "   - 提取标准：宗旨目标、组织架构、代表人物、敌对/同盟。",
    "   - content 格式：包含【势力名称】、【宗旨目标】、【组织架构】、【代表人物】、【关系网络】以及【其他/补充设定】（若有）的小标题结构。",
    "",
    "7. power_system (金手指与能力体系): 升级路径、超能力、系统。",
    "   - 提取标准：能力获取、升级条件、限制与代价。",
    "   - content 格式：包含【能力设定】、【获取途径】、【功能描述】、【限制与代价】以及【其他/补充设定】（若有）的小标题结构。",
    "",
    "8. foreshadowing (伏笔计划): 核心伏笔、暗线布置。",
    "   - 提取标准：悬念设定、牵涉人物、回收计划。",
    "   - content 格式：包含【伏笔内容】、【埋伏笔位置】、【回收位置】、【牵涉人物/事件】以及【其他/补充设定】（若有）的小标题结构。",
    "",
    "9. location (地点设定): 地名、风土人情。",
    "   - 提取标准：地理特征、特殊法则、相关势力、重要事件。",
    "   - content 格式：包含【地点名称】、【地理特征】、【风土人情】、【重要事件】以及【其他/补充设定】（若有）的小标题结构。",
    "",
    "10. volume_outline (分卷大纲): 小说某一卷的大纲和矛盾。",
    "   - 提取标准：卷主线、核心事件、角色成长。",
    "   - content 格式：自由提取该卷核心内容。",
    "",
    "11. unknown (未分类导入): 无法归入以上任何一类的零散灵感。",
    "   - content 格式：保留原始上下文，提取核心摘要。",
    "",
    "【输出格式限制】",
    "你必须只输出一个标准的 JSON 数组，严禁任何 markdown 围栏之外的解释。格式如下：",
    "[",
    "  {",
    '    "targetType": "chapter_outline" | "character_profile" | "character_soul" | "organization" | "power_system" | "foreshadowing" | "location" | "story_outline" | "volume_outline" | "project_soul" | "unknown",',
    '    "type": "outline" | "project_soul" | "unknown",',
    '    "title": "具体的标题，例如角色名、第N章细纲，严禁包含原始文件名",',
    '    "outline_type": "chapter-outline" | "volume-outline" | "story-outline" | null,',
    '    "outline_category": "chapter" | "characters" | "locations" | "organizations" | "power-system" | "foreshadowing" | "story" | null,',
    '    "outline_folder": "章节细纲" | "人物小传" | "角色灵魂" | "组织势力设定" | "金手指与能力体系" | "伏笔计划" | "地点设定" | "总大纲" | "分卷大纲" | "项目灵魂" | "未分类导入",',
    '    "chapter_number": number | null,',
    '    "character_name": "具体角色姓名" | null,',
    '    "content": "严格遵循上述【内容标准 (Schema)】生成的高密度提炼后的 Markdown 正文，严禁整段复制原文",',
    '    "sources": ["当前原文件名"],',
    '    "aura_style_description": null,',
    '    "aura_behavior_rules": null,',
    '    "aura_boundaries": null,',
    '    "aura_notes": null,',
    '    "aura_expression_dna": null,',
    '    "aura_mental_model": null,',
    '    "aura_decision_heuristics": null,',
    '    "aura_value_anti_patterns": null',
    "  }",
    "]",
    "",
    `原始材料文件名：${fileName}`,
    "",
    "原始材料内容（提炼来源）：",
    snippet,
  ].join("\n")
}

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
  let targetType = VALID_TARGET_TYPES.has(rawTargetType) ? rawTargetType : "unknown"

  if (targetType === "unknown") {
    const heur = heuristicTargetType(title, content, fallbackSourceName)
    if (heur !== "unknown") {
      targetType = heur
    }
  }

  const defaultFolder = 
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
    outline_folder: VALID_OUTLINE_FOLDERS.has(rawFolder) ? rawFolder : defaultFolder,
    chapter_number,
    character_name,
    content,
    sources: sources.length > 0 ? sources : [fallbackSourceName],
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

function isChapterDenseFile(content: string): boolean {
  const matches = content.match(CHAPTER_HEADING_LINE_RE)
  return (matches?.length ?? 0) >= 10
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

function getChapterIdentity(item: Pick<MaterialAnalysisItem, "title" | "chapter_number">): string {
  const titleNorm = normalizeChapterHeading(item.title)
  return item.chapter_number != null ? `ch:${item.chapter_number}` : `title:${titleNorm}`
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
  const recovered: MaterialAnalysisItem[] = []

  for (const section of sections) {
    const chapterNumber = parseChapterNumberFromLabel(section.chapterLabel)
    const identity = chapterNumber != null
      ? `ch:${chapterNumber}`
      : `title:${section.normalizedHeading}`
    if (covered.has(identity)) continue
    const fallback = buildLocalChapterFallbackItem(sourcePath, sourceName, section)
    recovered.push(fallback)
    covered.add(getChapterIdentity(fallback))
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

function chunkContentGeneric(content: string, chunkSize: number, overlap: number): string[] {
  if (content.length <= chunkSize) return [content]
  const chunks: string[] = []
  let start = 0
  while (start < content.length) {
    const end = Math.min(start + chunkSize, content.length)
    chunks.push(content.slice(start, end))
    start = end - overlap
  }
  return chunks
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

async function analyzeChunk(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
  sourceName: string,
  fileName: string,
  chunkIndex: number,
  totalChunks: number,
): Promise<MaterialAnalysisItem[]> {
  const headerHint = totalChunks > 1
    ? `\n\n【分块提示】源文件过大（已拆分为 ${totalChunks} 个分块），当前是第 ${chunkIndex + 1}/${totalChunks} 块。请正常提取本块中包含的设定条目，后续分块会由程序自动合并去重。\n【关键】若本块包含多章细纲，每章 content 控制在 50~150 字极简摘要，只写核心冲突和关键转折，绝对不要展开写。优先保证章节数量完整，宁可极简也不能遗漏任何一章！`
    : ""
  const prompt = buildAnalysisPrompt(fileName, content) + headerHint
  const messages: ChatMessage[] = [{ role: "user", content: prompt }]

  const responseText = await streamChatWithRetry(llmConfig, novelConfig, messages, AbortSignal.timeout(300000), { temperature: 0.2 }, sourceName)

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
    console.warn(`[material-analyze] ${sourceName} chunk ${chunkIndex + 1}/${totalChunks}: received ${responseText.length} chars but parsed 0 items — possible JSON truncation`)
  }

  return items
}

export async function analyzeSingleMaterial(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  sourcePath: string,
  content: string,
): Promise<MaterialAnalysisItem[]> {
  const sourceName = getFileName(normalizePath(sourcePath)) || normalizePath(sourcePath)
  const fileName = getFileStem(sourceName) || sourceName
  const useChapterMode = isChapterDenseFile(content)
  const chapterSections = useChapterMode ? splitIntoChapterSections(content) : []
  const localPreferredSections = useChapterMode ? chapterSections.filter(isLocallyPreservableChapterSection) : []
  const llmSections = useChapterMode ? chapterSections.filter((section) => !isLocallyPreservableChapterSection(section)) : []
  if (useChapterMode) {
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
  }
  const chunks = useChapterMode
    ? (llmSections.length > 0 ? buildChapterBatches(llmSections) : chunkContent(content))
    : (content.length <= 48000 ? [content] : chunkContentGeneric(content, 48000, 5000))
  const totalChunks = chunks.length

  const allItems: MaterialAnalysisItem[] = localPreferredSections.map((section) => buildStructuredChapterItem(sourcePath, sourceName, section))
  for (let i = 0; i < chunks.length; i++) {
    const rawItems = useChapterMode
      ? await analyzeChapterChunkWithRecovery(llmConfig, novelConfig, sourcePath, chunks[i], sourceName, fileName, i, totalChunks)
      : await analyzeChunk(llmConfig, novelConfig, sourcePath, chunks[i], sourceName, fileName, i, totalChunks)
    allItems.push(...rawItems)
  }

  const consolidated = consolidateItems(allItems)
  const chapterSafeItems = useChapterMode
    ? ensureChapterCoverage(consolidated, chapterSections, sourcePath, sourceName)
    : consolidated
  const finalized = chapterSafeItems.length > consolidated.length
    ? consolidateItems(chapterSafeItems)
    : chapterSafeItems
  if (useChapterMode) {
    const chapterCount = finalized.filter((item) => item.targetType === "chapter_outline").length
    console.warn(`[material-analyze] ${sourceName}: finalized ${chapterCount}/${chapterSections.length} chapter outlines after consolidation`)
    if (chapterCount < chapterSections.length) {
      throw new Error(`章纲提取不完整：本地识别到 ${chapterSections.length} 章，但最终仅保留 ${chapterCount} 章。请检查章节标题格式或模型输出。`)
    }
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
  onProgress?: (current: number, total: number, items: MaterialAnalysisItem[], accumulatedTotal: number) => void,
): Promise<MaterialAnalysisResult> {
  const items: MaterialAnalysisItem[] = []
  const errors: MaterialAnalysisError[] = []
  let index = 0
  const total = sourcePaths.length

  for (const sourcePath of sourcePaths) {
    try {
      const content = await readFileFn(sourcePath)
      const analyzedItems = await analyzeSingleMaterial(llmConfig, novelConfig, sourcePath, content)
      items.push(...analyzedItems)
      index += 1
      onProgress?.(index, total, analyzedItems, items.length)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const sourceName = getFileName(normalizePath(sourcePath)) || normalizePath(sourcePath)
      console.error(`[material-analyze] Failed to analyze ${sourceName}:`, message)
      errors.push({
        sourcePath,
        sourceName,
        message,
      })
      index += 1
    }
  }

  return { items: consolidateItems(items), errors }
}

/**
 * 跨文件智能合并：消除同类型重复条目
 * - project_soul: 合并为一条，内容拼接
 * - story_outline: 保留内容最丰富的一条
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

  // 2. story_outline: 保留内容最丰富的一条
  const storyItems = nonSoulItems.filter((i) => i.targetType === "story_outline")
  const nonStoryItems = nonSoulItems.filter((i) => i.targetType !== "story_outline")
  if (storyItems.length > 0) {
    if (storyItems.length === 1) {
      result.push(storyItems[0])
    } else {
      const sorted = [...storyItems].sort((a, b) => b.content.length - a.content.length)
      const best = sorted[0]
      const otherSources = sorted.slice(1).flatMap((i) => i.sources)
      result.push({
        ...best,
        sources: [...new Set([...best.sources, ...otherSources])].slice(0, 16),
      })
    }
  }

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

  // 4. chapter_outline: 按 chapter_number 或 title 去重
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

  // 6. 其他类型: 按 (targetType + title) 去重
  const miscMap = new Map<string, MaterialAnalysisItem>()
  for (const item of remainingItems) {
    const key = `${item.targetType}:${item.title.trim().toLowerCase()}`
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
