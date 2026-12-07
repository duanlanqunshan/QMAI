import type { MaterialAnalysisItem, MaterialAnalysisTargetType } from "./material-analyze"

/**
 * 设定导入「结构计划」管线（借鉴 OpenCode 的计划-执行分离思想）：
 *
 * 旧路径：把原文分块塞给模型，要求模型直接返回含全部正文的巨型 JSON——
 * 输出截断即整块报废，且通道对超大输入容易空响应（NIM/中转站实测）。
 *
 * 新路径：程序在本地按标题把原文切成结构单元（全覆盖、重组与原文逐字节一致），
 * 模型只返回一个小型分类计划（单元 id → targetType/title 白名单，不含正文），
 * 程序按 id 从原文逐字提取内容组装条目。计划损坏/缺失的单元由启发式分类兜底，
 * 条目带 classify_source 标记（ai=模型分类 / heuristic=关键词兜底）供界面复核；
 * 任何情况下原文内容都不会丢失；通道错误（鉴权、空响应重试用尽）原样上抛。
 *
 * 2026-11-07 分批修订：计划请求从「单次全量（36000 字符上限 + 400 字预览）」改为
 * 「按内容体积分批（每批 ≤ 28000 字符，批内单元带完整正文，零预览零盲猜）」——
 * 通道实测 ~30k 字符提示词安全、48k 确定性空流。逐批独立请求/重试/解析（批内 id 校验），
 * 某批失败仅该批启发式兜底（故障隔离）；每批共享完全相同的指令头 + 全文档顶层速览，
 * 抑制批间判法漂移。
 */

export const VALID_TARGET_TYPES = new Set<MaterialAnalysisTargetType>([
  "chapter_outline",
  "character_profile",
  "character_soul",
  "organization",
  "power_system",
  "foreshadowing",
  "location",
  "story_outline",
  "volume_outline",
  "act_outline",
  "writing_method",
  "project_soul",
  "unknown",
])

// ---------------------------------------------------------------------------
// 受控动态分类（custom:XXX）：
// - 模型可输出 "custom:自定义名" 作为 targetType，用于白名单确实装不下的内容；
// - 程序侧规范化名字（trim、限长、去路径非法字符），并限制每批计划最多 N 个
//   不同自定义类目，超限/无效名一律回落启发式兜底（unknown），内容永不丢失；
// - "custom" 本身不进 VALID_TARGET_TYPES：白名单 = 固定类目，custom 走独立受控通道，
//   启发式兜底（heuristicTargetType）永不产生 custom。
// ---------------------------------------------------------------------------

/** 单个自定义类目名的最大长度（它会成为 wiki/outlines/ 下的分组目录名） */
export const MAX_CUSTOM_CATEGORY_NAME_LENGTH = 20
/** 单批计划（单次 parseStructurePlan）允许出现的不同自定义类目上限 */
export const MAX_CUSTOM_CATEGORIES_PER_PLAN = 3

