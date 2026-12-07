export interface BuildChapterDraftOptions {
  chapterNumber: number
  cleanedContent: string
  /** AI 给出的章节名称（不含章号）；为 null 时回退到裸章号 */
  extractedTitle: string | null
  /** 可选固定日期，便于测试；缺省取当天 */
  created?: string
}

/**
 * 拼装「保存为章节」时的章节文件内容（frontmatter + 正文）。
 *
 * - 若 `cleanedContent` 已含 `# 第N章 标题` 行，则直接沿用，不重复补标题；
 * - 否则根据 `extractedTitle` 自动补 `# 第N章 名称` / `# 第N章`；
 * - frontmatter 的 `title` 同步写入名称，使章节在列表/编辑器中显示完整章名。
 *
 * 注意：本函数只负责拼装，正文是否干净由调用方保证
 * （`cleanGeneratedChapterContentForSave` / `extractChapterRewriteContent`
 * 已剥离 `<think>` 思考块，名称由 `extractChapterTitle` 单独提取，
 * 因此「章节人物书」等思考过程不会混入正文或标题）。
 */
export function buildChapterDraftContent(opts: BuildChapterDraftOptions): string {
  const { chapterNumber, cleanedContent, extractedTitle, created } = opts
  // 任意 Markdown H1 都是已有标题，包括不带章号的自定义标题；不能再补一个裸章号形成双标题。
  const existingHeading = cleanedContent.trim().match(/^#{1,6}\s+(.+?)(?:\r?\n|$)/)?.[1]?.trim() ?? null
  const hasHeading = Boolean(existingHeading)
  const titleText = existingHeading ?? (
    extractedTitle && extractedTitle.trim()
      ? `第${chapterNumber}章 ${extractedTitle.trim()}`
      : `第${chapterNumber}章`
  )
  const date = created ?? new Date().toISOString().slice(0, 10)
  const frontmatter = [
    "---",
    "type: chapter",
    `chapter_number: ${chapterNumber}`,
    "chapter_status: draft",
    `title: "${titleText}"`,
    `created: ${date}`,
    "---",
    "",
  ].join("\n")
  if (hasHeading) {
    return `${frontmatter}\n${cleanedContent}\n`
  }
  return `${frontmatter}# ${titleText}\n\n${cleanedContent}\n`
}
