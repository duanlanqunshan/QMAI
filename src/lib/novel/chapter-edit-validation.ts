export type ChapterEditValidationResult =
  | { ok: true; addedLines: number; removedLines: number }
  | { ok: false; message: string }

export function validateChapterEdit(input: {
  chapterNumber: number
  originalContent: string
  modifiedContent: string
}): ChapterEditValidationResult {
  const original = normalizeForComparison(input.originalContent)
  const modified = normalizeForComparison(input.modifiedContent)

  if (original === modified) {
    return {
      ok: false,
      message: `第${input.chapterNumber}章没有产生任何修改，已停止写回。`,
    }
  }

  const originalLines = original.split("\n")
  const modifiedLines = modified.split("\n")
  const commonLineCount = longestCommonSubsequenceLength(originalLines, modifiedLines)

  return {
    ok: true,
    addedLines: modifiedLines.length - commonLineCount,
    removedLines: originalLines.length - commonLineCount,
  }
}

export function validateChapterWriteBaseline(input: {
  chapterNumber: number
  expectedContent: string
  currentContent: string
}): { ok: true } | { ok: false; message: string } {
  if (normalizeForComparison(input.expectedContent) !== normalizeForComparison(input.currentContent)) {
    return {
      ok: false,
      message: `第${input.chapterNumber}章在确认期间已被修改，已停止写回，请重新发起编辑。`,
    }
  }
  return { ok: true }
}

function normalizeForComparison(content: string): string {
  return content.replace(/\r\n?/g, "\n").trim()
}

function longestCommonSubsequenceLength(left: string[], right: string[]): number {
  const row = Array.from({ length: right.length + 1 }, () => 0)
  for (const leftLine of left) {
    let diagonal = 0
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const previous = row[rightIndex]
      row[rightIndex] = leftLine === right[rightIndex - 1]
        ? diagonal + 1
        : Math.max(row[rightIndex], row[rightIndex - 1])
      diagonal = previous
    }
  }
  return row[right.length]
}