/** 规范化自定义类目名：剥离重复 custom: 前缀与包裹符，折叠空白，剔除文件系统非法字符，限长。 */
export function normalizeCustomCategoryName(raw: string): string {
  let name = String(raw ?? "").trim()
  // 循环剥离重复的 custom: / custom： 前缀（如 "custom:custom:民俗考据"）
  for (;;) {
    const match = /^custom\s*[:：]\s*/i.exec(name)
    if (!match) break
    name = name.slice(match[0].length)
  }
  // 去掉首尾的引号/括号装饰
  name = name.replace(/^["'“”「『【（(\s]+/, "").replace(/["'“”」』】）)\s]+$/, "").trim()
  // 剔除路径分隔符与文件系统非法字符，折叠内部空白
  name = name.replace(/[/\\:*?<>|]/g, "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
  if (!name) return ""
  return name.slice(0, MAX_CUSTOM_CATEGORY_NAME_LENGTH).trim()
}

export interface ParsedCustomTarget {
  /** "custom" = 合法自定义类目（customCategory 非空）；白名单类型名 = custom:organization 之类被纠正；"unknown" = 无效名（调用方走兜底） */
  targetType: MaterialAnalysisTargetType
  customCategory: string | null
}

/**
 * 解析 custom: 前缀的动态类目：
 * - "custom:XXX" → { targetType: "custom", customCategory: 规范化名 }；
 * - "custom:organization" 等白名单名 → 直接纠正为该白名单类目（customCategory=null）；
 * - "custom:" / "custom:unknown" / 名字全是非法字符 → { targetType: "unknown" }（调用方走兜底）；
 * - 非 custom: 前缀 → null（调用方走原白名单校验路径）。
 */
export function parseCustomTargetType(rawType: string): ParsedCustomTarget | null {
  if (!/^custom\s*[:：]/i.test(rawType.trim())) return null
  const name = normalizeCustomCategoryName(rawType)
  if (!name || /^unknown$/i.test(name)) {
    return { targetType: "unknown", customCategory: null }
  }
  const lowered = name.toLowerCase()
  for (const type of VALID_TARGET_TYPES) {
    if (type.toLowerCase() === lowered) {
      return { targetType: type, customCategory: null }
    }
  }
  return { targetType: "custom", customCategory: name }
}

/**
 * 启发式兜底分类（词表分层）：
 * - head = 文件名 + 祖先标题路径 + 单元标题 → 用宽词表（含「人物/地点」等单宽词，标题与路径短，误伤小）；
 * - combined = head + 正文前 2000 字 → 只用完整强信号词（正文里「人物」「场景」等单词太常见，
 *   2026-11-08《敛骨人》验收中大量「B. 原创故事机制」「E. 终局真相」因正文提及人物/地点被误分）。
 * - project_soul 只看 head：正文出现「写作风格」等词不构成风格指令证据。
 * - 判定顺序固定：幕 → 卷 → 总纲/主线支线 → 写作方法 → 章节 → 人物 → 组织 → 金手指 → 伏笔 → 地点；
 *   「主线一-生存与能力线」会先命中 story_outline，不会被后置的金手指词表截走。
 * - writing_method 判定先于 chapter_outline：写作方法单元（篇幅规划/检查清单）正文常引用
 *   「第X章」结构要求，若让章节词表先跑会被拖成 chapter_outline（2026-11-08 阶段2）。
 * - 兜底路径永不产生 custom：受控动态分类只来自模型计划的 custom: 前缀（parseStructurePlan）。
 */
export function heuristicTargetType(title: string, content: string, fileName: string, headingPath = ""): MaterialAnalysisTargetType {
  const head = `${fileName}\n${headingPath}\n${title}`
  const combined = `${head}\n${content.slice(0, 2000)}`.toLowerCase()

  // 1. project_soul（只收风格指令；只看标题/路径/文件名，世界观总纲/总述属「写了什么」，归 story_outline）
  if (/项目灵魂|写作风格|创作理念|soul doc|project soul|作者取向|创作准则|绝对禁忌/i.test(head)) {
    return "project_soul"
  }
  // 2. character_soul
  if (/角色灵魂|人物灵魂|性格内核|说话风格|行为模式|思维模式|决策偏好|价值排序|情绪触发|表达风格|aura/i.test(combined)) {
    return "character_soul"
  }
  // 3. act_outline（幕级大纲，2026-11-09 阶段3）：判定先于分卷——「第一卷·第七幕」这类复合标题
  //    含幕号，必须归幕而不是被分卷词表吞走。
  //    - 标题含「第X幕」或显式词（幕级大纲/幕纲）→ act；
  //    - 标题无章号信号而祖先路径含「第X幕」→ act（幕的子节跟随幕分组）；
  //    - 标题自身带「第X章/节/回」的章节单元即使路径含幕也不抢（避免章被拖成幕）。
  const actPattern = /第\s*[一二三四五六七八九十百千\d]+\s*幕/i
  const titleHasChapterSignal = /第\s*[一二三四五六七八九十百千\d]+\s*[章节回]/i.test(title)
  if (/幕级大纲|幕纲|act outline/i.test(head) || actPattern.test(title) || (actPattern.test(headingPath) && !titleHasChapterSignal)) {
    return "act_outline"
  }
  // 4. volume_outline（head：分卷是标题级信号，正文提及不算；幕词已由 act_outline 先行截走）
  //    「第X卷」只在标题出现时才判卷（祖先路径含卷号不触发，避免卷的子节被拖成分卷）。
  if (/分卷大纲|分卷|卷纲|volume outline|卷定位/i.test(head) || /第\s*[一二三四五六七八九十百千\d]+\s*卷/i.test(title)) {
    return "volume_outline"
  }
  // 4. story_outline（head：「主线一」「支线A」这类剧情线标题归总大纲）
  if (/总大纲|全局大纲|世界大纲|故事大纲|剧情总纲|世界观总纲|世界观总述|story outline|overall outline|剧情线|故事线|主线\s*[一二三四五六七八九十\d]|支线\s*[a-z\d]/i.test(head)) {
    return "story_outline"
  }
  // 4.5 writing_method（创作方法：讲「怎么写」的方法论——篇幅/叙事/检查，不涉及具体设定与剧情；
  //     head 宽词表 + combined 窄词表，先于 chapter_outline 生效）
  if (/写作方法|创作方法|写作技巧|创作技巧|叙事技巧|叙事视角|叙事节奏|叙事结构|篇幅规划|篇幅控制|字数控制|字数分配|每章字数|一致性检查|防崩规则|检查清单|自查清单|写作检查|行文节奏|writing method|checklist/i.test(head)) {
    return "writing_method"
  }
  if (/写作方法|创作方法|写作技巧|创作技巧|篇幅控制|字数控制|每章字数|检查清单|自查清单|写作检查/i.test(combined)) {
    return "writing_method"
  }
  // 5. chapter_outline
  if (/章节细纲|章纲|分章大纲|章节纲|细纲|chapter outline/i.test(combined) || /第\s*\d+\s*[章节回]/i.test(combined)) {
    return "chapter_outline"
  }
  // 6. character_profile（head 宽词表；combined 只留完整强信号词，删「人物|角色|character|people」单宽词）
  if (/人物小传|人物设定|角色设定|角色卡|人物档案|主要人物|主要角色|character brief|character profile/i.test(head)) {
    return "character_profile"
  }
  if (/人物小传|人物设定|角色设定|角色卡|人物档案|主要人物|主要角色|character brief|character profile/i.test(combined)) {
    return "character_profile"
  }
  // 7. organization
  if (/组织势力|势力设定|阵营|组织设定|主要势力|势力划分|faction|organization|组织|势力|派系/i.test(head)) {
    return "organization"
  }
  if (/组织势力|势力设定|阵营|组织设定|主要势力|势力划分|faction|organization|派系/i.test(combined)) {
    return "organization"
  }
  // 8. power_system
  if (/金手指|能力体系|力量体系|规则体系|能力设定|力量等级|power system|ability system|能力|升级路径/i.test(head)) {
    return "power_system"
  }
  if (/金手指|能力体系|力量体系|规则体系|能力设定|力量等级|power system|ability system|升级路径/i.test(combined)) {
    return "power_system"
  }
  // 9. foreshadowing
  if (/伏笔计划|伏笔|回收计划|foreshadow|暗线|回收点/i.test(combined)) {
    return "foreshadowing"
  }
  // 10. location（head 宽词表 + 祖先路径信号「城市/地理/区域/方位」；combined 只留完整强信号词）
  if (/地点设定|场景设定|地图设定|城市|建筑|location|place setting|地点|地图|场景/i.test(head)) {
    return "location"
  }
  if (/城市|地理|区域|方位/.test(headingPath)) {
    return "location"
  }
  if (/地点设定|场景设定|地图设定|location|place setting/i.test(combined)) {
    return "location"
  }

  return "unknown"
}

/** 「目录」单元识别：标题为目录且正文几乎全是条目行（短行、非完整句子），供导入时跳过无内容目录。 */
export function isTableOfContentsUnit(title: string, body: string): boolean {
  if (!/^目\s*录$/i.test(title.trim())) return false
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 3) return false
  const entryLike = lines.filter((line) => {
    if (line.length > 80) return false
    // 条目行：编号/标题记号开头、行尾页码，或不含完整句末标点（散文句子通常以句号等收尾）
    return /^([一二三四五六七八九十百\d]+\s*[、.．)]|第\s*\S+\s*[章节回卷幕部篇]|[-•#>|])/.test(line) || /\d+\s*$/.test(line) || !/[。！？；!?;]$/.test(line)
  }).length
  return entryLike * 5 >= lines.length * 4
}

/**
 * 批级计划质量检查：模型输出不可解析（parseOk=false），或兜底数超过单元数一半
 * （模型大量缺漏 id）时返回 true，提示调用方对该批补试一次。
 */
export function shouldRetryPlanBatch(plan: StructurePlanResult, unitCount: number): boolean {
  if (unitCount <= 0) return false
  if (!plan.parseOk) return true
  return plan.fallbackCount * 2 > unitCount
}

export interface StructureUnit {
  /** 稳定 ID：u1、u2……按文档顺序编号 */
  id: string
  /** 1 起的序号（与 id 数字一致） */
  index: number
  /** 标题层级（# 的数量）；0 = 无标题的开头前言块 */
  level: number
  /** 标题文本（去 #、去行尾 #）；前言块取首个非空行 */
  title: string
  /** 单元覆盖原文的半开区间 [start, end)。全部单元按序平铺 [0, content.length)，无缝无重叠 */
  start: number
  end: number
  /** 正文起点：标题行末尾（含换行）之后；前言块为 0 */
  bodyStart: number
  /** 祖先标题路径（不含自身，按层级以「 · 」连接）；顶层标题与前言单元为 "" */
  headingPath: string
}

const MD_HEADING_RE = /^(#{1,6})[ \t]*(.+?)[ \t]*#*\r?$/
const FENCE_RE = /^\s*(`{3}|~{3})/

/** 单元正文（去掉标题行后的原文片段，未 trim）。 */
export function getUnitBody(content: string, unit: StructureUnit): string {
  return content.slice(unit.bodyStart, unit.end)
}

/** 覆盖不变式：单元按序无缝平铺整个原文。 */
export function unitsTileDocument(units: StructureUnit[], content: string): boolean {
  let expected = 0
  for (const unit of units) {
    if (unit.start !== expected || unit.end <= unit.start) return false
    expected = unit.end
  }
  return expected === content.length
}

/** 重组校验：按单元区间从原文切片拼接，必须与原文逐字一致。 */
export function renderUnits(content: string, units: StructureUnit[]): string {
  return units.map((unit) => content.slice(unit.start, unit.end)).join("")
}

function derivePreambleTitle(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const cleaned = trimmed.replace(/^[#>*\-•\s]+/, "").trim()
    return (cleaned || trimmed).slice(0, 80)
  }
  return "开头部分"
}

/**
 * 按行首 Markdown 标题把原文切成结构单元。
 * - 行首 1~6 个 # 视为标题（容忍行尾 # 与 CRLF）；围栏代码块（``` / ~~~）内不切分。
 * - 首个标题前的内容成为 level 0 前言单元。
 * - 单元区间连续平铺原文：renderUnits(content, units) === content 恒成立。
 */
export function parseStructureUnits(content: string): StructureUnit[] {
  const units: StructureUnit[] = []
  if (!content) return units

  interface OpenUnit {
    level: number
    title: string
    start: number
    bodyStart: number
  }

  let open: OpenUnit | null = null
  let fenceMarker: string | null = null
  /** 已打开且未关闭的祖先标题（level 严格递增）；用于给单元计算层级路径 */
  const headingStack: Array<{ level: number; title: string }> = []

  const closeAt = (end: number) => {
    if (!open) return
    const title = open.level === 0 && !open.title
      ? derivePreambleTitle(content.slice(open.start, end))
      : open.title
    units.push({
      id: `u${units.length + 1}`,
      index: units.length + 1,
      level: open.level,
      title,
      start: open.start,
      end,
      bodyStart: open.bodyStart,
      // 栈顶是当前打开单元自身（打开时刚入栈），祖先 = 其余部分
      headingPath: headingStack.slice(0, -1).map((h) => h.title).join(" · "),
    })
    open = null
  }

  let lineStart = 0
  while (lineStart < content.length) {
    const nl = content.indexOf("\n", lineStart)
    const nextStart = nl === -1 ? content.length : nl + 1
    const line = content.slice(lineStart, nl === -1 ? content.length : nl)

    const fence = FENCE_RE.exec(line)
    if (fence) {
      const marker = fence[1]
      if (!fenceMarker) {
        fenceMarker = marker
      } else if (marker[0] === fenceMarker[0]) {
        fenceMarker = null
      }
      lineStart = nextStart
      continue
    }

    if (!fenceMarker) {
      const heading = MD_HEADING_RE.exec(line)
      if (heading) {
        closeAt(lineStart)
        const level = heading[1].length
        // 维护祖先栈：弹出同级及更浅的旧标题，当前标题入栈（供后续子单元计算路径）
        while (headingStack.length > 0) {
          const top = headingStack[headingStack.length - 1]
          if (!top || top.level < level) break
          headingStack.pop()
        }
        headingStack.push({ level, title: heading[2].trim() })
        open = { level, title: heading[2].trim(), start: lineStart, bodyStart: nextStart }
        lineStart = nextStart
        continue
      }
    }

    if (!open && units.length === 0) {
      open = { level: 0, title: "", start: 0, bodyStart: 0 }
    }
    lineStart = nextStart
  }
  closeAt(content.length)

  return units
}

// ---------------------------------------------------------------------------
// 计划提示词（分批版）：模型只输出「单元 id → 分类」的小计划，不输出正文。
// 大文档按内容体积分批：每批带批内单元的完整正文（零预览零盲猜），逐批独立请求；
// 批间以完全相同的指令头 + 全文档顶层结构速览保持判法一致，抑制跨批命名漂移。
// ---------------------------------------------------------------------------

/** 单批计划提示词的字符预算：通道实测 ~30k 字符提示词安全、48k 确定性空流（2026-11-06/07 实测），取 28000 留余量。 */
export const PLAN_BATCH_CHAR_BUDGET = 28000
/** 渲染误差与「第 X/Y 批」数字宽度的安全余量 */
const PLAN_BATCH_MARGIN = 320
/** 顶层速览最多列出的顶层板块数（超出省略，防超大目录文档撑爆批预算） */
const TOP_LEVEL_OVERVIEW_MAX_LINES = 40
/** 巨型单元截断说明（截断仅影响该单元的分类参考；条目正文仍由程序按原文完整提取） */
const UNIT_BODY_TRUNCATION_NOTE = "……（本单元正文超长已截断，仅供分类参考；条目正文由程序按原文完整提取）"

const PLAN_PROMPT_HEADER = [
  "【任务】",
  "下面是小说设定/大纲文档解析出的结构单元清单（按标题切分，编号 u1、u2……全文档稳定不变）。",
  "文档较大时会把单元按文档顺序分成多批发送，本批只包含其中一部分单元。",
  "你只做分类规划，禁止输出任何正文内容：为每个单元选一个 targetType，并给出该条目的 title。",
  "程序会按编号从原文逐字提取正文，你的输出不会改动原文。",
  "",
  "【targetType 白名单（只能从中选择）】",
  "chapter_outline（章节细纲）/ character_profile（人物小传）/ character_soul（角色灵魂）/ organization（组织势力）/ power_system（能力体系）/ foreshadowing（伏笔计划）/ location（地点设定）/ story_outline（总大纲）/ volume_outline（分卷大纲）/ act_outline（幕级大纲）/ writing_method（创作方法）/ project_soul（项目灵魂）/ unknown（无法归类）",
  "",
  "【归类判断要点】",
  "- 每个单元结合三方面综合判断：路径（所在章节上下文）+ 标题 + 完整正文，不要只看标题字面。",
  "- 讲人物性格内核/说话风格/行为决策模式 → character_soul；讲人物生平/外貌/背景/人物关系 → character_profile。",
  "- 讲组织架构/势力阵营/权限规矩 → organization；讲力量等级/能力体系/升级规则 → power_system；讲地点场景/地理环境 → location。",
  "- 讲某一章的剧情安排 → chapter_outline；讲某一幕（连续若干章的剧情单元，标题常含「第X幕」）→ act_outline（幕级大纲）；讲整卷剧情走向/卷定位 → volume_outline（分卷大纲）；讲全局主线/故事梗概 → story_outline；讲伏笔与回收安排 → foreshadowing。",
  "- 幕级内容必须拆条：每个「第X幕」单元单独成条，禁止把多个幕合并成一条，也禁止只取部分幕；幕与卷条目的 title 建议带上所属卷号（如「第一卷·第七幕：城陬失序」「第一卷·卷定位」），便于跨卷同名条目区分。",
  "- 讲「怎么写」的方法论（篇幅控制/每章字数/叙事视角与节奏/语言基调/一致性检查清单/防崩自查等，不含具体剧情与设定）→ writing_method；即使其正文引用了「第X章」的写法要求，也归 writing_method 而非 chapter_outline。",
  "- 允许归纳与变通：按正文实际内容归类，不必拘泥标题字眼（如「XX的灵魂」实际讲性格与说话方式就归 character_soul；「杂项设定」里讲势力的段落归 organization）。",
  "- 自定义类目（受控使用）：仅当某单元确实不属于上述任何白名单类目、且对后续写作有独立参考价值时，才可用 \"custom:简短名称\" 作为 targetType（如 \"custom:民俗考据\"）。名称用 2~10 个字的中文短语；每批最多使用 3 个不同的自定义类目，超出的会被程序拒绝；能用白名单类目时禁止使用 custom:。",
  "- 跨批一致性：不同批次的单元由程序统一合并归类，你只需对本批出现的 id 出判断，禁止编造本批清单之外的 id；同类内容的 title 尽量采用常见统一叫法（如「势力设定」「人物小传」「力量体系」），便于跨批合并。",
  "- 只有内容确实无法判断时才用 unknown，尽量少用。",
  "",
  "【title 规则】",
  "- 一般沿用单元标题；允许归纳命名：原标题过于笼统（如「设定」「背景」「补充」）时，改成能概括该节内容的具体名称。",
  "- 严禁把正文片段当 title，严禁输出 JSON 之外的任何内容。",
  "",
  "【输出格式】",
  "只输出一个 JSON 数组，每个单元一个对象，禁止解释、禁止 markdown 围栏：",
  '[{"id":"u1","targetType":"story_outline","title":"..."},{"id":"u2","targetType":"organization","title":"..."}]',
  '（chapter_outline 可选填 "chapter_number" 数字；角色类可选填 "character_name"。）',
].join("\n")

/** 全文档顶层结构速览：按「祖先路径首段（无路径用自身标题）」聚合单元数，让模型跨批了解全貌。 */
function buildTopLevelOverview(units: StructureUnit[]): string {
  const counts = new Map<string, number>()
  for (const unit of units) {
    const top = (unit.headingPath ? unit.headingPath.split(" · ")[0] ?? "" : unit.title).trim() || "（无标题开头）"
    counts.set(top, (counts.get(top) ?? 0) + 1)
  }
  const lines = [...counts.entries()].map(([title, count]) => `- ${title.slice(0, 40)}（${count} 个单元）`)
  const capped = lines.length > TOP_LEVEL_OVERVIEW_MAX_LINES
    ? [...lines.slice(0, TOP_LEVEL_OVERVIEW_MAX_LINES), `- ……（其余 ${lines.length - TOP_LEVEL_OVERVIEW_MAX_LINES} 个顶层板块省略）`]
    : lines
  return ["【全文档顶层结构速览】（所有批次共享，判断时可参考全貌）", ...capped].join("\n")
}

/**
 * 单元完整正文块：id + 层级 + 路径 + 标题 + 完整正文（保留内部换行，去 \r 与首尾空白）。
 * bodyCharBudget 为正数时正文超预算才截断并注明；0/负数表示不展示正文（极端场景兜底）。
 */
function buildUnitFullBlock(content: string, unit: StructureUnit, bodyCharBudget: number): string {
  const rawBody = getUnitBody(content, unit).replace(/\r/g, "").trim()
  const pathPrefix = unit.headingPath ? `路径：${unit.headingPath} > ` : "路径：（顶层）"
  const header = `${unit.id} [L${unit.level}] ${pathPrefix}${unit.title}（正文约${rawBody.length}字）｜正文：`
  if (!rawBody) return `${header}（无正文）`
  if (bodyCharBudget <= 0) return `${header}（正文过长未展示，仅按标题与路径分类）`
  if (rawBody.length > bodyCharBudget) {
    return `${header}\n${rawBody.slice(0, bodyCharBudget)}${UNIT_BODY_TRUNCATION_NOTE}`
  }
  return `${header}\n${rawBody}`
}

export interface StructurePlanBatch {
  /** 批序号（1 起） */
  index: number
  /** 总批数 */
  total: number
  /** 本批单元（原文档顺序，批间不重叠，并集覆盖全部单元） */
  units: StructureUnit[]
  /** 本批计划提示词（≤ PLAN_BATCH_CHAR_BUDGET；巨型单元正文截断并注明） */
  prompt: string
}

/**
 * 按内容体积把单元装填成若干计划批：
 * - 先量出每批固定开销（指令头 + 顶层速览 + 批标题行），从批预算中扣除，剩余空间按
 *   文档顺序装填单元完整正文，装满即封批；
 * - 单个单元完整正文就超剩余预算 → 独占一批，正文仍超才截断并注明（不影响条目正文提取）；
 * - 批间单元不重叠且并集覆盖全部单元；逐批顺序执行由调用方保证。
 */
export function planStructureBatches(fileName: string, units: StructureUnit[], content: string): StructurePlanBatch[] {
  if (units.length === 0) return []
  const overview = buildTopLevelOverview(units)
  // 批标题行的保守宽度：实际「第 X/Y 批」数字宽度 ≤ 采样值，差额由 PLAN_BATCH_MARGIN 吸收
  const titleSample = `【本批结构单元清单】原始文件名：${fileName}（全文档共 ${units.length} 个单元，本批 N 个，第 99/99 批，必须全覆盖）`
  const fixedChars = PLAN_PROMPT_HEADER.length + 1 + overview.length + 1 + titleSample.length + 1
  const available = Math.max(2048, PLAN_BATCH_CHAR_BUDGET - fixedChars - PLAN_BATCH_MARGIN)

  interface PendingGroup {
    units: StructureUnit[]
    /** 本组单元正文的字符预算；Infinity = 不截断 */
    bodyCap: number
  }

  const groups: PendingGroup[] = []
  let current: StructureUnit[] = []
  let currentChars = 0

  const flush = () => {
    if (current.length > 0) {
      groups.push({ units: current, bodyCap: Number.POSITIVE_INFINITY })
      current = []
      currentChars = 0
    }
  }

  for (const unit of units) {
    const blockChars = buildUnitFullBlock(content, unit, Number.POSITIVE_INFINITY).length + 2
    if (blockChars > available) {
      // 巨型单元：独占一批，正文按剩余预算截断（标题与层级路径仍完整保留）
      flush()
      const headerOnly = buildUnitFullBlock(content, unit, 0).split("\n")[0] ?? ""
      const bodyCap = Math.max(0, available - headerOnly.length - UNIT_BODY_TRUNCATION_NOTE.length - 2)
      groups.push({ units: [unit], bodyCap })
      continue
    }
    if (currentChars + blockChars > available) flush()
    current.push(unit)
    currentChars += blockChars
  }
  flush()

  const total = groups.length
  return groups.map((group, groupIndex) => {
    const title = `【本批结构单元清单】原始文件名：${fileName}（全文档共 ${units.length} 个单元，本批 ${group.units.length} 个，第 ${groupIndex + 1}/${total} 批，必须全覆盖）`
    const blocks = group.units.map((unit) => buildUnitFullBlock(content, unit, group.bodyCap)).join("\n\n")
    return {
      index: groupIndex + 1,
      total,
      units: group.units,
      prompt: [PLAN_PROMPT_HEADER, "", overview, "", title, blocks].join("\n"),
    }
  })
}

// ---------------------------------------------------------------------------
// 计划解析 + 启发式兜底
// ---------------------------------------------------------------------------

export interface StructureAssignment {
  targetType: MaterialAnalysisTargetType
  /** 仅 targetType === "custom" 时非空：规范化后的自定义类目名（将作为 wiki/outlines/ 分组目录名） */
  customCategory: string | null
  title: string | null
  chapterNumber: number | null
  characterName: string | null
  /** 分类来源：model=模型计划；heuristic=关键词启发式兜底 */
  source: "model" | "heuristic"
}

export interface StructurePlanResult {
  /** 全覆盖：模型计划 + 启发式兜底，每个单元 id 都有赋值 */
  assignments: Map<string, StructureAssignment>
  /** 来自模型计划的有效赋值数 */
  plannedCount: number
  /** 启发式兜底数 */
  fallbackCount: number
  /** 模型响应是否解析出 JSON 数组（false = 计划完全不可用，全量兜底） */
  parseOk: boolean
}

/** 从模型响应里尽力提取 JSON 对象数组：直接 parse → [..] 切片 → {items:[]} → 括号扫描抢救。 */
function extractPlanArray(responseText: string): Record<string, unknown>[] | null {
  const trimmed = responseText.trim()
  if (!trimmed) return null

  const useArray = (value: unknown): Record<string, unknown>[] | null => {
    if (Array.isArray(value)) {
      return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    }
    if (value && typeof value === "object" && Array.isArray((value as Record<string, unknown>).items)) {
      return ((value as Record<string, unknown>).items as unknown[]).filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
      )
    }
    return null
  }

  try {
    const direct = useArray(JSON.parse(trimmed))
    if (direct) return direct
  } catch {
    // 继续尝试切片
  }

  const first = trimmed.indexOf("[")
  const last = trimmed.lastIndexOf("]")
  if (first !== -1 && last > first) {
    try {
      const sliced = useArray(JSON.parse(trimmed.slice(first, last + 1)))
      if (sliced) return sliced
    } catch {
      // 继续括号扫描
    }
  }

  // 括号扫描：逐个提取完整的顶层 {...} 对象（截断数组也能抢救出前面的完整对象）
  const objects: Record<string, unknown>[] = []
  let depth = 0
  let inString = false
  let escaped = false
  let start = -1
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0 && start !== -1) {
        try {
          const parsed = JSON.parse(trimmed.slice(start, i + 1))
          if (parsed && typeof parsed === "object") objects.push(parsed as Record<string, unknown>)
        } catch {
          // 忽略单个解析失败的对象
        }
        start = -1
      }
    }
  }
  return objects.length > 0 ? objects : null
}

/**
 * 解析模型计划并为全部单元赋值：
 * - 计划条目的 id/targetType 校验通过才采纳（非法 id、非法分类、重复 id 一律忽略）；
 * - "custom:XXX" 受控采纳：名字规范化；custom:白名单名 纠正为白名单类目；无效名忽略；
 *   每批最多采纳 MAX_CUSTOM_CATEGORIES_PER_PLAN 个不同自定义类目，超出的回落兜底；
 * - 未覆盖单元用 heuristicTargetType 兜底分类（title 留空 → 用单元自身标题），
 *   保证任何单元都不会因计划缺漏而丢失内容。
 */
export function parseStructurePlan(responseText: string, units: StructureUnit[], content: string, fileName: string): StructurePlanResult {
  const assignments = new Map<string, StructureAssignment>()
  const unitById = new Map(units.map((unit) => [unit.id, unit]))
  /** 本批已采纳的不同自定义类目（规范化名小写为 key） */
  const customSeen = new Set<string>()

  const candidates = extractPlanArray(responseText)
  let plannedCount = 0
  if (candidates) {
    for (const raw of candidates) {
      const id = typeof raw.id === "string" ? raw.id.trim() : ""
      if (!id || !unitById.has(id) || assignments.has(id)) continue
      const rawType = String(raw.targetType ?? "").trim()

      let targetType: MaterialAnalysisTargetType
      let customCategory: string | null = null
      const customParsed = parseCustomTargetType(rawType)
      if (customParsed) {
        // custom: 前缀但名字无效（空/unknown/全非法字符）→ 视为未给出有效分类，走启发式兜底
        if (customParsed.targetType === "unknown") continue
        targetType = customParsed.targetType
        customCategory = customParsed.customCategory
        if (targetType === "custom" && customCategory) {
          const key = customCategory.toLowerCase()
          if (!customSeen.has(key)) {
            // 每批不同自定义类目超限 → 拒绝该赋值，单元回落启发式兜底（受控防滥用）
            if (customSeen.size >= MAX_CUSTOM_CATEGORIES_PER_PLAN) continue
            customSeen.add(key)
          }
        }
      } else {
        targetType = rawType as MaterialAnalysisTargetType
        if (!VALID_TARGET_TYPES.has(targetType)) continue
      }

      assignments.set(id, {
        targetType,
        customCategory,
        title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 200) : null,
        chapterNumber: typeof raw.chapter_number === "number" && Number.isInteger(raw.chapter_number) && raw.chapter_number > 0
          ? raw.chapter_number
          : null,
        characterName: typeof raw.character_name === "string" && raw.character_name.trim() ? raw.character_name.trim().slice(0, 80) : null,
        source: "model",
      })
      plannedCount++
    }
  }

  let fallbackCount = 0
  for (const unit of units) {
    if (assignments.has(unit.id)) continue
    assignments.set(unit.id, {
      targetType: heuristicTargetType(unit.title, getUnitBody(content, unit), fileName, unit.headingPath),
      customCategory: null,
      title: null,
      chapterNumber: null,
      characterName: null,
      source: "heuristic",
    })
    fallbackCount++
  }

  return { assignments, plannedCount, fallbackCount, parseOk: candidates !== null }
}

