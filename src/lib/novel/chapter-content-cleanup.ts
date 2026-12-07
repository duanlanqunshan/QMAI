function stripThinkingBlocks(content: string): string {
  return content
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/<think(?:ing)?>[\s\S]*$/gi, "")
    // 兜底：清理被前面步骤截断后残留的孤立收尾标签（如截取出 "<think>…" 内部片段时）
    .replace(/<\/think(?:ing)?>/gi, "")
}

/** 剥掉模型误把“标题命名规则”写进正文的首行元说明。 */
export function stripTitleRuleNoteFromContent(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  let index = 0
  while (index < lines.length && !lines[index].trim()) index += 1
  const first = lines[index]?.trim() ?? ""
  if (
    /^第\s*\d+\s*章\s*[（(][^)）]*[)）]\s*$/.test(first)
    && /(正文标题|标题严格|不另拟名|章号来源|命名依据|章纲仅有|标题规则|重复章号)/.test(first)
  ) {
    index += 1
    while (index < lines.length && !lines[index].trim()) index += 1
    return lines.slice(index).join("\n")
  }
  return normalized
}

function stripLeadingMeta(
  lines: string[],
  options: { preserveLeadingChapterTitle?: boolean } = {},
): string[] {
  let index = 0

  // 跳过开头空行
  while (index < lines.length && !lines[index].trim()) index += 1

  // 剥掉 AI 重复输出的冗余 `# 第N章` 标题行——除非调用方要求保留
  // (整章重写路径通过 ensureRewrittenChapterTitle 补的细纲标题需要保留)
  if (!options.preserveLeadingChapterTitle) {
    if (/^#{1,6}\s*第\s*\d+\s*章/.test(lines[index]?.trim() ?? "")) {
      index += 1
    }
    while (index < lines.length && !lines[index].trim()) index += 1
  }

  // 剥掉开头的 blockquote 引用块
  while (/^>\s*/.test(lines[index]?.trim() ?? "")) {
    index += 1
  }

  while (index < lines.length && !lines[index].trim()) index += 1

  if (/^[-*_]{3,}$/.test(lines[index]?.trim() ?? "")) {
    index += 1
  }

  return lines.slice(index)
}

function stripTrailingAssistantOffer(lines: string[]): string[] {
  const offerIndex = lines.findIndex((line) =>
    /(如果你愿意|我也可以|需要的话).*(继续|下一章|第\s*\d+\s*章|为你写)/.test(line),
  )
  return offerIndex >= 0 ? lines.slice(0, offerIndex) : lines
}

function stripCitationSyntax(content: string): string {
  return content
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*\[\d+\]:\s+.*$/gm, "")
    .replace(/\[\[[^\]]+?\]\]\s*\[\d+\]/g, "")
    .replace(/\[\[[^\]]+?\]\]/g, "")
    .replace(/\[(?:\d+(?:\s*,\s*\d+)*)\]/g, "")
}

export function cleanGeneratedChapterContentForSave(
  content: string,
  options: { preserveLeadingChapterTitle?: boolean } = {},
): string {
  const withoutThinking = stripTitleRuleNoteFromContent(stripThinkingBlocks(content).replace(/\r\n?/g, "\n"))
  const withoutCitations = stripCitationSyntax(withoutThinking)
  const lines = stripTrailingAssistantOffer(
    stripLeadingMeta(withoutCitations.split("\n"), options),
  )

  const cleaned = lines
    .join("\n")
    .replace(/^\s*[-*_]{3,}\s*$/gm, "")
    .replace(/\s+([，。！？；：、,.!?;:])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")

  return cleaned
    .split("\n")
    .filter((line, index, all) => {
      if (line.trim()) return true
      const hasBefore = all.slice(0, index).some((item) => item.trim())
      const hasAfter = all.slice(index + 1).some((item) => item.trim())
      return hasBefore && hasAfter
    })
    .join("\n")
}
