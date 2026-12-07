import { describe, expect, it } from "vitest"
import type { ContextPack } from "./context-engine"
import {
  buildContextPromptForBudget,
  buildMustAvoid,
  buildMustDo,
  buildNextChapterAdvice,
  contextPackToPrompt,
  contextPackToPromptWithReport,
  dedupeLinesKeepFirst,
  describeActPosition,
  excerptForDirective,
  findActForChapter,
  findVolumeOutlineForChapter,
  mergeNonDuplicateLines,
  parseChapterRange,
  scoreOutlineFileRelevance,
} from "./context-engine"
import type { EntityScope } from "./entity-scope"

const basePack: ContextPack = {
  task: "生成第8章",
  chapterGoal: "章节目标：找到门后的账册。",
  outline: "总纲：主线围绕旧账册展开。",
  recentSummaries: ["上一章：主角发现账册被调包。"],
  previousChapterEnding: "门后传来脚步声。",
  characterStates: "主角受伤，右手无法握刀。",
  soulDoc: "悬疑、克制。",
  characterAuras: "主角习惯先观察再行动。",
  cognitionStates: "主角尚不知道管家是同谋。",
  foreshadowingStates: "未回收：账册上的红色印记。",
  timeline: "第二日清晨。",
  terminologyGuard: "账册不可称为日记。",
  relatedSettings: "旧宅位于城北。",
  canonRules: "人物不能隔空感知。",
  characterBios: "",
  writingStyle: "",
  searchResults: "次要资料：旧宅曾经翻修。",
  graphSearchResults: "图谱：管家与商会有往来。",
  mustDo: "必须找到账册。",
  mustAvoid: "不能揭露管家身份。",
  nextChapterAdvice: "",
  revisionDirectives: "",
}