/**
 * 跨批合并：批间单元不重叠，逐批 parseStructurePlan 的结果直接并入同一张 assignments 表。
 * 每批的启发式兜底只覆盖该批自身单元，合并后仍然全覆盖；parseOk 语义为
 * 「至少有一批解析出模型计划」（仅用于日志与统计）。
 */
export function mergeStructurePlans(batchPlans: StructurePlanResult[]): StructurePlanResult {
  const assignments = new Map<string, StructureAssignment>()
  let plannedCount = 0
  let fallbackCount = 0
  for (const part of batchPlans) {
    for (const [id, assignment] of part.assignments) assignments.set(id, assignment)
    plannedCount += part.plannedCount
    fallbackCount += part.fallbackCount
  }
  return { assignments, plannedCount, fallbackCount, parseOk: plannedCount > 0 }
}

// ---------------------------------------------------------------------------
// 条目组装：按单元区间从原文逐字提取，不经过模型改写
// ---------------------------------------------------------------------------

/** 安全阀：单条 content 上限（逐字提取的长度受原文约束，此上限仅防极端文件）。 */
const MAX_UNIT_CONTENT_CHARS = 32000

const ARABIC_CHAPTER_TITLE_RE = /第\s*(\d+)\s*[章节回]/

function chapterNumberFromTitle(title: string): number | null {
  const match = title.match(ARABIC_CHAPTER_TITLE_RE)
  if (!match) return null
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value > 0 ? value : null
}

