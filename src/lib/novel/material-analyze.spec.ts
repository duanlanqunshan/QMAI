import { describe, expect, it } from "vitest"
import { consolidateAnalyzedItems, extractVolumeKeyFromTitle, isChapterDenseFile, resolveUseChapterMode, type MaterialAnalysisItem } from "./material-analyze"

/**
 * 模拟《敛骨人》类设定总纲：5 卷 × 7 幕，每幕标题带「约第N—M章」区间引用。
 * 旧行为 bug：35 处行首「第X幕」标记全部命中「≥10 处即章节正文」，被误判为小说正文
 * 去逐章提取章纲，最终以「章纲提取不完整」报错（2026-11-06 用户实测）。
 */
function settingsBibleContent(): string {
  const actNumerals = ["一", "二", "三", "四", "五", "六", "七"]
  const volumeNumerals = ["一", "二", "三", "四", "五"]
  const parts: string[] = ["# 原创修仙长篇小说设定圣经", ""]
  let chapterCursor = 0
  for (const volume of volumeNumerals) {
    parts.push(`## 第${volume}卷：分卷剧情`, "")
    for (const act of actNumerals) {
      const from = chapterCursor + 1
      chapterCursor += 9
      parts.push(
        `### 第${act}幕：剧情规划（约第${from}—${chapterCursor}章）`,
        "",
        "- 剧情要点一",
        "- 剧情要点二",
        "",
      )
    }
  }
  return parts.join("\n")
}

/** 真正的小说章节文件：第1章…第12章，行首标题 + 正文。 */
function realChapterFileContent(chapterCount = 12): string {
  const parts: string[] = []
  for (let i = 1; i <= chapterCount; i++) {
    parts.push(`第${i}章 觉醒之日`, "", "陆衡睁开眼，感觉到体内陌生的暖流。", "")
  }
  return parts.join("\n")
}

describe("章节正文判定 isChapterDenseFile", () => {
  it("设定总纲（幕标题×35 + 章号区间引用）不再被误判为章节正文", () => {
    expect(isChapterDenseFile(settingsBibleContent())).toBe(false)
  })

  it("真正的章节文件（第1章…第12章）仍判定为章节正文", () => {
    expect(isChapterDenseFile(realChapterFileContent())).toBe(true)
  })

  it("英文章节文件（Chapter 1…Chapter 12）仍判定为章节正文", () => {
    const parts: string[] = []
    for (let i = 1; i <= 12; i++) parts.push(`Chapter ${i}: The Awakening`, "", "He woke up.", "")
    expect(isChapterDenseFile(parts.join("\n"))).toBe(true)
  })

  it("行首重复引用同一章节（如批注里反复出现「第3章 …」）不判为章节正文", () => {
    const lines: string[] = []
    for (let i = 0; i < 12; i++) lines.push(`第3章 相关设定参见前文，此处仅作交叉引用。`, "")
    expect(isChapterDenseFile(lines.join("\n"))).toBe(false)
  })

  it("少量章节标记（<10 处）不判为章节正文（沿用旧行为）", () => {
    expect(isChapterDenseFile(realChapterFileContent(6))).toBe(false)
  })

  it("具名标记（序章/楔子/尾声）与编号标记共同参与去重统计", () => {
    const parts = ["序章 楔子", "", "正文开始。", ""]
    for (let i = 1; i <= 9; i++) parts.push(`第${i}章 标题`, "", "正文。", "")
    // 10 处标记、10 种去重键 → 判为章节正文
    expect(isChapterDenseFile(parts.join("\n"))).toBe(true)
  })
})

describe("手动处理方式 resolveUseChapterMode", () => {
  it("force-chapters：设定总纲也被强制按章节正文处理", () => {
    expect(resolveUseChapterMode(settingsBibleContent(), "force-chapters")).toBe(true)
  })

  it("force-settings：真正的章节文件也被强制按设定资料处理", () => {
    expect(resolveUseChapterMode(realChapterFileContent(), "force-settings")).toBe(false)
  })

  it("auto：退回自动判定结果", () => {
    expect(resolveUseChapterMode(settingsBibleContent(), "auto")).toBe(false)
    expect(resolveUseChapterMode(realChapterFileContent(), "auto")).toBe(true)
  })
})

function chapterItem(overrides: Partial<MaterialAnalysisItem>): MaterialAnalysisItem {
  return {
    sourcePath: "D:\\p\\s.md",
    sourceName: "s.md",
    targetType: "chapter_outline",
    type: "outline",
    title: "第1章",
    outline_type: "chapter-outline",
    outline_category: "chapter",
    outline_folder: "章节细纲",
    chapter_number: 1,
    character_name: null,
    content: "内容",
    sources: ["s.md"],
    custom_category: null,
    aura_style_description: null,
    aura_behavior_rules: null,
    aura_boundaries: null,
    aura_notes: null,
    aura_expression_dna: null,
    aura_mental_model: null,
    aura_decision_heuristics: null,
    aura_value_anti_patterns: null,
    ...overrides,
  }
}

describe("章身份去重键 ch:卷:章:标题（2026-11-09 阶段3 D6）", () => {
  it("跨卷同章号不再互相吞并（不同卷各自的第1章都保留）", () => {
    const items = [
      chapterItem({ title: "第一卷·第七幕：城陬失序 · 第1章", chapter_number: 1, content: "第一卷的内容" }),
      chapterItem({ title: "第二卷·第七幕：无主火种 · 第1章", chapter_number: 1, content: "第二卷的内容" }),
    ]
    const result = consolidateAnalyzedItems(items)
    expect(result.filter((item) => item.targetType === "chapter_outline")).toHaveLength(2)
  })

  it("同卷同章号的重复条目仍合并（保留内容最丰富的一条）", () => {
    const items = [
      chapterItem({ title: "第1章 觉醒", chapter_number: 1, content: "短" }),
      chapterItem({ title: "第1章 觉醒", chapter_number: 1, content: "更丰富的内容" }),
    ]
    const result = consolidateAnalyzedItems(items)
    const chapters = result.filter((item) => item.targetType === "chapter_outline")
    expect(chapters).toHaveLength(1)
    expect(chapters[0]?.content).toBe("更丰富的内容")
  })

  it("extractVolumeKeyFromTitle：中文/阿拉伯卷号提取，无卷号返回 null", () => {
    expect(extractVolumeKeyFromTitle("第一卷·第七幕：城陬失序")).toBe("一")
    expect(extractVolumeKeyFromTitle("第2卷 试炼")).toBe("2")
    expect(extractVolumeKeyFromTitle("第65章 兵临城下")).toBeNull()
  })
})
