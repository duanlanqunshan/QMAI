import type { ChatMessage } from "@/lib/llm-providers"
import { buildHumanWritingDirective } from "@/lib/writing/human-writing"
import { parseFrontmatter } from "@/lib/frontmatter"
import {
  rebuildChapterBody,
  replaceChapterBodySelection,
  splitChapterHeading,
} from "@/lib/chapter-selection"
import {
  findChapterSelectionByEvidence,
  type DashboardIssueAnchor,
  type DashboardIssueRewriteBackup,
} from "@/lib/dashboard-issue-actions"

export interface ReviewRewriteEdit {
  id: string
  originalText: string
  replacementText: string
  note?: string
}

export interface ReviewRewriteIssue {
  message: string
  suggestion?: string
  evidence?: string
  secondaryEvidence?: string
  chapterContent: string
  directAnchors?: DashboardIssueAnchor[]
  customWritingSkill?: string
}

export interface AppliedReviewRewriteEdit {
  edit: ReviewRewriteEdit
  backup: DashboardIssueRewriteBackup
}

export type ReviewRewriteApplyResult =
  | { ok: true; markdown: string; applied: AppliedReviewRewriteEdit[] }
  | { ok: false; markdown: string; applied: AppliedReviewRewriteEdit[]; failed: ReviewRewriteEdit[] }

export function buildReviewRewritePlanMessages(issue: ReviewRewriteIssue): ChatMessage[] {
  const directFragments = (issue.directAnchors ?? [])
    .map((anchor, index) => `片段${index + 1}：${anchor.selection.text}`)
    .join("\n\n")

  return [
    {
      role: "system",
      content: [
        "你是长篇小说审稿编辑。",
        buildHumanWritingDirective(issue.customWritingSkill),
        "本任务仅对 replacement_text 的新正文应用文风；original_text 必须原样复制，JSON结构及说明字段不做文风改写。",
        "请根据审稿问题，找出当前章节中需要修改的一个或多个原文片段，并为每个片段给出替换后的正文。",
        "如果已给出可定位片段，请优先只修改这些片段；如果问题需要多处联动修改，可以补充其他必须修改的原文片段。",
        "不要整章重写，不要改变无关剧情事实、人物关系、时间线和关键设定。",
        "",
        "【硬性要求】",
        "1. 必须只输出一个 JSON 数组，绝对不允许输出 markdown 代码块（不要 ```json）、不允许输出任何解释文字、不允许输出标题、不允许输出前言后记。",
        "2. JSON 必须以 `[` 开头，并以 `]` 结尾，二者之间只能是合法 JSON。",
        "3. 字符串内如需出现双引号请用 `\\\"` 转义；可以用 \\n 表示换行。",
        "4. 严禁输出 `修改方案：`、`以下是修改建议：` 等小标题——这些都是上一阶段的产物。",
        `5. 数组元素格式：{"original_text":"当前章节中必须原样存在的原文片段","replacement_text":"替换后的正文片段","note":"简短说明"}`,
        "",
        "现在直接输出 JSON 数组（不要写任何引言）：",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `审稿问题：${issue.message}`,
        `修改建议：${issue.suggestion || "请直接修正这个问题，并保持原段落信息不丢失。"}`,
        issue.evidence ? `审稿证据：${issue.evidence}` : "",
        issue.secondaryEvidence ? `补充证据：${issue.secondaryEvidence}` : "",
        directFragments ? `已定位到的候选原文片段：\n${directFragments}` : "",
        `当前章节全文：\n${issue.chapterContent}`,
      ].filter(Boolean).join("\n\n"),
    },
  ]
}

