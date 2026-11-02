import { describe, expect, it } from "vitest"
import { decideChapterSaveStrategy, detectGeneratedTargetChapterNumber } from "./chapter-save-strategy"

describe("decideChapterSaveStrategy", () => {
  it("overwrites the selected chapter when one is selected and there is no explicit generated chapter target", () => {
    // 新设计：只要选中了一个有效章节（章号 > 0），无论有没有正文都回写到这个章节，
    // 不再走 next_chapter 另起新章。这条用例描述「选中第 1 章 + 无显式章号」场景。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 1,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 1,
    })
  })

  it("creates the next chapter when no chapter is selected and there is no explicit generated chapter target", () => {
    // 没有选中章节（selectedChapterNumber = null / 0）→ 仍走自动新建下一章（original 行为）
    expect(decideChapterSaveStrategy({
      selectedChapterNumber: null,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })).toEqual({ action: "direct_next_chapter" })

    expect(decideChapterSaveStrategy({
      selectedChapterNumber: 0,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })).toEqual({ action: "direct_next_chapter" })
  })

  it("still creates the explicit target chapter when it does not yet exist", () => {
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 1,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: 7,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_explicit_target_new",
      targetChapterNumber: 7,
    })
  })

  it("falls back to the next chapter when the explicit target chapter already exists", () => {
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 1,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: 7,
      generatedTargetExists: true,
    })

    expect(result).toEqual({
      action: "direct_next_chapter",
    })
  })

  it("still falls back to the next chapter when the explicit generated target chapter already exists", () => {
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 1,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: 7,
      generatedTargetExists: true,
    })

    expect(result).toEqual({
      action: "direct_next_chapter",
    })
  })

  it("overwrites the selected chapter even when selectedChapterHasBody is false (new chapter stub)", () => {
    // 用户场景:「先创建章节占位 → 写完后点保存到章节库 → 内容应回写到选中的章节」。
    // 占位章节正文几乎为空（selectedChapterHasBody=false），但仍应回写，
    // 不要因为占位章不含正文就另起新章。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 5,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 5,
    })
  })

  it("overwrites the selected chapter when it has body and the generated content has no explicit chapter number", () => {
    // 使用章纲 + 已建好第 5 章关联好章纲细节，深度写作完成后正文不包含 # 第N章 标题
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 5,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 5,
    })
  })

  it("still overwrites the selected chapter when explicit target is null but selected file exists and has body", () => {
    // 即便 generatedTargetExists 不存在（深度写作不输出标题，无 explicitTargetPath）
    // 也不要走 next_chapter；用户已建好的章节要回写。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 3,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 3,
    })
  })

  it("overwrites the selected chapter even when it has no body (new chapter stub)", () => {
    // 与上方 "overwrites ... even when selectedChapterHasBody is false" 同义；
    // 保留这条以覆盖「未选中章节显示无 body」的等价场景。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 5,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 5,
    })
  })

  it("still overwrites the selected chapter when generatedTargetExists is true but generatedTargetNumber is null", () => {
    // 显式 generatedTargetExists 仅在 generatedTargetChapterNumber 非空时才赋成真；
    // 但即便外部误传 true，只要 generatedTargetChapterNumber 为 null,
    // 仍应走 direct_overwrite_selected。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 5,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: null,
      generatedTargetExists: true,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 5,
    })
  })

  it("does not overwrite when selectedChapterNumber is null or 0", () => {
    expect(decideChapterSaveStrategy({
      selectedChapterNumber: null,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })).toEqual({ action: "direct_next_chapter" })

    expect(decideChapterSaveStrategy({
      selectedChapterNumber: 0,
      selectedChapterHasBody: true,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })).toEqual({ action: "direct_next_chapter" })
  })

  it("does not overwrite when selectedChapterNumber is null", () => {
    // 没有选中章节 → 走自动新建下一章（original 行为不变）
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: null,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: null,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_next_chapter",
    })
  })

  it("overwrites the selected chapter when the generated content targets the same chapter number", () => {
    // 场景：用户选中第 5 章，AI 生成正文里提到了“第5章”
    // （例如标准写章节模式模型输出带章号），生成目标章号 == 选中章号。
    // 此时不应当另外新建“下一章”，而应回写到当前选中的第 5 章。
    // 不论 selectedChapterHasBody 真假都应回写——同号本质就是选中章。
    const result = decideChapterSaveStrategy({
      selectedChapterNumber: 5,
      selectedChapterHasBody: false,
      generatedTargetChapterNumber: 5,
      generatedTargetExists: false,
    })

    expect(result).toEqual({
      action: "direct_overwrite_selected",
      targetChapterNumber: 5,
    })
  })
})

describe("detectGeneratedTargetChapterNumber", () => {
  it("detects an explicit generated chapter number from the content", () => {
    expect(detectGeneratedTargetChapterNumber("# 第7章 夜雨旧屋\n\n正文内容")).toBe(7)
    expect(detectGeneratedTargetChapterNumber("普通正文，没有章节号")).toBeNull()
  })
})