describe("contextPackToPrompt", () => {
  it("keeps legacy output unchanged when no budget is provided", () => {
    const output = contextPackToPrompt(basePack)
    expect(output).toContain("主角受伤，右手无法握刀。")
    expect(output).toContain("次要资料：旧宅曾经翻修。")
    expect(output).not.toContain("省略区块")
  })

  it("fits the prompt and omission report within a small budget", () => {
    const output = contextPackToPrompt(basePack, 40)
    expect(output).toContain("省略区块")
    expect(output.length).toBeLessThanOrEqual(160)
    expect(output).not.toContain("次要资料：旧宅曾经翻修。")
  })

  it("returns the same complete content when it fits the explicit budget", () => {
    expect(contextPackToPrompt(basePack, 100_000)).toBe(contextPackToPrompt(basePack))
  })

  it("reports which context sections were omitted by the prompt budget", () => {
    const result = contextPackToPromptWithReport(basePack, 30)
    expect(result.prompt).toContain("省略区块")
    expect(result.prompt.length).toBeLessThanOrEqual(160)
    expect(result.items.find((item) => item.title === "当前人物状态")?.status).toBe("not-injected")
    expect(result.items.find((item) => item.title === "图谱关联节点")?.status).toBe("not-injected")
    expect(result.taskGoalMissing).toBe(false)
  })

  it("reports every context field as injected, and counts fields injected in the prompt", () => {
    const report = contextPackToPromptWithReport(basePack)
    for (const item of report.items) {
      expect(item.status).toBe("injected")
      expect(item.chars).toBeGreaterThan(0)
    }
    expect(report.items.find((item) => item.title === "当前人物状态")?.chars).toBe("主角受伤，右手无法握刀。".length)
  })

  it("正文内嵌 Markdown 标题时不再误报为已裁剪", () => {
    const pack: ContextPack = {
      ...basePack,
      soulDoc: "项目灵魂总述。\n\n## 灵魂细则\n完整保留这一段。",
      outline: "总纲前缀。\n\n## 第一卷\n完整保留大纲正文。",
      relatedSettings: "地点前缀。\n\n## 组织细则\n完整保留设定正文。",
      canonRules: "禁止项前缀。\n\n## 正式事实\n完整保留禁止项正文。",
    }

    const result = contextPackToPromptWithReport(pack, 128000)
    const expected = new Map([
      ["项目灵魂", pack.soulDoc],
      ["必须遵守的大纲", pack.outline],
      ["相关地点/组织/物品", pack.relatedSettings],
      ["禁止违背", pack.canonRules],
    ])
    for (const [title, content] of expected) {
      const item = result.items.find((candidate) => candidate.title === title)
      expect(item?.status).toBe("injected")
      expect(item?.chars).toBe(content.length)
      expect(result.prompt).toContain(content)
    }
  })

  it("fits an explicit character budget and reports included sections", () => {
    const characterBudget = 5000
    const result = buildContextPromptForBudget(basePack, characterBudget)
    expect(result.prompt.length).toBeLessThanOrEqual(characterBudget)
    for (const item of result.items) {
      if (item.status === "not-injected") {
        expect(item.chars).toBe(0)
        continue
      }
      expect(item.chars).toBeGreaterThan(0)
      expect(result.prompt).toContain(item.title)
    }
    expect(result.items.every((item) => item.status === "injected")).toBe(true)
  })

  it("does not report omitted context as injected when only a minimal marker fits", () => {
    const result = contextPackToPromptWithReport(basePack, 1)
    expect(result.prompt.length).toBeLessThanOrEqual(4)
    expect(result.items.every((item) => item.status === "not-injected")).toBe(true)
  })

  it("reports a missing chapter goal when the prompt has no goal or outline", () => {
    const result = contextPackToPromptWithReport({ ...basePack, chapterGoal: "", outline: "" })
    expect(result.taskGoalMissing).toBe(true)
    expect(result.missing).toContain("当前章节目标/章纲")
  })

  it("accepts a character budget using character units", () => {
    const characterBudget = 40
    const result = buildContextPromptForBudget(basePack, characterBudget)
    expect(result.prompt.length).toBeLessThanOrEqual(characterBudget)
    expect(result.items.some((item) => item.status === "not-injected")).toBe(true)
  })

  it("keeps the first occurrence of lines duplicated across sections（阶段3 去重C）", () => {
    const pack: ContextPack = {
      ...basePack,
      characterStates: "主角受伤。\n第二日清晨状态更新。",
      timeline: "第二日清晨状态更新。\n夜巡开始。",
    }
    const prompt = contextPackToPrompt(pack)
    // 「当前人物状态」（优先级 8）先于「时间线」（优先级 11），重复行保留前者
    expect(prompt.match(/第二日清晨状态更新。/g)?.length).toBe(1)
    expect(prompt).toContain("夜巡开始。")
  })
})

describe("去重A：指令区瘦身（2026-11-09 阶段3）", () => {
  it("excerptForDirective：≤100 字原样、超长截断加省略号、空白折叠", () => {
    expect(excerptForDirective("短指令")).toBe("短指令")
    expect(excerptForDirective("规".repeat(300))).toBe(`${"规".repeat(100)}……`)
    expect(excerptForDirective("a  b\n c")).toBe("a b c")
  })

  it("buildMustAvoid 不再全文复制正史规则，只保留 ≤100 字摘录", () => {
    const rules = "规".repeat(300)
    const result = buildMustAvoid(rules, "", "", "")
    expect(result).toContain(`${"规".repeat(100)}……`)
    expect(result).not.toContain(rules)
  })

  it("buildMustDo / buildNextChapterAdvice 对章目标与前章结尾摘录化", () => {
    const goal = "目标".repeat(120)
    const ending = "结尾".repeat(80)
    const mustDo = buildMustDo(goal, ending, "未回收：红色印记")
    expect(mustDo).not.toContain(goal)
    expect(mustDo).not.toContain(ending)
    expect(mustDo).toContain("……")
    const advice = buildNextChapterAdvice({
      chapterGoal: goal,
      recentSummaries: ["上一章：发现账册被调包。"],
      previousChapterEnding: ending,
      foreshadowingStates: "未回收：红色印记",
      timeline: "第二日清晨。",
      searchResults: "旧宅曾经翻修。",
    })
    expect(advice).not.toContain(goal)
    expect(advice).not.toContain(ending)
  })
})