export function parseReviewRewritePlan(raw: string): ReviewRewriteEdit[] {
  // 第一层：去除常见包装（markdown 代码块、说明文字、前后多余空白）
  let stripped = raw.trim()
  // 去除可能的说明前缀（如“以下是修改建议：”等非 JSON 文本）
  stripped = stripped.replace(/^(?:以下是修改建议[：:]|根据审稿问题[，,]*|修改方案[：:]|修改内容[：:]|只返回 JSON 数组[，,]*[^\[{]*?)?([\s\S]*)$/i, "$1").trim()
  // 去除首尾反引号代码块
  stripped = stripped.replace(/^```(?:json|markdown|md)?\s*\n?/i, "").replace(/\n?```$/i, "").trim()
  if (!stripped) return []

  // 第二层：尝试在原始文本中找到第一个数组开始和最后的数组结束
  let jsonText = extractBalancedJsonArray(stripped) ?? extractJsonArray(stripped)

  // 第三层：如果直接解析失败，尝试修复常见畸形
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText) as unknown
      if (Array.isArray(parsed)) return buildEditsFromArray(parsed)
    } catch {
      // 继续修复
    }
    // 修复尝试
    const repaired = repairJsonStringArray(jsonText)
    try {
      const parsed = JSON.parse(repaired) as unknown
      if (Array.isArray(parsed)) return buildEditsFromArray(parsed)
    } catch {
      // 继续兜底
    }
    // 截断兜底（如果数组未闭合）
    const truncatedFix = recoverTruncatedJsonArray(jsonText)
    if (truncatedFix) {
      try {
        const parsed = JSON.parse(truncatedFix) as unknown
        if (Array.isArray(parsed)) return buildEditsFromArray(parsed)
      } catch {
        // 最终失败
      }
    }
    // 未转义引号修复
    const quoteFixed = recoverUnescapedQuotesJsonArray(jsonText)
    if (quoteFixed && quoteFixed !== jsonText) {
      try {
        const parsed = JSON.parse(quoteFixed) as unknown
        if (Array.isArray(parsed)) return buildEditsFromArray(parsed)
      } catch {
        // 最终失败
      }
    }
  }

  // 第四层：如果仍没有可解析数组，尝试在整个文本中提取可能的对象片段并合并
  const fallbackEdits = extractFallbackEditsFromText(stripped)
  if (fallbackEdits.length > 0) return fallbackEdits

  return []
}

export function findReviewRewriteAnchors(markdown: string, evidences: Array<string | null | undefined>): DashboardIssueAnchor[] {
  const anchors: DashboardIssueAnchor[] = []
  const seen = new Set<string>()

  for (const evidence of evidences) {
    for (const candidate of splitEvidenceCandidates(evidence || "")) {
      const anchor = findChapterSelectionByEvidence(markdown, [candidate])
      if (!anchor) continue
      const key = `${anchor.selection.start}:${anchor.selection.end}`
      if (seen.has(key)) continue
      seen.add(key)
      anchors.push(anchor)
    }
  }

  return anchors
}

export function applyReviewRewriteEditsToMarkdown(markdown: string, edits: ReviewRewriteEdit[]): ReviewRewriteApplyResult {
  let currentMarkdown = markdown
  const applied: AppliedReviewRewriteEdit[] = []
  const failed: ReviewRewriteEdit[] = []

  for (const edit of edits) {
    const anchor = findUniqueExactReviewRewriteAnchor(currentMarkdown, edit.originalText)
    if (!anchor) {
      failed.push(edit)
      continue
    }

    const nextMarkdown = replaceReviewRewriteAnchor(currentMarkdown, anchor, edit.replacementText)
    if (!nextMarkdown) {
      failed.push(edit)
      continue
    }

    currentMarkdown = nextMarkdown
    applied.push({
      edit,
      backup: {
        itemId: edit.id,
        targetPath: "",
        evidence: anchor.evidence,
        originalText: anchor.selection.text,
        replacementText: edit.replacementText,
        updatedAt: new Date().toISOString(),
      },
    })
  }

  if (failed.length > 0) {
    return { ok: false, markdown: currentMarkdown, applied, failed }
  }
  return { ok: true, markdown: currentMarkdown, applied }
}

function extractJsonArray(text: string): string | null {
  const start = text.indexOf("[")
  const end = text.lastIndexOf("]")
  if (start < 0 || end <= start) return null
  return text.slice(start, end + 1)
}

function splitEvidenceCandidates(evidence: string): string[] {
  const cleaned = evidence
    .replace(/[「」]/g, "\n")
    .replace(/[“”]/g, "\n")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4)

  return Array.from(new Set([evidence.trim(), ...cleaned].filter(Boolean)))
}

