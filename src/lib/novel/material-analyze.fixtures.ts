/**
 * material-analyze 复现测试共用的内容生成器（纯函数，无依赖）。
 *
 * buildHugeSettingsDoc 模拟《敛骨人》完整世界观设定的形态：
 * 约 44K JS 字符（≈125KB UTF-8 文件，与用户现场一致 → 设定模式单分块），
 * 5 卷 × 7 幕共 35 处行首「第X幕」标记（去重后 7 种 → 不判章节模式）+ 27 个设定节标题。
 */

const FILLER =
  "该节阐述了敛骨人世界中魂骨品阶、行会权限与地理格局的运作细则，条目之间彼此引用，构成完整的设定网络。"

export function buildHugeSettingsDoc(targetChars = 44000): string {
  const parts: string[] = ["# 《敛骨人》完整世界观设定", ""]
  const actNumerals = ["一", "二", "三", "四", "五", "六", "七"]
  for (const v of ["一", "二", "三", "四", "五"]) {
    parts.push(`## 第${v}卷：分卷剧情总纲`, "")
    for (const a of actNumerals) {
      parts.push(`第${a}幕：剧情推进与冲突升级，围绕敛骨师的抉择展开`, "- 关键冲突与伏笔铺设", "")
    }
  }
  for (let i = 1; i <= 27; i++) {
    parts.push(`## 设定节${i}：魂骨品阶与行会细则`, "", FILLER, "")
  }
  if (parts.join("\n").length < targetChars) {
    const pad = Math.ceil((targetChars - parts.join("\n").length) / FILLER.length)
    parts.push(FILLER.repeat(pad))
  }
  return parts.join("\n")
}

/**
 * 构造模型返回的 JSON 数组字符串。每条 content 精确为 contentChars 个字符，
 * title/character_name 唯一（避免 consolidateItems 按名去重影响计数断言）。
 */
export function buildItemsJson(count: number, contentChars: number, sourceName = "敛骨人世界观设定.md"): string {
  const items: Array<Record<string, unknown>> = []
  for (let i = 0; i < count; i++) {
    const prefix = `角色档案${i + 1}：`
    const fill = "该角色的核心设定、行为逻辑与人物关系。"
    items.push({
      targetType: "character_profile",
      title: `角色${i + 1}`,
      character_name: `角色${i + 1}`,
      content: (prefix + fill.repeat(Math.ceil(contentChars / fill.length) + 1)).slice(0, contentChars),
      sources: [sourceName],
    })
  }
  return JSON.stringify(items)
}

export interface StructuredFixtureSection {
  /** 结构计划里的单元 id：u1 是 H1 总标题（正文为空），节从 u2 开始 */
  id: string
  /** 节标题（与原文行首 ## 一致） */
  title: string
  /** 该节正文（不含标题行；trim 后即结构管线产出的条目 content） */
  body: string
}

/**
 * 构造带 Markdown 标题结构的设定文档（结构计划管线的验收形态，贴近
 * 《敛骨人》完整世界观设定：1 个 H1 总标题 + 大量 H2 设定节，无章节正文标记）。
 * 每节正文精确 bodyChars 字符，开头带【节N唯一标记】便于逐字保真断言。
 */
export function buildStructuredSettingsDoc(sectionCount = 30, bodyChars = 1500): { doc: string; sections: StructuredFixtureSection[] } {
  const parts: string[] = ["# 《敛骨人》完整世界观设定", ""]
  const sections: StructuredFixtureSection[] = []
  const filler = "该节阐述了敛骨人世界中魂骨品阶、行会权限与地理格局的运作细则，条目之间彼此引用，构成完整的设定网络。"
  for (let i = 1; i <= sectionCount; i++) {
    const title = `设定节${i}：魂骨品阶与行会细则`
    const marker = `【节${i}唯一标记】`
    const body = (marker + filler.repeat(Math.ceil(bodyChars / filler.length) + 1)).slice(0, bodyChars)
    parts.push(`## ${title}`, "", body, "")
    sections.push({ id: `u${i + 1}`, title, body })
  }
  return { doc: parts.join("\n"), sections }
}

/** 构造结构计划响应 JSON：为每个 section 分配轮转的 targetType（title 沿用节标题）。 */
export function buildPlanJson(sections: StructuredFixtureSection[], skipIds: string[] = []): string {
  const cycle = ["power_system", "organization", "location", "story_outline", "character_profile"]
  const plan = sections
    .filter((section) => !skipIds.includes(section.id))
    .map((section, i) => ({ id: section.id, targetType: cycle[i % cycle.length], title: section.title }))
  return JSON.stringify(plan)
}
