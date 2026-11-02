/**
 * 本章实体范围（P2-9）
 *
 * 从“即将生成的本章”提取出现的人物/地点/组织/物品清单，用于按需裁剪
 * 上下文资料（人物小传、相关设定、正史/能力规则），避免把与本章无关的实体
 * 资料塞进 Prompt，既省 token 又防止无关实体把预算挤占、把相关实体挤掉。
 *
 * 实体来源分两级：
 *  1) wiki/entities/*.md 的 frontmatter(title/type/tags/aliases) + 人物小传/地点/势力/
 *     能力体系 outline 文件名与标题 —— 构建“名字 → 类型”索引；
 *  2) 用当前章节细纲 + 任务文本 匹配出现的实体名（含别名）。
 *
 * 说明：这里不做任何 LLM 调用，全部是确定性的文件扫描 + 字符串匹配。
 * 匹配不到实体时返回空 scope，调用方退化为“加载全部”的既有行为。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { parseFrontmatter } from "@/lib/frontmatter"
import type { FileNode } from "@/types/wiki"

export type EntityType = "character" | "location" | "organization" | "item" | "power" | "event"

export interface EntityScope {
  /** 本章出现的人物名（含别名命中时的主名）。 */
  characters: Set<string>
  /** 本章出现的地点名。 */
  locations: Set<string>
  /** 本章出现的组织/势力名。 */
  organizations: Set<string>
  /** 本章出现的物品/关键道具名。 */
  items: Set<string>
  /** 本章出现的能力/金手指/体系名（归入能力体系）。 */
  powers: Set<string>
  /** 是否为空（无任何匹配实体，调用方应退化为加载全部）。 */
  isEmpty(): boolean
  /** 是否为某类实体提供了筛选条件。 */
  has(type: EntityType): boolean
}

export function createEmptyEntityScope(): EntityScope {
  return {
    characters: new Set(),
    locations: new Set(),
    organizations: new Set(),
    items: new Set(),
    powers: new Set(),
    isEmpty: () => true,
    has: () => false,
  }
}

interface EntityIndexEntry {
  name: string
  type: EntityType
  aliases: string[]
  /** 归一化（去空白/标点/小写）后的名字，用于包含匹配。 */
  normalizedName: string
  normalizedAliases: string[]
}

interface EntityIndex {
  entries: EntityIndexEntry[]
}

