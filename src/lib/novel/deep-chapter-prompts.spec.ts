import { describe, expect, it } from "vitest"
import {
  DEEP_CHAPTER_DRAFT_MAX_CHARS,
  DEEP_CHAPTER_MAX_OUTPUT_TOKENS,
  DEEP_CHAPTER_MIN_CHARS,
  DEEP_CHAPTER_TARGET_CHARS,
  buildDeepChapterBriefPrompt,
  buildDeepChapterContinuationPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterExpansionPrompt,
  buildDeepChapterFinalPolishPrompt,
  buildDeepChapterLengthRewritePrompt,
  buildDeepChapterRevisionPrompt,
  isDraftCompleteSentinel,
  resolveChapterLengthSpec,
  trimSeamOverlap,
} from "./deep-chapter-prompts"

describe("章节标题指令", () => {
  it("不再输出可被模型复制的命名规则说明", () => {
    const draftPrompt = buildDeepChapterDraftPrompt("上下文", "任务书", "生成第2章", 2)
    const briefPrompt = buildDeepChapterBriefPrompt("上下文", "生成第2章", 2)

    for (const prompt of [draftPrompt, briefPrompt]) {
      expect(prompt).toContain("正文首行只写 Markdown 标题")
      expect(prompt).not.toContain("如果章纲名称为空、或本身就是")
      expect(prompt).not.toContain("不另拟名")
      expect(prompt).not.toContain("正文标题严格使用")
    }
  })
})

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
      expect(prompt).toContain("正文首行只写 Markdown 标题")
      expect(prompt).toContain("标题只能写名称本身")
      expect(prompt).toContain("# 第5章 名称")
      expect(prompt).not.toContain("正文标题严格使用")
    }
  })

  it("requires evidence-based character arc and explicit foreshadowing lifecycle planning", () => {
    const prompt = buildDeepChapterBriefPrompt("人物状态：仍不信任同伴。伏笔：旧钥匙尚未回收。", "写第8章", 8)

    expect(prompt).toContain("本章不推进弧线")
    expect(prompt).toContain("本章触发/选择或行动/代价与后果")
    expect(prompt).toContain("不能仅因再次提及就改状态")
    // 伏笔节拍规定（2026-11-10 P1）：三分类处理 + 推进/回收时点约束 + 透露程度
    expect(prompt).toContain("【本章推进】")
    expect(prompt).toContain("【仅维持】")
    expect(prompt).toContain("【本章不涉及】")
    expect(prompt).toContain("连续三章及以上未推进")
    expect(prompt).toContain("埋设不足两章的伏笔禁止回收")
    expect(prompt).toContain("读者能感到但看不透")
  })

  it("requires later stages to preserve the chapter title", () => {
    const revision = buildDeepChapterRevisionPrompt("上下文", "任务书", "# 第5章 雨夜旧屋\n正文", [], "生成第5章", 5)
    const finalPolish = buildDeepChapterFinalPolishPrompt("上下文", "任务书", "# 第5章 雨夜旧屋\n正文", "生成第5章", 5)

    for (const prompt of [revision, finalPolish]) {
      expect(prompt).toContain("禁止重复章号或重复标题；标题只能出现一次")
      expect(prompt).not.toContain("不要输出审查报告、解释、标题或修改说明")
    }
  })
})

describe("物理状态清单与连续性（2026-11-09 B/C）", () => {
  it("任务书提示词要求按场景输出物理状态清单（姿势/伤情/持有物/时段）", () => {
    const brief = buildDeepChapterBriefPrompt("上下文", "写第5章", 5)

    expect(brief).toContain("【物理状态清单】")
    expect(brief).toContain("姿势/位置")
    expect(brief).toContain("伤情与身体限制")
    expect(brief).toContain("随身持有物")
    expect(brief).toContain("跨场景的状态变化必须显式标注")
  })

  it("正文初稿必须遵循任务书物理状态清单，跨场景变化写过渡动作", () => {
    const draft = buildDeepChapterDraftPrompt("上下文", "任务书", "写第5章", 5)

    expect(draft).toContain("【物理状态清单】")
    expect(draft).toContain("一经确立不得无故变更")
    expect(draft).toContain("不能上一句站着下一句蹲着")
  })

  it("扩写与返修不得引入物理状态矛盾", () => {
    const expansion = buildDeepChapterExpansionPrompt("上下文", "任务书", "过短正文", "写第5章", 5)
    const revision = buildDeepChapterRevisionPrompt("上下文", "任务书", "初稿正文", [], "写第5章", 5)

    expect(expansion).toContain("扩写不得改变任何人物的物理状态")
    expect(revision).toContain("返修不得引入物理状态矛盾")
    expect(revision).toContain("不得顺手改动无关的物理细节")
  })

  it("最终润色带事实性细节保护（近义词替换不得走样）", () => {
    const polish = buildDeepChapterFinalPolishPrompt("上下文", "任务书", "正文", "写第5章", 5)

    expect(polish).toContain("事实性细节保护")
    expect(polish).toContain("缺了一只手」不得写成「瞎了一只手")
    expect(polish).toContain("替换措辞前先核对确切含义")
  })

  it("轻量整理不得改变人物物理状态", () => {
    const prompt = buildDeepChapterLengthRewritePrompt("上下文", "任务书", "过长正文", "写第5章", 5)
    expect(prompt).toContain("人物物理状态（姿势/伤情/持有物/时段）")
  })
})

