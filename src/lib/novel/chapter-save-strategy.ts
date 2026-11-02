export type ChapterSaveStrategy =
  | {
    action: "direct_next_chapter"
  }
  | {
    action: "direct_explicit_target_new"
    targetChapterNumber: number
  }
  | {
    action: "direct_overwrite_selected"
    targetChapterNumber: number
  }

/**
 * 决定深度写作完成后章节保存到哪里的策略。
 *
 * 用户场景：「先创建章节占位 → 写完后点保存到章节库 → 内容应回写到选中的章节」。
 * 因此核心规则：只要当前选中了一个有效章节（章号 > 0），无论该章节是否已有正文，
 * 保存时一律回写到这个选中章节，不要另外开新章。没有选中章节时才走自动新建下一章。
 *
 * 三个分支按优先级判定：
 * 1. 如果生成正文里显式标注了 `# 第N章` 且 N 与当前选中章号不同：
 *    - 目标文件不存在 → 新建该章（`direct_explicit_target_new`）
 *    - 目标文件已存在 → 不覆盖，回退 `direct_next_chapter`
 *    注意：实际保存前会先清洗正文，开头的 `# 第N章` 通常被剥掉，此分支很少命中。
 * 2. 生成正文里没有显式章号标记，或标注的章号等于当前选中章号（清洗后的常态）：
 *    - 选中章节有效（章号 > 0） → 一律回写该章节（`direct_overwrite_selected`）
 *      不判断「有没有正文」。用户既然选中了这一章，就是想让内容进这一章。
 *    - 选中章节无效（null / 0） → 走 `direct_next_chapter` 自动新建下一章
 * 3. 其它情况一律走 `direct_next_chapter`
 */
export function decideChapterSaveStrategy(input: {
  selectedChapterNumber: number | null
  selectedChapterHasBody: boolean
  generatedTargetChapterNumber: number | null
  generatedTargetExists: boolean
}): ChapterSaveStrategy {
  if (
    input.generatedTargetChapterNumber &&
    input.generatedTargetChapterNumber > 0 &&
    input.generatedTargetChapterNumber !== input.selectedChapterNumber
  ) {
    if (!input.generatedTargetExists) {
      return {
        action: "direct_explicit_target_new",
        targetChapterNumber: input.generatedTargetChapterNumber,
      }
    }
  }

  // 生成正文里没有显式章号标记，或标注的章号与当前选中章号相同：
  // （清洗正文会把开头的 `# 第N章` 标题剥掉，所以这里 generatedTargetChapterNumber
  //  通常是 null。即便模型在正文里提到了“第 N 章”且 N 等于当前选中章号，
  //  也应回写到这一章，而不是另外开下一章。）
  // 只要选中了一个有效章节（章号 > 0），无论有没有正文都回写——
  // 用户既然选了这一章，就是想让内容进这一章。
  if (
    (input.generatedTargetChapterNumber == null ||
      input.generatedTargetChapterNumber === input.selectedChapterNumber) &&
    input.selectedChapterNumber != null &&
    input.selectedChapterNumber > 0
  ) {
    return {
      action: "direct_overwrite_selected",
      targetChapterNumber: input.selectedChapterNumber,
    }
  }

  return {
    action: "direct_next_chapter",
  }
}

export function detectGeneratedTargetChapterNumber(content: string): number | null {
  const match = content.match(/第\s*(\d+)\s*章/)
  if (match?.[1]) return Number.parseInt(match[1], 10)
  return null
}
