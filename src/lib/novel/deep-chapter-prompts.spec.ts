import { describe, expect, it } from "vitest"
import {
  DEEP_CHAPTER_DRAFT_MAX_CHARS,
  DEEP_CHAPTER_MAX_OUTPUT_TOKENS,
  DEEP_CHAPTER_MIN_CHARS,
  DEEP_CHAPTER_TARGET_CHARS,
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterRevisionPrompt,
  resolveChapterLengthSpec,
} from "./deep-chapter-prompts"

describe("resolveChapterLengthSpec", () => {
  it("keeps the built-in defaults when no target is configured", () => {
    const spec = resolveChapterLengthSpec()

    expect(spec.targetChars).toBe(DEEP_CHAPTER_TARGET_CHARS)
    expect(spec.minChars).toBe(DEEP_CHAPTER_MIN_CHARS)
    expect(spec.draftMaxChars).toBe(DEEP_CHAPTER_DRAFT_MAX_CHARS)
    expect(spec.maxOutputTokens).toBe(12000)
  })

  it("derives all thresholds from a configured chapter target (issue #8)", () => {
    const spec = resolveChapterLengthSpec(2000)

    expect(spec.targetChars).toBe(2000)
    // 软性下限 = 目标 90%
    expect(spec.minChars).toBe(1800)
    // 草稿上限 = 目标 125%
    expect(spec.draftMaxChars).toBe(2500)
  })

  it("scales output token budget up for long chapters (issue: 4000 档截断)", () => {
    const spec4000 = resolveChapterLengthSpec(4000)
    const spec6000 = resolveChapterLengthSpec(6000)

    // 4000 目标 × 4 = 16000（用户指定 4000 字档也要满 16000 预算）
    expect(spec4000.minChars).toBe(3600)
    expect(spec4000.draftMaxChars).toBe(5000)
    expect(spec4000.maxOutputTokens).toBe(16000)

    // 6000 目标 × 2 = 12000，被 8192 上限 clamp（大预算需官方端点，见常量注释）
    expect(spec6000.maxOutputTokens).toBe(DEEP_CHAPTER_MAX_OUTPUT_TOKENS)
    // 更大目标同样停在上限（20000 × 2 也被 clamp 到 8192）
    expect(resolveChapterLengthSpec(20000).maxOutputTokens).toBe(DEEP_CHAPTER_MAX_OUTPUT_TOKENS)
  })

  it("keeps a sane elastic gap even for tiny targets", () => {
    // 500 目标：软性下限被 clamp 到 400，给目标留 100 字弹性，绝不出现 equals-target 死区
    const spec = resolveChapterLengthSpec(500)
    expect(spec.minChars).toBeLessThan(spec.targetChars)
    expect(spec.minChars).toBeGreaterThanOrEqual(300)
    expect(spec.draftMaxChars).toBeGreaterThan(spec.targetChars)
  })

  it("clamps unreasonable targets", () => {
    expect(resolveChapterLengthSpec(10).targetChars).toBe(500)
    expect(resolveChapterLengthSpec(999999).targetChars).toBe(20000)
  })
})

describe("chapter prompts honor the configured length spec", () => {
  it("injects the configured target into brief and draft prompts", () => {
    const spec = resolveChapterLengthSpec(2000)
    const brief = buildDeepChapterBriefPrompt("上下文", "继续生成下一章", 5, undefined, spec)
    const draft = buildDeepChapterDraftPrompt("上下文", "任务书", "继续生成下一章", 5, undefined, spec)

    expect(brief).toContain("目标约 2000 字")
    expect(draft).toContain("目标约 2000 字")
    expect(draft).toContain("低于 1800 字视为正文初稿未完成")
    expect(draft).toContain("阶段3正文草稿控制在 2000 字左右即可")
    expect(draft).not.toContain("目标约 3000 字")
  })

  it("requires an existing outline title first and automatic naming otherwise", () => {
    const brief = buildDeepChapterBriefPrompt("章纲：第5章 雨夜旧屋", "生成第5章", 5)
    const draft = buildDeepChapterDraftPrompt("章纲：第5章 雨夜旧屋", "任务书", "生成第5章", 5)

    for (const prompt of [brief, draft]) {
      expect(prompt).toContain("优先沿用章纲中已有的章节名称")
      expect(prompt).toContain("如果章纲没有章节名称，请根据本章核心冲突自动拟定一个简洁章节名称")
      expect(prompt).toContain("# 第5章 章节名称")
    }
  })

  it("requires evidence-based character arc and explicit foreshadowing lifecycle planning", () => {
    const prompt = buildDeepChapterBriefPrompt("人物状态：仍不信任同伴。伏笔：旧钥匙尚未回收。", "写第8章", 8)

    expect(prompt).toContain("本章不推进弧线")
    expect(prompt).toContain("本章触发/选择或行动/代价与后果")
    expect(prompt).toContain("不能仅因再次提及就改状态")
  })

  it("requires later stages to preserve the chapter title", () => {
    const revision = buildDeepChapterRevisionPrompt("上下文", "任务书", "# 第5章 雨夜旧屋\n正文", [], "生成第5章", 5)
    const finalPolish = buildDeepChapterFinalPolishPrompt("上下文", "任务书", "# 第5章 雨夜旧屋\n正文", "生成第5章", 5)

    for (const prompt of [revision, finalPolish]) {
      expect(prompt).toContain("必须保留并输出章节标题")
      expect(prompt).not.toContain("不要输出审查报告、解释、标题或修改说明")
    }
  })
})