function findUniqueExactReviewRewriteAnchor(markdown: string, originalText: string): DashboardIssueAnchor | null {
  const needle = originalText.trim()
  if (!needle) return null
  const { body: markdownBody } = parseFrontmatter(markdown)
  const { body } = splitChapterHeading(markdownBody)
  // 优先用原 needle 做精确唯一匹配；若出现多次，则尝试在前后扩展字符直到 unique
  // 仅在 needle 较长（≥ 16 字符）时启用扩展策略，避免对短重复短语（如同一句话连续出现两次的测试场景）
  // 做出"猜测式替换"，保留原有保守的"non-unique 即拒绝"语义。
  const minLenForExpansion = 16
  let anchored: { start: number; end: number } | null = null
  if (needle.length >= minLenForExpansion) {
    anchored = findUniqueByExpansion(body, needle, 32)
  } else {
    // 短 needle：走传统的 indexOf+second 检查
    const first = body.indexOf(needle)
    if (first >= 0) {
      const second = body.indexOf(needle, first + needle.length)
      if (second < 0) {
        anchored = { start: first, end: first + needle.length }
      }
    }
  }
  if (anchored) {
    return {
      evidence: body.slice(anchored.start, anchored.end),
      selection: {
        start: anchored.start,
        end: anchored.end,
        text: body.slice(anchored.start, anchored.end),
        bodySnapshot: body,
      },
    }
  }
  return findUniqueWhitespaceInsensitiveReviewRewriteAnchor(body, needle)
}

// 在 body 中定位 needle：若多次出现，则向前后各扩 offset 个字符生成"扩展 needle"，
// 直到该扩展 needle 在 body 中唯一或达 maxExpand 上限。
// 返回 { start, end } 在 body 中的精确范围（指向第一次匹配的扩展 needle）。
function findUniqueByExpansion(body: string, needle: string, maxExpand: number): { start: number; end: number } | null {
  if (!needle) return null
  const first = body.indexOf(needle)
  if (first < 0) return null
  const second = body.indexOf(needle, first + needle.length)
  if (second < 0) {
    return { start: first, end: first + needle.length }
  }
  // needle 在 body 中至少出现 2 次，开始尝试扩展
  for (let expand = 1; expand <= maxExpand; expand += 1) {
    const startCandidate = Math.max(0, first - expand)
    const endCandidate = Math.min(body.length, first + needle.length + expand)
    const extended = body.slice(startCandidate, endCandidate)
    const i = body.indexOf(extended)
    if (i === startCandidate) {
      // 找到首次出现位置等于原始 first-expand，再确认是否唯一
      const j = body.indexOf(extended, i + extended.length)
      if (j < 0) {
        return { start: startCandidate, end: endCandidate }
      }
    }
  }
  // 扩到上限仍不唯一 → 放弃（沿用与原逻辑一致的保守策略：多次出现意味着无法安全替换）
  return null
}

function findUniqueWhitespaceInsensitiveReviewRewriteAnchor(body: string, needle: string): DashboardIssueAnchor | null {
  const normalizedBody = compactTextWithSourceMap(body)
  const normalizedNeedle = compactText(needle)
  if (!normalizedNeedle) return null

  const first = normalizedBody.text.indexOf(normalizedNeedle)
  if (first < 0) return null
  const second = normalizedBody.text.indexOf(normalizedNeedle, first + normalizedNeedle.length)
  if (second >= 0) return null

  const start = normalizedBody.sourceIndexes[first]
  const lastSourceIndex = normalizedBody.sourceIndexes[first + normalizedNeedle.length - 1]
  if (start === undefined || lastSourceIndex === undefined) return null
  const end = lastSourceIndex + 1

  return {
    evidence: body.slice(start, end),
    selection: {
      start,
      end,
      text: body.slice(start, end),
      bodySnapshot: body,
    },
  }
}

function compactTextWithSourceMap(text: string): { text: string; sourceIndexes: number[] } {
  let compact = ""
  const sourceIndexes: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    if (/\s/.test(text[index])) continue
    compact += text[index]
    sourceIndexes.push(index)
  }
  return { text: compact, sourceIndexes }
}

function compactText(text: string): string {
  return text.replace(/\s+/g, "")
}

function replaceReviewRewriteAnchor(
  markdown: string,
  anchor: DashboardIssueAnchor,
  replacement: string,
): string | null {
  const { rawBlock, body: markdownBody } = parseFrontmatter(markdown)
  const { heading, body } = splitChapterHeading(markdownBody)
  const replaced = replaceChapterBodySelection(body, anchor.selection, replacement)
  if (!replaced.ok) return null
  return rawBlock + rebuildChapterBody(heading, replaced.body)
}