describe("去重B：降级通道按行补缺（2026-11-09 阶段3）", () => {
  it("主通道非空：降级只追加主通道没有的行", () => {
    expect(
      mergeNonDuplicateLines("第3章：陆衡受伤。\n第3章：获得线索。", "第3章：陆衡受伤。\nwiki补充：旧宅钥匙。"),
    ).toBe("第3章：陆衡受伤。\n第3章：获得线索。\n\nwiki补充：旧宅钥匙。")
  })

  it("主通道为空 → 全量降级；降级为空 → 主通道；完全重复 → 仅主通道；容忍 undefined", () => {
    expect(mergeNonDuplicateLines("", "fallback")).toBe("fallback")
    expect(mergeNonDuplicateLines("primary", "")).toBe("primary")
    expect(mergeNonDuplicateLines("相同行", "相同行")).toBe("相同行")
    expect(mergeNonDuplicateLines(undefined, "fallback")).toBe("fallback")
    expect(mergeNonDuplicateLines("primary", undefined)).toBe("primary")
  })
})

describe("去重C：dedupeLinesKeepFirst（2026-11-09 阶段3）", () => {
  it("重复行只保留首次出现；空行与分隔线原样保留", () => {
    const seen = new Set<string>()
    const output = dedupeLinesKeepFirst("甲行\n---\n乙行\n甲行\n\n---\n丙行", seen)
    expect(output.split("\n")).toEqual(["甲行", "---", "乙行", "", "---", "丙行"])
  })
})

describe("parseChapterRange（阶段3 B1）", () => {
  it("标题区解析：约第X—Y章 / 第X-Y章 / 第X至第Y章 / 中文数字区间", () => {
    expect(parseChapterRange("### 第一幕：渗漏之夜（约第1—9章）\n\n正文")).toEqual({ start: 1, end: 9 })
    expect(parseChapterRange("第七幕：城陬失序（约第65—75章）")).toEqual({ start: 65, end: 75 })
    expect(parseChapterRange("## 第一卷：孤城验尸人（第1-24章）")).toEqual({ start: 1, end: 24 })
    expect(parseChapterRange("第10章至第19章 安排")).toEqual({ start: 10, end: 19 })
    expect(parseChapterRange("第六十五章至第七十五章")).toEqual({ start: 65, end: 75 })
  })

  it("标题无区间时回退正文前 500 字解析", () => {
    const body = `${"铺垫描述。".repeat(20)}\n（约第30—40章）\n更多。`
    expect(parseChapterRange(`# 第一幕\n\n${body}`)).toEqual({ start: 30, end: 40 })
  })

  it("无区间返回 null；frontmatter 不干扰解析", () => {
    expect(parseChapterRange("### 第一幕：渗漏之夜\n\n本幕剧情。")).toBeNull()
    expect(parseChapterRange("")).toBeNull()
    expect(parseChapterRange("---\ntitle: \"第一幕\"\n---\n\n# 第一幕：夜巡（约第5—9章）\n正文")).toEqual({ start: 5, end: 9 })
  })
})

