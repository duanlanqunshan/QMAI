import yaml from "js-yaml"
import { parseFrontmatter } from "@/lib/frontmatter"

export type ChapterStatus = "outline" | "draft" | "revised" | "final" | "archived"
export type OutlineType = "chapter-outline" | "volume-outline" | "story-outline"

export interface ChapterMeta {
  chapterNumber: number
  status: ChapterStatus
  outlineType?: OutlineType
}

export function parseChapterMeta(frontmatter: Record<string, unknown>): ChapterMeta | null {
  const chapterNumber = parseChapterNumber(frontmatter.chapter_number)
  if (chapterNumber === null) return null
  const status = normalizeChapterStatus(frontmatter.chapter_status)
  const outlineType = validateOutlineType(frontmatter.outline_type)
  return { chapterNumber, status, outlineType }
}

export function parseChapterNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function normalizeChapterStatus(value: unknown): ChapterStatus {
  const valid = ["outline", "draft", "revised", "final", "archived"]
  if (typeof value === "string" && valid.includes(value)) return value as ChapterStatus
  return "draft"
}

function validateOutlineType(value: unknown): OutlineType | undefined {
  if (value === "chapter-outline" || value === "volume-outline" || value === "story-outline") return value
  return undefined
}

export function isChapterPage(frontmatter: Record<string, unknown>): boolean {
  return frontmatter.type === "chapter" || parseChapterNumber(frontmatter.chapter_number) !== null
}

export function isOutlinePage(frontmatter: Record<string, unknown>): boolean {
  return frontmatter.type === "outline" || typeof frontmatter.outline_type === "string"
}

export function isFinalChapter(frontmatter: Record<string, unknown>): boolean {
  return normalizeChapterStatus(frontmatter.chapter_status) === "final"
}

export function updateChapterStatus(content: string, status: ChapterStatus): string {
  const { frontmatter, body } = parseFrontmatter(content)
  const nextFrontmatter: Record<string, unknown> = {
    ...(frontmatter ?? {}),
    chapter_status: status,
  }

  const yamlPayload = yaml.dump(nextFrontmatter, {
    lineWidth: -1,
    noRefs: true,
    sortKeys: false,
  }).trimEnd()

  return `---\n${yamlPayload}\n---\n\n${body.replace(/^\s*/, "")}`
}

/**
 * 确保章节 markdown 含 `type: chapter` 与 `chapter_number` 字段。
 *
 * 用途：草稿章节可能只有 `# 标题` 而没有 frontmatter，或 frontmatter 缺关键字段，
 * 直接调 updateChapterStatus(... "final") 后下游 ingestChapter 会因
 * isChapterPage=false 失败。此函数在确认是章节路径的前提下会：
 *   - 从 frontmatter.chapter_number 解析；若没有则从 markdown 标题 / 传入的 fallbackChapterNumber 推断
 *   - 写入 `type: chapter`（若缺失）
 *   - 写入 `chapter_number`（若缺失且能推断）
 *
 * 若推断不出章节号则不做改动（返回原 content），由调用方自行处理。
 */
export function ensureChapterFrontmatter(
  content: string,
  options: { fallbackChapterNumber?: number | null; filePath?: string } = {},
): string {
  const { frontmatter, body } = parseFrontmatter(content)
  const existing = (frontmatter ?? {}) as Record<string, unknown>

  // 1. 已有有效 chapter_number 或 type=chapter，直接补 type
  const hasChapterNumber = parseChapterNumber(existing.chapter_number) !== null
  const hasType = existing.type === "chapter"

  let resolvedNumber: number | null = null
  if (hasChapterNumber) {
    resolvedNumber = parseChapterNumber(existing.chapter_number)
  } else {
    // 尝试从 markdown 标题 / 文件名中提取章节编号
    // 兼容：# 第3章、# 第三章、# Chapter 3、# 第N卷 第M章 等
    const cnNumMap: Record<string, number> = { "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10 }
    const cnChapterMatch = body.match(/第\s*([一二三四五六七八九十]+|\d+)\s*(?:章|节|卷)/)
    if (cnChapterMatch) {
      const token = cnChapterMatch[1]
      if (/^\d+$/.test(token)) {
        resolvedNumber = Number.parseInt(token, 10)
      } else if (token.length === 1) {
        resolvedNumber = cnNumMap[token] ?? null
      } else if (token.length === 2 && token.startsWith("十")) {
        resolvedNumber = 10 + (cnNumMap[token[1]] ?? 0)
      } else if (token.length === 2 && token.endsWith("十")) {
        resolvedNumber = (cnNumMap[token[0]] ?? 0) * 10
      } else if (token.length === 3 && token.startsWith("十") && token.endsWith("十")) {
        // 十X十 不存在 pattern，跳过
      }
    }
    if (resolvedNumber == null) {
      const enChapterMatch = body.match(/^[#＃\s]*[Cc]hapter\s*(\d{1,4})/m)
      if (enChapterMatch) resolvedNumber = Number.parseInt(enChapterMatch[1], 10)
    }
    if (resolvedNumber == null && typeof options.fallbackChapterNumber === "number" && options.fallbackChapterNumber > 0) {
      resolvedNumber = options.fallbackChapterNumber
    } else if (resolvedNumber == null && options.filePath) {
      const normalized = options.filePath.replace(/\\/g, "/")
      const fileName = normalized.split("/").pop() ?? ""
      const fileNumMatch = fileName.match(/(\d+)/)
      if (fileNumMatch) {
        const n = Number.parseInt(fileNumMatch[1], 10)
        if (n > 0) resolvedNumber = n
      }
    }
  }

  // 已经齐整，或推断不出号码，就不动
  if (hasType && hasChapterNumber) return content
  if (resolvedNumber === null) {
    // 至少补 type: chapter
    if (hasType) return content
    const nextFm: Record<string, unknown> = { ...existing, type: "chapter" }
    const yamlPayload = yaml.dump(nextFm, { lineWidth: -1, noRefs: true, sortKeys: false }).trimEnd()
    return `---\n${yamlPayload}\n---\n\n${body.replace(/^\s*/, "")}`
  }

  const nextFm: Record<string, unknown> = {
    ...existing,
    type: "chapter",
    chapter_number: resolvedNumber,
  }
  const yamlPayload = yaml.dump(nextFm, { lineWidth: -1, noRefs: true, sortKeys: false }).trimEnd()
  return `---\n${yamlPayload}\n---\n\n${body.replace(/^\s*/, "")}`
}