/** 使用栈匹配找到第一个完整平衡的 JSON 数组 */
function extractBalancedJsonArray(text: string): string | null {
  const start = text.indexOf("[")
  if (start === -1) return null
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === "\\") {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === "[") {
      depth += 1
    } else if (ch === "]") {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

function buildEditsFromArray(parsed: unknown[]): ReviewRewriteEdit[] {
  const edits: ReviewRewriteEdit[] = []
  parsed.forEach((item, index) => {
    if (!item || typeof item !== "object") return
    const row = item as Record<string, unknown>
    const originalText = String(row.original_text ?? row.originalText ?? row.search ?? "").trim()
    const replacementText = String(row.replacement_text ?? row.replacementText ?? row.replace ?? "").trim()
    const note = String(row.note ?? row.reason ?? "").trim()
    if (!originalText || !replacementText) return
    edits.push({
      id: String(row.id ?? `edit-${index + 1}`),
      originalText,
      replacementText,
      note: note || undefined,
    })
  })
  return edits
}

function recoverTruncatedJsonArray(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("[")) return null
  let inString = false
  let escape = false
  const stack: ("[" | "{")[] = []
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "[") stack.push("[")
    else if (ch === "{") stack.push("{")
    else if (ch === "]") stack.pop()
    else if (ch === "}") {
      if (stack.length > 0 && stack[stack.length - 1] === "{") stack.pop()
    }
  }
  if (stack.length === 0) return null
  let repaired = trimmed
  // 末尾是否在字符串中间：闭合
  if (inString) repaired += '"'
  // 去除末尾悬挂逗号
  repaired = repaired.replace(/,\s*$/, "")
  // 补齐栈
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    repaired += stack[i] === "[" ? "]" : "}"
  }
  repaired = repaired.replace(/,\s*([}\]])/g, "$1")
  return repaired
}

function recoverUnescapedQuotesJsonArray(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("[")) return null
  let out = ""
  let inString = false
  let escape = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (!inString) {
      out += ch
      if (ch === '"') inString = true
      continue
    }
    if (escape) {
      out += ch
      escape = false
      continue
    }
    if (ch === "\\") {
      out += ch
      escape = true
      continue
    }
    if (ch === '"') {
      let j = i + 1
      while (j < trimmed.length && /\s/.test(trimmed[j])) j += 1
      const next = trimmed[j]
      if (next === ":" || next === "," || next === "}" || next === "]" || next === undefined) {
        out += ch
        inString = false
      } else {
        out += '\\"'
      }
      continue
    }
    out += ch
  }
  return out
}

function repairJsonStringArray(raw: string): string {
  // 简化版 repair：去注释、单引号转双引号、未加引号键名修复、�挂逗号修复
  let s = raw
  s = s.replace(/\/\/[^\n\r]*/g, "")
  s = s.replace(/\/\*[\s\S]*?\*\//g, "")
  // 保护双引号字符串
  const placeholders: string[] = []
  s = s.replace(/"(?:\\.|[^"\\])*"/g, (m) => {
    placeholders.push(m)
    return `\u0000${placeholders.length - 1}\u0000`
  })
  // 单引号字符串 → 双引号
  s = s.replace(/'(?:\\.|[^'\\])*'/g, (m) => {
    const inner = m.slice(1, -1).replace(/"/g, '\\"')
    return `"${inner}"`
  })
  // 未加引号键名
  s = s.replace(/([{,]\s*)([a-zA-Z_$][a-zA-Z0-9_$]*)(\s*:)/g, '$1"$2"$3')
  s = s.replace(/:\s*:/g, ":")
  s = s.replace(/,\s*([}\]])/g, "$1")
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)])
  return s
}

function extractFallbackEditsFromText(text: string): ReviewRewriteEdit[] {
  const edits: ReviewRewriteEdit[] = []
  // 尝试提取所有形如 {"original_text":"...", ...} 的对象，并逐个解析
  const objPattern = /\{[^{}]*"original_text"[^{}]*"replacement_text"[^{}]*\}/gi
  const matches = text.match(objPattern) || []
  for (const m of matches) {
    const repaired = repairJsonStringArray(m)
    try {
      const parsed = JSON.parse(repaired)
      if (parsed && typeof parsed === "object") {
        const originalText = String(parsed.original_text ?? parsed.originalText ?? parsed.search ?? "").trim()
        const replacementText = String(parsed.replacement_text ?? parsed.replacementText ?? parsed.replace ?? "").trim()
        const note = String(parsed.note ?? parsed.reason ?? "").trim()
        if (originalText && replacementText) {
          edits.push({
            id: String(parsed.id ?? `edit-${edits.length + 1}`),
            originalText,
            replacementText,
            note: note || undefined,
          })
        }
      }
    } catch {
      // 忽略无效片段
    }
  }
  return edits
}