describe("任务书钩子账目与节拍标注（2026-11-10）", () => {
  it("任务书要求钩子账目/节拍标注/低估-翻转三件套", () => {
    const brief = buildDeepChapterBriefPrompt("上下文", "写第5章", 5)

    expect(brief).toContain("【钩子账目】")
    expect(brief).toContain("至少被「想起一次」或明确转成长线")
    expect(brief).toContain("【节拍标注】")
    expect(brief).toContain("至少包含一个「松」档气口")
    expect(brief).toContain("【低估-翻转】")
    expect(brief).toContain("本章无低估-翻转")
  })

  it("初稿提示词要求按钩子账目与节拍标注执行", () => {
    const draft = buildDeepChapterDraftPrompt("上下文", "任务书", "写第5章", 5)

    expect(draft).toContain("【钩子账目】")
    expect(draft).toContain("禁止抛出后遗忘")
    expect(draft).toContain("「松」档气口")
  })
})

describe("多段生成引擎提示词（2026-11-09 断流续写+两段式）", () => {
  it("两段式开启时任务书要求【分段规划】，默认（关闭）不要求", () => {
    const on = buildDeepChapterBriefPrompt("上下文", "写第5章", 5, undefined, undefined, { twoSegment: true })
    const off = buildDeepChapterBriefPrompt("上下文", "写第5章", 5)

    expect(on).toContain("【分段规划】")
    expect(on).toContain("分段点选在场景边界")
    expect(off).not.toContain("【分段规划】")
  })

  it("两段式开启时初稿只写前半段；默认整章生成", () => {
    const on = buildDeepChapterDraftPrompt("上下文", "任务书", "写第5章", 5, undefined, undefined, { twoSegment: true })
    const off = buildDeepChapterDraftPrompt("上下文", "任务书", "写第5章", 5)

    expect(on).toContain("只写前半段")
    expect(on).toContain("不要写章末结尾钩子")
    // 段1 字数预算 = 整章目标的一半（默认 3000 → 1500），不再注入整章目标导致两段各写一章（2026-11-10 修订）
    expect(on).toContain("本段目标约 1500 字")
    expect(on).toContain("整章目标约 3000 字")
    expect(on).not.toContain("写到完整结尾后立即停止；不能提前收尾")
    expect(off).not.toContain("只写前半段")
    expect(off).toContain("阶段3正文草稿控制在 3000 字左右即可")
  })

  it("断点续写提示词：断点锚定 + 禁复述 + 物理状态核对 + COMPLETE 哨兵", () => {
    const prompt = buildDeepChapterContinuationPrompt("上下文", "任务书", "……两根手指在断茬", "写第5章", 5)

    expect(prompt).toContain("从断点无缝续写")
    expect(prompt).toContain("禁止重复、改写或总结前文")
    expect(prompt).toContain("【物理状态清单】")
    expect(prompt).toContain("〔COMPLETE〕")
    expect(prompt).toContain("两根手指在断茬")
    expect(prompt).toContain("不要再次输出章节标题")
    // 字数预算按前文实际字数计算（2026-11-10 修订）：防前文超标后续写仍超写
    expect(prompt).toContain("字数预算：前文约")
    expect(prompt).toContain("续写部分控制在约")
    expect(prompt).toContain("字以内，写完剩余场景与结尾钩子后立即停止，不要超写")
  })

  it("两段式后半段提示词标注计划内续写", () => {
    const prompt = buildDeepChapterContinuationPrompt(
      "上下文", "任务书", "前半段正文", "写第5章", 5, undefined, undefined, { plannedSecond: true },
    )
    expect(prompt).toContain("两段式生成的后半段")
    expect(prompt).toContain("从其实际结尾继续")
  })

  it("trimSeamOverlap 剪掉续写开头复述的前文末句（最多两轮、句级精确比对）", () => {
    const existing = "他掀开草席，只掀了锁骨那一角，两根手指在断茬，断口的骨茬发黑发乌，还沾着一点白灰。"
    expect(trimSeamOverlap(existing, "断口的骨茬发黑发乌，还沾着一点白灰。陆衡没有说话。")).toBe("陆衡没有说话。")
    expect(trimSeamOverlap(existing, "陆衡没有说话，先把饼塞回怀里。")).toBe("陆衡没有说话，先把饼塞回怀里。")
  })

  it("isDraftCompleteSentinel 识别完成哨兵（含全角/半角括号与大小写）", () => {
    expect(isDraftCompleteSentinel("〔COMPLETE〕")).toBe(true)
    expect(isDraftCompleteSentinel("[complete]")).toBe(true)
    expect(isDraftCompleteSentinel("【COMPLETE】")).toBe(true)
    expect(isDraftCompleteSentinel("正文内容")).toBe(false)
  })
})