function classificationFieldsFor(targetType: MaterialAnalysisTargetType, customCategory?: string | null): Pick<MaterialAnalysisItem, "outline_type" | "outline_category" | "outline_folder"> {
  return {
    outline_folder:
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
      targetType === "act_outline" ? "幕级大纲" :
      targetType === "writing_method" ? "创作方法" :
      "未分类导入",
    outline_type:
      targetType === "chapter_outline" ? "chapter-outline" :
      targetType === "story_outline" ? "story-outline" :
      targetType === "volume_outline" ? "volume-outline" :
      targetType === "act_outline" ? "act-outline" :
      null,
    outline_category:
      targetType === "character_profile" ? "characters" :
      targetType === "organization" ? "organizations" :
      targetType === "power_system" ? "power-system" :
      targetType === "foreshadowing" ? "foreshadowing" :
      targetType === "location" ? "locations" :
      targetType === "chapter_outline" ? "chapter" :
      targetType === "story_outline" ? "story" :
      targetType === "volume_outline" ? "volume" :
      targetType === "act_outline" ? "act" :
      null,
  }
}

function resolveCharacterName(targetType: MaterialAnalysisTargetType, title: string, assignment: StructureAssignment | undefined): string | null {
  if (assignment?.characterName) return assignment.characterName
  if (targetType !== "character_soul") return null
  const match = title.match(/^([^\s#_]+?)(?:的?角色灵魂|的?人物灵魂|的?灵魂|角色卡|小传)?$/)
  return match ? match[1] : title
}

/**
 * 幕/卷条目标题补卷号（2026-11-09 阶段3）：
 * 《敛骨人》类文档中「卷定位」「第一幕：…」条目在多卷下同名，且章号区间按卷重新计数——
 * 标题缺卷号时从祖先路径提取「第X卷」前缀补齐（如「第一卷·卷定位」「第一卷·第一幕：渗漏之夜」），
 * 防止导入去重跨卷互吞，并让写作侧能按卷定位幕。标题已含卷号时原样返回。
 */
function disambiguateTitleWithVolume(targetType: MaterialAnalysisTargetType, title: string, headingPath: string): string {
  if (targetType !== "act_outline" && targetType !== "volume_outline") return title
  if (/第\s*[一二三四五六七八九十百千\d]+\s*卷/.test(title)) return title
  const match = /第\s*[一二三四五六七八九十百千\d]+\s*卷/.exec(headingPath)
  if (!match) return title
  return `${match[0]}·${title}`
}

export function buildItemsFromUnits(
  sourcePath: string,
  sourceName: string,
  content: string,
  units: StructureUnit[],
  plan: StructurePlanResult,
): MaterialAnalysisItem[] {
  const items: MaterialAnalysisItem[] = []

  for (const unit of units) {
    const body = getUnitBody(content, unit).trim()
    if (!body) continue
    // 「目录」单元只列条目没有内容，导入只会产生噪声条目，直接跳过
    if (isTableOfContentsUnit(unit.title, body)) continue

    const assignment = plan.assignments.get(unit.id)
    const plannedType = assignment?.targetType
    // 受控动态分类：custom 需携带非空自定义名才成立，否则按未识别处理（回落 unknown）
    const customCategory = plannedType === "custom" ? (assignment?.customCategory ?? "").trim() || null : null
    const targetType: MaterialAnalysisTargetType = plannedType === "custom" && customCategory
      ? "custom"
      : plannedType && plannedType !== "custom" && VALID_TARGET_TYPES.has(plannedType)
        ? plannedType
        : "unknown"
    const rawTitle = (assignment?.title ?? unit.title ?? "").trim().slice(0, 200) || `未命名节 ${unit.index}`
    const title = disambiguateTitleWithVolume(targetType, rawTitle, unit.headingPath)
    const classifySource: "ai" | "heuristic" = assignment?.source === "model" ? "ai" : "heuristic"

    items.push({
      sourcePath,
      sourceName,
      targetType,
      type: targetType === "project_soul" ? "project_soul" : targetType === "unknown" ? "unknown" : "outline",
      title,
      ...classificationFieldsFor(targetType, customCategory),
      custom_category: targetType === "custom" ? customCategory : null,
      chapter_number: targetType === "chapter_outline"
        ? (assignment?.chapterNumber ?? chapterNumberFromTitle(title))
        : null,
      character_name: resolveCharacterName(targetType, title, assignment),
      content: body.slice(0, MAX_UNIT_CONTENT_CHARS),
      sources: [sourceName],
      classify_source: classifySource,
      aura_style_description: null,
      aura_behavior_rules: null,
      aura_boundaries: null,
      aura_notes: null,
      aura_expression_dna: null,
      aura_mental_model: null,
      aura_decision_heuristics: null,
      aura_value_anti_patterns: null,
    })
  }

  return items
}
