/**
 * 轻量文本对比（2026-11-10）：为「确认写回章节修改」弹框提供差异高亮。
 * 零第三方依赖：先剪公共前后缀，再对中间部分做行级 LCS 对齐；
 * 变更行对（删一行 + 增一行）内部再做字符级 LCS 细分，供内联高亮渲染。
 *
 * 输出的行模型面向「修改后」视角的合并渲染：
 *  - same   → 原样渲染
 *  - added  → 高亮（新增）
 *  - removed→ 删除线（仅可视化；确认写回用的是 modifiedContent，不含这些行）
 *  - changed→ 字符级片段交错渲染（del 片段删除线 + add 片段高亮）
 */

export type DiffSegmentKind = "same" | "add" | "del"

export interface DiffSegment {
  kind: DiffSegmentKind
  text: string
}

export interface DiffRow {
  kind: "same" | "added" | "removed" | "changed"
  modifiedText?: string
  originalText?: string
  /** 仅 changed 行：字符级交错片段 */
  segments?: DiffSegment[]
}

const CHAR_DIFF_CAP = 1500
/** 行级 LCS 的规模上限（行数乘积），超过则退化为「整块删除 + 整块新增」 */
const LINE_LCS_CELL_CAP = 4_000_000

type LcsOp =
  | { op: "same"; a: number; b: number }
  | { op: "del"; a: number }
  | { op: "add"; b: number }

function lcsOps(a: string[], b: string[]): LcsOp[] {
  const n = a.length
  const m = b.length
  const dp: Uint32Array[] = new Array(n + 1)
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1)
  for (let i = n - 1; i >= 0; i--) {
    const rowI = dp[i]!
    const rowNext = dp[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      rowI[j] = a[i] === b[j] ? rowNext[j + 1]! + 1 : Math.max(rowNext[j]!, rowI[j + 1]!)
    }
  }
  const ops: LcsOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: "same", a: i, b: j })
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ op: "del", a: i })
      i++
    } else {
      ops.push({ op: "add", b: j })
      j++
    }
  }
  while (i < n) {
    ops.push({ op: "del", a: i })
    i++
  }
  while (j < m) {
    ops.push({ op: "add", b: j })
    j++
  }
  return ops
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").split("\n")
}

/** 字符级细分：返回交错的 del/add/same 片段；几乎全变时退化为整行 del+add 两段，避免碎片化高亮 */
function charSegments(removed: string, added: string): DiffSegment[] {
  if (removed.length > CHAR_DIFF_CAP || added.length > CHAR_DIFF_CAP) {
    return [
      { kind: "del", text: removed },
      { kind: "add", text: added },
    ]
  }
  const ops = lcsOps(removed.split(""), added.split(""))
  const segments: DiffSegment[] = []
  const push = (kind: DiffSegmentKind, text: string) => {
    if (!text) return
    const last = segments[segments.length - 1]
    if (last && last.kind === kind) {
      last.text += text
    } else {
      segments.push({ kind, text })
    }
  }
  for (const op of ops) {
    if (op.op === "same") {
      push("same", removed[op.a]!)
    } else if (op.op === "del") {
      push("del", removed[op.a]!)
    } else {
      push("add", added[op.b]!)
    }
  }
  const sameChars = segments
    .filter((seg) => seg.kind === "same")
    .reduce((sum, seg) => sum + seg.text.length, 0)
  const total = Math.max(removed.length, added.length)
  if (total > 0 && sameChars / total < 0.2) {
    return [
      { kind: "del", text: removed },
      { kind: "add", text: added },
    ]
  }
  return segments
}

/**
 * 行级对比：把 original/modified 对齐成面向「修改后」合并渲染的行序列。
 * 变更行对（删 + 增）合并为 changed 行并附字符级片段。
 */
export function diffLinesToRows(original: string, modified: string): DiffRow[] {
  const a = splitLines(original)
  const b = splitLines(modified)

  // 剪掉公共前后缀（章节常只改动中段，能把 LCS 规模缩到极小）
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const rows: DiffRow[] = []
  for (let k = 0; k < start; k++) {
    rows.push({ kind: "same", modifiedText: a[k], originalText: a[k] })
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const ops =
    midA.length * midB.length <= LINE_LCS_CELL_CAP
      ? lcsOps(midA, midB)
      : [
          ...midA.map((_, i) => ({ op: "del" as const, a: i })),
          ...midB.map((_, j) => ({ op: "add" as const, b: j })),
        ]

  let k = 0
  while (k < ops.length) {
    const op = ops[k]!
    if (op.op === "same") {
      rows.push({ kind: "same", modifiedText: midB[op.b]!, originalText: midA[op.a]! })
      k++
      continue
    }
    // 收集连续的删除/新增块，按下标配对成 changed/removed/added 行
    const delLines: string[] = []
    const addLines: string[] = []
    while (k < ops.length && ops[k]!.op !== "same") {
      const current = ops[k]!
      if (current.op === "del") delLines.push(midA[current.a]!)
      else addLines.push(midB[current.b]!)
      k++
    }
    const pairCount = Math.max(delLines.length, addLines.length)
    for (let p = 0; p < pairCount; p++) {
      const delText = delLines[p]
      const addText = addLines[p]
      if (delText !== undefined && addText !== undefined) {
        rows.push({
          kind: "changed",
          originalText: delText,
          modifiedText: addText,
          segments: charSegments(delText, addText),
        })
      } else if (delText !== undefined) {
        rows.push({ kind: "removed", originalText: delText })
      } else if (addText !== undefined) {
        rows.push({ kind: "added", modifiedText: addText })
      }
    }
  }

  for (let k = endA; k < a.length; k++) {
    rows.push({ kind: "same", modifiedText: a[k], originalText: a[k] })
  }
  return rows
}