describe("幕/卷定位（阶段3 B2/B3）", () => {
  it("describeActPosition：幕内位置提示 k/n 与前中后段", () => {
    expect(describeActPosition(2, { start: 1, end: 9 })).toBe("本章约为该幕第 2/9 章（幕内前段）")
    expect(describeActPosition(5, { start: 1, end: 9 })).toBe("本章约为该幕第 5/9 章（幕内中段）")
    expect(describeActPosition(8, { start: 1, end: 9 })).toBe("本章约为该幕第 8/9 章（幕内后段）")
  })

  // 《敛骨人》式多卷文档：幕区间按卷重新计数，跨卷同号
  const actFiles = [
    { name: "第一卷·第一幕：渗漏之夜（约第1—9章）.md", content: "# 第一卷·第一幕：渗漏之夜（约第1—9章）\n本幕剧情。" },
    { name: "第一卷·第七幕：城陬失序（约第65—75章）.md", content: "# 第一卷·第七幕：城陬失序（约第65—75章）\n本幕剧情。" },
    { name: "第二卷·第一幕：路引与新身份（约第1—10章）.md", content: "# 第二卷·第一幕：路引与新身份（约第1—10章）\n本幕剧情。" },
    { name: "第二卷·第七幕：无主火种（约第74—85章）.md", content: "# 第二卷·第七幕：无主火种（约第74—85章）\n本幕剧情。" },
  ]

  it("findActForChapter：已知当前卷号时用「章号 − 前卷规划章数」的卷内号定位（全书连续写作）", () => {
    const hit = findActForChapter(actFiles, 80, 2)
    expect(hit?.name).toContain("第二卷·第一幕")
    expect(hit?.range).toEqual({ start: 1, end: 10 })
  })

  it("findActForChapter：已知当前卷号且章号本身即卷内号（按卷内编号写作）", () => {
    expect(findActForChapter(actFiles, 5, 2)?.name).toContain("第二卷·第一幕")
    expect(findActForChapter(actFiles, 70, 1)?.name).toContain("第一卷·第七幕")
  })

  it("findActForChapter：未知卷号时跨卷同号取最小卷（全书连续写作前段）", () => {
    expect(findActForChapter(actFiles, 5)?.name).toContain("第一卷·第一幕")
    expect(findActForChapter(actFiles, 80)?.name).toContain("第二卷·第七幕")
  })

  it("findActForChapter：章号超出所有幕区间 → null（降级链兜底，不报错）", () => {
    expect(findActForChapter(actFiles, 200)).toBeNull()
    expect(findActForChapter(actFiles, 200, 2)).toBeNull()
  })

  it("findActForChapter：无区间幕不参与精准匹配", () => {
    expect(findActForChapter([{ name: "第一幕.md", content: "# 第一幕\n无区间描述。" }], 5)).toBeNull()
  })

  const volumeFiles = [
    { name: "第一卷·卷定位.md", content: "# 第一卷·卷定位\n本卷规划（第1—75章）。" },
    { name: "第二卷·卷定位.md", content: "# 第二卷·卷定位\n本卷规划。" },
  ]

  it("findVolumeOutlineForChapter：已知卷号取该卷卷定位；未知卷号按区间唯一命中；都不行 → null", () => {
    expect(findVolumeOutlineForChapter(volumeFiles, 80, 2)?.name).toContain("第二卷")
    expect(findVolumeOutlineForChapter(volumeFiles, 50)?.name).toContain("第一卷")
    expect(findVolumeOutlineForChapter(volumeFiles, 80)).toBeNull()
  })
})

describe("scoreOutlineFileRelevance（阶段3 D4：相关性排序）", () => {
  const scope = {
    characters: new Set(["陆衡"]),
    locations: new Set(["白烬城"]),
    organizations: new Set<string>(),
    items: new Set<string>(),
    powers: new Set(["敛骨术"]),
    isEmpty: () => false,
    has: () => true,
  } as EntityScope

  it("本章实体命中得分高于任务词命中", () => {
    const entityHit = scoreOutlineFileRelevance("白烬城的敛骨术体系由陆衡一脉传承。", scope)
    const taskHit = scoreOutlineFileRelevance("夜巡时用到的普通道具清单。", undefined, "白烬城 夜巡")
    expect(entityHit).toBeGreaterThan(0)
    expect(taskHit).toBeGreaterThan(0)
    expect(entityHit).toBeGreaterThan(taskHit)
  })

  it("无命中得分为 0", () => {
    expect(scoreOutlineFileRelevance("完全无关的内容。", scope, "毫不相干")).toBe(0)
  })
})