function normalizeEntityText(value: string): string {
  return value.replace(/[\s，。、『』《》：:；;,.!?！？\-·"'“”（）()]+/g, "").toLowerCase()
}

function toEntityType(tag: string): EntityType | null {
  const t = tag.trim().toLowerCase()
  if (t === "character" || t === "person" || t === "人物") return "character"
  if (t === "location" || t === "place") return "location"
  if (t === "organization" || t === "faction") return "organization"
  if (t === "item" || t === "artifact") return "item"
  if (t === "power" || t === "ability" || t === "skill") return "power"
  if (t === "event") return "event"
  return null
}

function typeFromFrontmatter(fm: Record<string, unknown> | null): EntityType | null {
  if (!fm) return null
  const type = typeof fm.type === "string" ? fm.type : ""
  if (type === "entity") {
    const tags = extractTagList(fm.tags)
    for (const tag of tags) {
      const mapped = toEntityType(tag)
      if (mapped) return mapped
    }
    return null
  }
  return toEntityType(type)
}

function extractTagList(tags: unknown): string[] {
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim()).filter(Boolean)
  if (typeof tags === "string") return tags.split(",").map((t) => t.trim()).filter(Boolean)
  return []
}

function extractAliases(fm: Record<string, unknown> | null): string[] {
  if (!fm) return []
  if (Array.isArray(fm.aliases)) return fm.aliases.map((a) => String(a).trim()).filter(Boolean)
  if (typeof fm.aliases === "string") {
    return fm.aliases.split(",").map((a) => a.trim()).filter(Boolean)
  }
  return []
}

function extractTitle(content: string, fileName: string): string {
  const fm = parseFrontmatter(content).frontmatter
  if (fm && typeof fm.title === "string" && fm.title.trim()) return fm.title.trim()
  const h1 = content.match(/^#\s+(.+?)\s*$/m)
  if (h1) return h1[1].trim()
  return fileName.replace(/\.md$/i, "").trim()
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

/**
 * 从 wiki/entities + wiki/outlines 构建“实体名 → 类型”索引。
 * 只做一次目录扫描；两类目录任一缺失都不报错。
 */
export async function buildEntityIndex(projectPath: string): Promise<EntityIndex> {
  const pp = normalizePath(projectPath)
  const entries: EntityIndexEntry[] = []
  const seen = new Set<string>()

  const addEntry = (name: string, type: EntityType | null, aliases: string[] = []) => {
    const trimmed = name.trim()
    if (!trimmed) return
    const normalizedName = normalizeEntityText(trimmed)
    if (!normalizedName || seen.has(`${type}:${normalizedName}`)) return
    seen.add(`${type}:${normalizedName}`)
    entries.push({
      name: trimmed,
      type: type ?? "character",
      aliases,
      normalizedName,
      normalizedAliases: aliases.map(normalizeEntityText).filter(Boolean),
    })
  }

  // 1) entities 目录（frontmatter 权威）
  try {
    const tree = await listDirectory(`${pp}/wiki/entities`)
    for (const file of flattenMarkdownFiles(tree)) {
      try {
        const content = await readFile(file.path)
        const { frontmatter } = parseFrontmatter(content)
        const type = typeFromFrontmatter(frontmatter as Record<string, unknown> | null)
        const title = extractTitle(content, file.name)
        const aliases = extractAliases(frontmatter as Record<string, unknown> | null)
        addEntry(title, type, aliases)
      } catch {
        // 单个实体文件损坏不影响整体
      }
    }
  } catch {
    // 项目可能还没有 entity 页
  }

  // 2) outlines 目录兜底（历史项目没有 entity 页，但有小传/地点/势力/能力体系文件）
  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    for (const file of flattenMarkdownFiles(tree)) {
      try {
        const content = await readFile(file.path)
        const { frontmatter } = parseFrontmatter(content)
        const category = typeof frontmatter?.outline_category === "string" ? frontmatter.outline_category : ""
        const typeFromCategory: EntityType | null =
          category === "characters" ? "character" :
          category === "locations" ? "location" :
          category === "organizations" ? "organization" :
          category === "power-system" ? "power" :
          null
        const folderName = file.path.replace(/\\/g, "/").split("/wiki/outlines/")[1]?.split("/")[0] ?? ""
        const inferredType: EntityType | null = typeFromCategory ??
          (/人物|角色|小传/.test(folderName) ? "character" :
           /地点|场景|地图/.test(folderName) ? "location" :
           /势力|组织|阵营/.test(folderName) ? "organization" :
           /能力|金手指|力量|体系/.test(folderName) ? "power" : null)
        if (!inferredType) continue
        const title = extractTitle(content, file.name)
        addEntry(title, inferredType)
      } catch {
        // continue
      }
    }
  } catch {
    // outline 目录可能不存在
  }

  return { entries }
}

interface ExtractChapterEntitiesInput {
  index: EntityIndex
  /** 本章细纲文本（chapterOutlineDataSource 的输出）。 */
  chapterOutline: string
  /** 生成任务文本。 */
  task: string
  /** 最近章节摘要（用于兜底：上一章出场人物延续）。 */
  recentSummaries?: string[]
}

function collectMatches(haystack: string, index: EntityIndex, scope: EntityScope): void {
  const normalizedHaystack = normalizeEntityText(haystack)
  if (!normalizedHaystack) return
  for (const entry of index.entries) {
    const hit = normalizedHaystack.includes(entry.normalizedName) ||
      entry.normalizedAliases.some((alias) => alias && normalizedHaystack.includes(alias))
    if (!hit) continue
    const set =
      entry.type === "character" ? scope.characters :
      entry.type === "location" ? scope.locations :
      entry.type === "organization" ? scope.organizations :
      entry.type === "item" ? scope.items :
      scope.powers
    set.add(entry.name)
  }
}

/**
 * 提取本章实体范围。以本章细纲 + 任务为主匹配源；若两者都空，
 * 退回用最近章节摘要兜底（至少把上一章末段还在场的人物带进来）。
 */
export function extractChapterEntities(input: ExtractChapterEntitiesInput): EntityScope {
  const scope: EntityScope = {
    characters: new Set(),
    locations: new Set(),
    organizations: new Set(),
    items: new Set(),
    powers: new Set(),
    isEmpty: () =>
      scope.characters.size === 0 &&
      scope.locations.size === 0 &&
      scope.organizations.size === 0 &&
      scope.items.size === 0 &&
      scope.powers.size === 0,
    has: (type: EntityType) => {
      if (type === "character") return scope.characters.size > 0
      if (type === "location") return scope.locations.size > 0
      if (type === "organization") return scope.organizations.size > 0
      if (type === "item") return scope.items.size > 0
      if (type === "power") return scope.powers.size > 0
      return false
    },
  }

  const primary = [input.chapterOutline, input.task].filter(Boolean).join("\n")
  if (primary.trim()) {
    collectMatches(primary, input.index, scope)
  }
  if (scope.isEmpty() && input.recentSummaries?.length) {
    collectMatches(input.recentSummaries.join("\n"), input.index, scope)
  }
  return scope
}