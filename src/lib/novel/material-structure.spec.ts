import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  buildItemsFromUnits,
  getUnitBody,
  heuristicTargetType,
  mergeStructurePlans,
  normalizeCustomCategoryName,
  parseCustomTargetType,
  parseStructurePlan,
  parseStructureUnits,
  planStructureBatches,
  PLAN_BATCH_CHAR_BUDGET,
  renderUnits,
  shouldRetryPlanBatch,
  unitsTileDocument,
  type StructurePlanResult,
  type StructureUnit,
} from "./material-structure"

/**
 * 结构计划管线单元测试：
 * 1. 本地结构解析必须满足覆盖不变式——单元按序无缝平铺原文，
 *    renderUnits(content, units) === content 逐字一致（含 CRLF、围栏、无标题文档）。
 * 2. 计划分批装填：每批 ≤ 28000 字符、单元完整正文入批（零预览零盲猜）、批间不重叠且并集覆盖；
 *    解析只采纳批内合法 id/targetType，缺漏一律启发式兜底（内容不丢）。
 * 3. 条目内容按单元区间从原文逐字提取，与模型输出无关。
 */

const REAL_DOC_PATH = "G:/书籍小说等文档/《敛骨人》/《敛骨人》完整世界观设定.md"

function sampleDoc(): string {
  return [
    "开篇引言：本书围绕敛骨师展开。",
    "",
    "# 《敛骨人》世界观",
    "",
    "总述段落。",
    "",
    "## 第一节：魂骨品阶",
    "",
    "魂骨分为九品。",
    "",
    "## 第二节：行会权限",
    "",
    "行会权限包括验骨、封骨、敛骨三类。",
    "",
    "### 子节：品阶晋升",
    "",
    "晋升规则：以魂养骨。",
  ].join("\n")
}

describe("parseStructureUnits 结构解析与覆盖不变式", () => {
  it("标题/前言/层级解析正确，单元按序编号", () => {
    const units = parseStructureUnits(sampleDoc())
    expect(units.map((u) => u.id)).toEqual(["u1", "u2", "u3", "u4", "u5"])
    expect(units.map((u) => u.level)).toEqual([0, 1, 2, 2, 3])
    expect(units[0]?.title).toBe("开篇引言：本书围绕敛骨师展开。")
    expect(units[1]?.title).toBe("《敛骨人》世界观")
    expect(units[2]?.title).toBe("第一节：魂骨品阶")
    expect(units[4]?.title).toBe("子节：品阶晋升")
  })

  it("标题层级路径：祖先标题按层级连接，自身不入路径，前言/顶层为空", () => {
    const units = parseStructureUnits(sampleDoc())
    expect(units[0]?.headingPath).toBe("")
    expect(units[1]?.headingPath).toBe("")
    expect(units[2]?.headingPath).toBe("《敛骨人》世界观")
    expect(units[3]?.headingPath).toBe("《敛骨人》世界观")
    expect(units[4]?.headingPath).toBe("《敛骨人》世界观 · 第二节：行会权限")
  })

  it("覆盖不变式：平铺无缝 + 重组逐字一致（LF）", () => {
    const content = sampleDoc()
    const units = parseStructureUnits(content)
    expect(unitsTileDocument(units, content)).toBe(true)
    expect(renderUnits(content, units)).toBe(content)
  })

  it("覆盖不变式：CRLF 文档重组逐字一致", () => {
    const content = "前言一段。\r\n\r\n# 标题\r\n\r\n正文内容。\r\n## 小节\r\n更多正文。\r\n"
    const units = parseStructureUnits(content)
    expect(units.length).toBeGreaterThanOrEqual(3)
    expect(unitsTileDocument(units, content)).toBe(true)
    expect(renderUnits(content, units)).toBe(content)
  })

  it("无标题文档 → 单个前言单元，覆盖全文", () => {
    const content = "只有一段没有标题的文字，也要完整保留。"
    const units = parseStructureUnits(content)
    expect(units).toHaveLength(1)
    expect(units[0]?.level).toBe(0)
    expect(getUnitBody(content, units[0] as StructureUnit).trim()).toBe(content)
    expect(renderUnits(content, units)).toBe(content)
  })

  it("围栏代码块内的 # 行不切分单元", () => {
    const content = [
      "# 配置说明",
      "",
      "```text",
      "# 这不是标题",
      "## 也不是",
      "```",
      "",
      "## 真正的第二节",
      "",
      "内容。",
    ].join("\n")
    const units = parseStructureUnits(content)
    expect(units.map((u) => u.title)).toEqual(["配置说明", "真正的第二节"])
    expect(unitsTileDocument(units, content)).toBe(true)
    expect(renderUnits(content, units)).toBe(content)
  })

  it("行内 # 与行中文字不影响切分；行尾 # 被剥掉", () => {
    const content = "正文里带 # 井号不算标题。\n\n## 真标题 ##\n\n内容。"
    const units = parseStructureUnits(content)
    expect(units.map((u) => u.title)).toEqual(["正文里带 # 井号不算标题。", "真标题"])
  })

  it("文末空标题单元保留在结构里但正文为空", () => {
    const content = "## 有内容\n\n正文。\n\n## 空尾节"
    const units = parseStructureUnits(content)
    expect(units).toHaveLength(2)
    expect(getUnitBody(content, units[1] as StructureUnit).trim()).toBe("")
  })
})

describe("真实《敛骨人》世界观设定文档（存在时）", () => {
  const docExists = existsSync(REAL_DOC_PATH)

  it("结构解析全覆盖且重组逐字节一致", () => {
    if (!docExists) {
      console.warn(`[material-structure.spec] 跳过真实文档校验：未找到 ${REAL_DOC_PATH}`)
      return
    }
    const content = readFileSync(REAL_DOC_PATH, "utf-8")
    const units = parseStructureUnits(content)
    expect(units.length).toBeGreaterThanOrEqual(20)
    expect(unitsTileDocument(units, content)).toBe(true)
    expect(renderUnits(content, units)).toBe(content)
    for (const unit of units) {
      if (getUnitBody(content, unit).trim()) {
        expect(unit.title.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it("分批计划：批并集覆盖全部单元，每批不超预算且共享指令头", () => {
    if (!docExists) return
    const content = readFileSync(REAL_DOC_PATH, "utf-8")
    const units = parseStructureUnits(content)
    const batches = planStructureBatches("《敛骨人》完整世界观设定", units, content)
    // 49976 字符 / 28000 批预算 → 必然多批
    expect(batches.length).toBeGreaterThanOrEqual(2)
    // 批间不重叠，并集覆盖全部单元
    const allIds = batches.flatMap((batch) => batch.units.map((unit) => unit.id))
    expect(new Set(allIds)).toEqual(new Set(units.map((u) => u.id)))
    for (const batch of batches) {
      // 每批提示词数学保证 ≤ 批预算（防超大输入触发通道空流）
      expect(batch.prompt.length).toBeLessThanOrEqual(PLAN_BATCH_CHAR_BUDGET)
      expect(batch.prompt).toContain(`第 ${batch.index}/${batch.total} 批`)
      expect(batch.prompt).toContain("【全文档顶层结构速览】")
      // 单元完整正文入批（零预览零盲猜）：短正文逐字出现
      for (const unit of batch.units) {
        const body = getUnitBody(content, unit).replace(/\r/g, "").trim()
        if (body.length > 0 && body.length < 500) {
          expect(batch.prompt).toContain(body)
        }
      }
    }
    // 跨批判法一致性：指令头 + 顶层速览（清单标题之前的部分）各批完全相同
    const prefixes = batches.map((batch) => batch.prompt.slice(0, batch.prompt.indexOf("【本批结构单元清单】")))
    for (const prefix of prefixes) {
      expect(prefix).toBe(prefixes[0])
    }
  })

  it("关键单元启发式分类回归（2026-11-09 阶段3：幕→幕级大纲、卷定位→分卷、主线支线→总纲、城市子节→地点）", () => {
    if (!docExists) return
    const content = readFileSync(REAL_DOC_PATH, "utf-8")
    const units = parseStructureUnits(content)
    const fileName = "《敛骨人》完整世界观设定.md"
    const classify = (unit: StructureUnit) => heuristicTargetType(unit.title, getUnitBody(content, unit), fileName, unit.headingPath)
    const titles = units.map((unit) => unit.title)

    // 城市子节：内城/敛骨房的祖先路径含「城市布局」→ location
    for (const name of ["内城", "敛骨房", "工坊区", "下层住区"]) {
      const unit = units.find((candidate) => candidate.title === name)
      if (unit) expect(classify(unit), `「${name}」应归 location`).toBe("location")
    }
    // 幕结构标题 → act_outline（2026-11-09 阶段3：幕与分卷分流；《敛骨人》全书 5 卷 × 7 幕 = 35 幕）
    const actUnits = units.filter((unit) => /第\s*[一二三四五六七八九十百\d]+\s*幕/.test(unit.title))
    if (actUnits.length > 0) {
      expect(actUnits.length).toBeGreaterThanOrEqual(30)
      for (const unit of actUnits) expect(classify(unit), `「${unit.title}」应归 act_outline`).toBe("act_outline")
    }
    // 卷定位标题 → volume_outline（每卷一个「卷定位」单元）
    const volumeUnits = units.filter((unit) => /卷定位|分卷/.test(unit.title))
    if (volumeUnits.length > 0) {
      for (const unit of volumeUnits) expect(classify(unit), `「${unit.title}」应归 volume_outline`).toBe("volume_outline")
    }
    // 主线/支线剧情线标题 → story_outline
    const lineUnits = units.filter((unit) => /主线\s*[一二三四五六七八九十\d]|支线\s*[a-z\d]/i.test(unit.title))
    if (lineUnits.length > 0) {
      for (const unit of lineUnits) expect(classify(unit), `「${unit.title}」应归 story_outline`).toBe("story_outline")
    }
    // 创作准则类子节不再被正文单宽词拖走：B. 原创故事机制 / E. 终局真相 → unknown
    for (const prefix of ["B.", "E."]) {
      const unit = units.find((candidate) => candidate.title.startsWith(prefix))
      if (unit) expect(classify(unit), `「${unit.title}」应为 unknown`).toBe("unknown")
    }
    // 全文不得有任何单元落入 project_soul（灵魂分组保持为空的启发式侧保证）
    for (const unit of units) {
      expect(classify(unit), `「${unit.title}」不应入 project_soul`).not.toBe("project_soul")
    }
    expect(titles.length).toBeGreaterThan(0)
  })
})

describe("planStructureBatches 分批提示词构成", () => {
  it("单批文档：包含归类要点、归纳命名、路径上下文与完整正文", () => {
    const content = sampleDoc()
    const units = parseStructureUnits(content)
    const batches = planStructureBatches("设定.md", units, content)
    expect(batches).toHaveLength(1)
    const prompt = batches[0]?.prompt ?? ""
    expect(prompt).toContain("【归类判断要点】")
    expect(prompt).toContain("允许归纳命名")
    expect(prompt).toContain("路径：《敛骨人》世界观 > 第一节：魂骨品阶")
    expect(prompt).toContain("路径：（顶层）")
    expect(prompt).toContain("第 1/1 批")
    // 完整正文入批（零预览零盲猜）
    expect(prompt).toContain("魂骨分为九品。")
    expect(prompt).toContain("行会权限包括验骨、封骨、敛骨三类。")
    expect(prompt).toContain("晋升规则：以魂养骨。")
    // 项目灵魂误判修正（2026-11-08 最小删改）：提示词不含任何「X → project_soul」诱导映射
    // （白名单行的「/ project_soul（项目灵魂）」分隔格式不命中；映射只删不加，最大程度贴近 1945 验收版行为）
    expect(prompt).not.toContain("→ project_soul")
  })

  it("多批装填：装满即封批，批间不重叠且全覆盖，全部提示词 ≤ 批预算", () => {
    const body = "该节正文内容。".repeat(100) // 每单元约 700 字
    const content = Array.from({ length: 100 }, (_, i) => `# 节${i}\n\n${body}\n`).join("\n")
    const units = parseStructureUnits(content)
    const batches = planStructureBatches("x.md", units, content)
    expect(batches.length).toBeGreaterThanOrEqual(2)
    const ids = batches.flatMap((batch) => batch.units.map((unit) => unit.id))
    expect(new Set(ids).size).toBe(units.length)
    for (const batch of batches) {
      expect(batch.prompt.length).toBeLessThanOrEqual(PLAN_BATCH_CHAR_BUDGET)
      expect(batch.prompt).toContain(`第 ${batch.index}/${batch.total} 批`)
      for (const unit of batch.units) {
        expect(batch.prompt).toContain(`${unit.id} [L1]`)
        expect(batch.prompt).toContain(body)
      }
    }
  })

  it("巨型单元独占一批，正文截断并注明，标题与路径完整保留", () => {
    const giantBody = "骨".repeat(40000)
    const content = `# 巨型设定节\n\n${giantBody}\n\n# 小节\n\n小正文。`
    const units = parseStructureUnits(content)
    const batches = planStructureBatches("giant.md", units, content)
    expect(batches.length).toBeGreaterThanOrEqual(2)
    // 巨型单元独占一批：正文按预算截断，标题与正文头部仍在
    const giantBatch = batches.find((batch) => batch.units[0]?.id === "u1")
    expect(giantBatch?.units).toHaveLength(1)
    expect(giantBatch?.prompt).toContain("已截断")
    expect(giantBatch?.prompt).not.toContain(giantBody)
    expect(giantBatch?.prompt).toContain("巨型设定节")
    expect(giantBatch?.prompt).toContain("骨".repeat(2000))
    // 后续单元完整入批
    const lastBatch = batches[batches.length - 1]!
    expect(lastBatch.prompt).toContain("小正文。")
  })

  it("空正文单元标注（无正文）", () => {
    const content = "## 有内容\n\n正文。\n\n## 空尾节"
    const units = parseStructureUnits(content)
    const batches = planStructureBatches("t.md", units, content)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.prompt).toContain("｜正文：（无正文）")
  })
})

describe("mergeStructurePlans 跨批合并", () => {
  const content = sampleDoc()
  const units = parseStructureUnits(content)

  it("批间 assignments 并表，计数累加，各批兜底合并后仍全覆盖", () => {
    const planA = parseStructurePlan(JSON.stringify([
      { id: "u1", targetType: "story_outline", title: "引言" },
      { id: "u2", targetType: "project_soul", title: "总纲" },
    ]), units.slice(0, 2), content, "x.md")
    const planB = parseStructurePlan(JSON.stringify([
      { id: "u3", targetType: "power_system", title: "品阶" },
    ]), units.slice(2), content, "x.md")
    const merged = mergeStructurePlans([planA, planB])
    expect(merged.parseOk).toBe(true)
    expect(merged.plannedCount).toBe(3)
    expect(merged.assignments.get("u1")?.title).toBe("引言")
    expect(merged.assignments.get("u3")?.targetType).toBe("power_system")
    // 缺漏单元（u4、u5）在各自批次内兜底，合并后全覆盖
    expect(merged.assignments.get("u4")?.source).toBe("heuristic")
    expect(merged.assignments.get("u5")?.source).toBe("heuristic")
    expect(merged.assignments.size).toBe(units.length)
  })

  it("全部批次不可解析 → parseOk=false，仍全覆盖兜底", () => {
    const planA = parseStructurePlan("无法输出 JSON。", units.slice(0, 2), content, "x.md")
    const planB = parseStructurePlan("", units.slice(2), content, "x.md")
    const merged = mergeStructurePlans([planA, planB])
    expect(merged.parseOk).toBe(false)
    expect(merged.plannedCount).toBe(0)
    expect(merged.fallbackCount).toBe(units.length)
    expect(merged.assignments.size).toBe(units.length)
  })
})

describe("parseStructurePlan 计划解析与兜底", () => {
  const content = sampleDoc()
  const units = parseStructureUnits(content)
  const fileName = "敛骨人世界观设定.md"

  it("合法计划全量采纳：plannedCount == 单元数，零兜底", () => {
    const plan = [
      { id: "u1", targetType: "story_outline", title: "开篇引言" },
      { id: "u2", targetType: "project_soul", title: "世界观总纲" },
      { id: "u3", targetType: "power_system", title: "魂骨品阶" },
      { id: "u4", targetType: "organization", title: "行会权限" },
      { id: "u5", targetType: "power_system", title: "品阶晋升" },
    ]
    const result = parseStructurePlan(JSON.stringify(plan), units, content, fileName)
    expect(result.parseOk).toBe(true)
    expect(result.plannedCount).toBe(5)
    expect(result.fallbackCount).toBe(0)
    expect(result.assignments.get("u3")?.targetType).toBe("power_system")
    expect(result.assignments.get("u3")?.title).toBe("魂骨品阶")
    expect(result.assignments.get("u3")?.source).toBe("model")
  })

  it("markdown 围栏与前后杂质可解析；{items:[...]} 包装可解析", () => {
    const plan = JSON.stringify([{ id: "u2", targetType: "project_soul", title: "总纲" }])
    const fenced = `好的，计划如下：\n\n\`\`\`json\n${plan}\n\`\`\`\n\n请查收。`
    const fencedResult = parseStructurePlan(fenced, units, content, fileName)
    expect(fencedResult.parseOk).toBe(true)
    expect(fencedResult.assignments.get("u2")?.targetType).toBe("project_soul")

    const wrapped = JSON.stringify({ items: [{ id: "u3", targetType: "power_system", title: "品阶" }] })
    const wrappedResult = parseStructurePlan(wrapped, units, content, fileName)
    expect(wrappedResult.parseOk).toBe(true)
    expect(wrappedResult.assignments.get("u3")?.targetType).toBe("power_system")
  })

  it("非法 targetType / 未知 id / 重复 id：无效项忽略，缺漏单元启发式兜底", () => {
    const plan = [
      { id: "u2", targetType: "magic_system", title: "无效分类" },
      { id: "u3", targetType: "power_system", title: "品阶" },
      { id: "uX", targetType: "organization", title: "不存在的单元" },
      { id: "u4", targetType: "organization", title: "第一" },
      { id: "u4", targetType: "location", title: "第二" },
    ]
    const result = parseStructurePlan(JSON.stringify(plan), units, content, fileName)
    expect(result.plannedCount).toBe(2)
    // u1、u2、u5 缺漏或无效 → 兜底
    expect(result.fallbackCount).toBe(3)
    expect(result.assignments.get("u4")?.title).toBe("第一")
    expect(result.assignments.get("u2")?.targetType).not.toBe("magic_system")
  })

  it("计划完全不可解析（纯文本）→ parseOk=false，全部单元兜底覆盖", () => {
    const result = parseStructurePlan("抱歉，我无法输出 JSON。", units, content, fileName)
    expect(result.parseOk).toBe(false)
    expect(result.plannedCount).toBe(0)
    expect(result.fallbackCount).toBe(units.length)
    expect(result.assignments.size).toBe(units.length)
    // 每个单元都有合法 targetType（启发式），分类结果在白名单内
    for (const assignment of result.assignments.values()) {
      expect(typeof assignment.targetType).toBe("string")
      expect(assignment.targetType.length).toBeGreaterThan(0)
    }
  })

  it("截断的 JSON 数组 → 括号扫描抢救出前面的完整对象", () => {
    const truncated = '[{"id":"u1","targetType":"organization","title":"甲"},\n{"id":"u2","targetType":"po'
    const result = parseStructurePlan(truncated, units, content, fileName)
    expect(result.parseOk).toBe(true)
    expect(result.assignments.get("u1")?.targetType).toBe("organization")
    expect(result.assignments.get("u1")?.title).toBe("甲")
  })

  it("兜底赋值补齐全部缺漏单元，id 与单元一一对应", () => {
    const plan = JSON.stringify([{ id: "u3", targetType: "power_system", title: "品阶" }])
    const result = parseStructurePlan(plan, units, content, fileName)
    for (const unit of units) {
      expect(result.assignments.has(unit.id)).toBe(true)
      expect(result.assignments.get(unit.id)?.source).toBe(unit.id === "u3" ? "model" : "heuristic")
    }
  })
})

describe("buildItemsFromUnits 逐字组装", () => {
  const content = sampleDoc()
  const units = parseStructureUnits(content)
  const sourcePath = "D:\\小说项目\\设定.md"
  const sourceName = "设定.md"

  function planWith(entries: Array<Record<string, unknown>>) {
    return parseStructurePlan(JSON.stringify(entries), units, content, sourceName)
  }

  it("内容保真：条目 content 与原文对应节正文逐字一致", () => {
    const plan = planWith([
      { id: "u3", targetType: "power_system", title: "魂骨品阶" },
    ])
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    const target = items.find((item) => item.title === "魂骨品阶")
    expect(target).toBeDefined()
    expect(target?.content).toBe("魂骨分为九品。")
    expect(target?.sources).toEqual([sourceName])
    expect(target?.sourcePath).toBe(sourcePath)
    expect(target?.classify_source).toBe("ai")
  })

  it("分类字段映射：organization → 组织势力设定/organizations/outline", () => {
    const plan = planWith([{ id: "u4", targetType: "organization", title: "行会权限" }])
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    const target = items.find((item) => item.title === "行会权限")
    expect(target?.type).toBe("outline")
    expect(target?.outline_folder).toBe("组织势力设定")
    expect(target?.outline_category).toBe("organizations")
    expect(target?.outline_type).toBeNull()
  })

  it("project_soul → type=project_soul、folder=项目灵魂", () => {
    const plan = planWith([{ id: "u2", targetType: "project_soul", title: "总纲" }])
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    const target = items.find((item) => item.title === "总纲")
    expect(target?.type).toBe("project_soul")
    expect(target?.outline_folder).toBe("项目灵魂")
  })

  it("chapter_outline：计划 chapter_number 优先，缺省从标题解析", () => {
    const plan = planWith([
      { id: "u3", targetType: "chapter_outline", title: "第7章 品阶", chapter_number: 7 },
      { id: "u4", targetType: "chapter_outline", title: "第12章 行会" },
    ])
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    expect(items.find((item) => item.title === "第7章 品阶")?.chapter_number).toBe(7)
    expect(items.find((item) => item.title === "第12章 行会")?.chapter_number).toBe(12)
    expect(items.find((item) => item.title === "第7章 品阶")?.outline_folder).toBe("章节细纲")
  })

  it("character_soul：character_name 缺省从标题推导", () => {
    const plan = planWith([{ id: "u3", targetType: "character_soul", title: "林惊羽的灵魂" }])
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    const target = items.find((item) => item.title === "林惊羽的灵魂")
    expect(target?.character_name).toBe("林惊羽")
    expect(target?.outline_folder).toBe("角色灵魂")
  })

  it("计划未覆盖的单元：启发式分类 + 单元标题兜底，内容不丢", () => {
    const plan = planWith([]) // 空计划 → 全部兜底
    const items = buildItemsFromUnits(sourcePath, sourceName, content, units, plan)
    // 全部非空正文单元都产出条目
    const nonEmptyUnits = units.filter((unit) => getUnitBody(content, unit).trim())
    expect(items).toHaveLength(nonEmptyUnits.length)
    for (const item of items) {
      expect(item.content.length).toBeGreaterThan(0)
      expect(item.title.length).toBeGreaterThan(0)
      expect(item.classify_source).toBe("heuristic")
    }
  })

  it("空正文单元不产出条目", () => {
    const trimmedContent = "## 有内容\n\n正文。\n\n## 空尾节"
    const trimmedUnits = parseStructureUnits(trimmedContent)
    const plan = parseStructurePlan("[]", trimmedUnits, trimmedContent, sourceName)
    const items = buildItemsFromUnits(sourcePath, sourceName, trimmedContent, trimmedUnits, plan)
    expect(items).toHaveLength(1)
    expect(items[0]?.title).toBe("有内容")
  })

  it("「目录」单元（正文全是条目行）不产出条目（2026-11-08 阶段1）", () => {
    const tocContent = [
      "# 目录",
      "- 第一卷 骨来",
      "- 第二卷 敛骨",
      "- 第三卷 终局",
      "",
      "# 第一章 骨来",
      "",
      "正文开始。",
    ].join("\n")
    const tocUnits = parseStructureUnits(tocContent)
    const plan = parseStructurePlan("[]", tocUnits, tocContent, sourceName)
    const items = buildItemsFromUnits(sourcePath, sourceName, tocContent, tocUnits, plan)
    expect(items.map((item) => item.title)).toEqual(["第一章 骨来"])
  })

  it("标题为目录但正文是完整段落 → 正常产出（防误杀）", () => {
    const proseContent = [
      "# 目录",
      "",
      "本目录记录了全书三卷的编排思路。第一卷从骨来镇讲起，第二卷进入白烬城。",
      "",
      "# 第一章 骨来",
      "",
      "正文开始。",
    ].join("\n")
    const proseUnits = parseStructureUnits(proseContent)
    const plan = parseStructurePlan("[]", proseUnits, proseContent, sourceName)
    const items = buildItemsFromUnits(sourcePath, sourceName, proseContent, proseUnits, plan)
    expect(items.map((item) => item.title)).toEqual(["目录", "第一章 骨来"])
  })
})

describe("act_outline/volume_outline 条目组装（2026-11-09 阶段3）", () => {
  const volDoc = [
    "# 第一卷：孤城验尸人",
    "",
    "## 卷定位",
    "",
    "本卷从骨来镇讲起。",
    "",
    "## 第一幕：渗漏之夜（约第1—9章）",
    "",
    "本幕剧情。",
  ].join("\n")
  const volUnits = parseStructureUnits(volDoc)

  it("字段映射：volume_outline → 分卷大纲/volume/volume-outline；act_outline → 幕级大纲/act/act-outline", () => {
    const plan = parseStructurePlan(JSON.stringify([
      { id: "u2", targetType: "volume_outline", title: "卷定位" },
      { id: "u3", targetType: "act_outline", title: "第一幕：渗漏之夜（约第1—9章）" },
    ]), volUnits, volDoc, "doc.md")
    const items = buildItemsFromUnits("D:\\p\\v.md", "v.md", volDoc, volUnits, plan)
    const volumeItem = items.find((item) => item.title === "第一卷·卷定位")
    expect(volumeItem?.targetType).toBe("volume_outline")
    expect(volumeItem?.outline_folder).toBe("分卷大纲")
    expect(volumeItem?.outline_category).toBe("volume")
    expect(volumeItem?.outline_type).toBe("volume-outline")
    const actItem = items.find((item) => item.title === "第一卷·第一幕：渗漏之夜（约第1—9章）")
    expect(actItem?.targetType).toBe("act_outline")
    expect(actItem?.outline_folder).toBe("幕级大纲")
    expect(actItem?.outline_category).toBe("act")
    expect(actItem?.outline_type).toBe("act-outline")
  })

  it("标题缺卷号时按祖先路径补「第X卷」前缀（防跨卷同名互吞 + 写作侧按卷定位幕）", () => {
    const plan = parseStructurePlan(JSON.stringify([
      { id: "u2", targetType: "volume_outline", title: "卷定位" },
      { id: "u3", targetType: "act_outline", title: "第一幕：渗漏之夜（约第1—9章）" },
    ]), volUnits, volDoc, "doc.md")
    const items = buildItemsFromUnits("D:\\p\\v.md", "v.md", volDoc, volUnits, plan)
    expect(items.find((item) => item.targetType === "volume_outline" && item.title === "第一卷·卷定位")).toBeDefined()
    expect(items.find((item) => item.targetType === "act_outline" && item.title === "第一卷·第一幕：渗漏之夜（约第1—9章）")).toBeDefined()
  })

  it("计划提示词白名单含 act_outline 且带幕拆条防漏条款", () => {
    const batches = planStructureBatches("设定.md", volUnits, volDoc)
    const prompt = batches[0]?.prompt ?? ""
    expect(prompt).toContain("act_outline（幕级大纲）")
    expect(prompt).toContain("每个「第X幕」单元单独成条")
  })
})

describe("shouldRetryPlanBatch 批级补试判定（2026-11-08 阶段1）", () => {
  function plan(overrides: Partial<StructurePlanResult>): StructurePlanResult {
    return { assignments: new Map(), plannedCount: 0, fallbackCount: 0, parseOk: true, ...overrides }
  }

  it("计划不可解析（parseOk=false）→ 补试", () => {
    expect(shouldRetryPlanBatch(plan({ parseOk: false, fallbackCount: 10 }), 10)).toBe(true)
  })

  it("兜底数过半 → 补试；恰好一半不补试", () => {
    expect(shouldRetryPlanBatch(plan({ plannedCount: 4, fallbackCount: 6 }), 10)).toBe(true)
    expect(shouldRetryPlanBatch(plan({ plannedCount: 5, fallbackCount: 5 }), 10)).toBe(false)
  })

  it("覆盖良好或空批 → 不补试", () => {
    expect(shouldRetryPlanBatch(plan({ plannedCount: 10 }), 10)).toBe(false)
    expect(shouldRetryPlanBatch(plan({}), 0)).toBe(false)
  })
})

describe("heuristicTargetType（自 material-analyze 迁移）", () => {
  it("常见设定标题分类正确", () => {
    expect(heuristicTargetType("人物小传", "林惊羽的生平履历", "doc.md")).toBe("character_profile")
    expect(heuristicTargetType("金手指与能力体系", "升级路径", "doc.md")).toBe("power_system")
    expect(heuristicTargetType("伏笔计划", "回收点", "doc.md")).toBe("foreshadowing")
    expect(heuristicTargetType("随手记", "今天天气不错", "doc.md")).toBe("unknown")
  })

  it("世界观总纲/总述 → story_outline，绝不入 project_soul（2026-11-08 修正误判）", () => {
    // 「写了什么」的内容（世界观总述）不属于项目灵魂
    expect(heuristicTargetType("世界观总纲", "本书世界观的整体概述，魂骨体系与行会格局。", "doc.md")).toBe("story_outline")
    expect(heuristicTargetType("世界观总述", "故事发生的整体世界背景。", "doc.md")).toBe("story_outline")
    expect(heuristicTargetType("世界观总纲", "整体世界概述", "doc.md")).not.toBe("project_soul")
  })

  it("写作风格/创作理念 → project_soul（只收风格指令）", () => {
    expect(heuristicTargetType("写作风格", "本书采用冷峻克制的笔法，短句为主。", "doc.md")).toBe("project_soul")
    expect(heuristicTargetType("创作理念", "以悬疑驱动叙事，节奏张弛有度。", "doc.md")).toBe("project_soul")
  })

  it("project_soul 只看标题/路径：正文提及写作风格不构成灵魂证据", () => {
    expect(heuristicTargetType("第3章 交锋", "他模仿前辈的写作风格伪造了一份手记。", "doc.md")).not.toBe("project_soul")
  })

  it("幕结构标题 → act_outline（2026-11-09 阶段3：幕与分卷分流）", () => {
    expect(heuristicTargetType("第二幕：白烬城围城", "本幕交代围城始末。", "doc.md")).toBe("act_outline")
    expect(heuristicTargetType("第3幕 终局布局", "", "doc.md")).toBe("act_outline")
    expect(heuristicTargetType("第一卷·第七幕：城陬失序（约第65—75章）", "本幕剧情。", "doc.md")).toBe("act_outline")
    expect(heuristicTargetType("幕级大纲", "各幕概览。", "doc.md")).toBe("act_outline")
  })

  it("卷定位/分卷/第X卷标题 → volume_outline；幕的判定先于分卷", () => {
    expect(heuristicTargetType("卷定位", "第一卷规划。", "doc.md", "19. 五卷总纲与分卷剧情")).toBe("volume_outline")
    expect(heuristicTargetType("分卷大纲", "全书分五卷。", "doc.md")).toBe("volume_outline")
    expect(heuristicTargetType("第一卷：孤城验尸人", "本卷概览。", "doc.md")).toBe("volume_outline")
  })

  it("祖先路径含幕而标题无章号信号 → act；章节单元不被路径幕信号拖走；正文提及幕不触发", () => {
    expect(heuristicTargetType("幕内节奏", "铺垫与推进安排。", "doc.md", "第一卷·第七幕：城陬失序")).toBe("act_outline")
    expect(heuristicTargetType("第65章 兵临城下", "正文。", "doc.md", "第一卷·第七幕：城陬失序")).toBe("chapter_outline")
    expect(heuristicTargetType("随手记", "正文提到第七幕与第二卷的安排。", "doc.md")).toBe("unknown")
  })

  it("主线/支线剧情线标题 → story_outline，先于金手指词表生效", () => {
    // 「主线一-生存与能力线」正文含「能力升级」，但判定顺序保证先命中 story_outline
    expect(heuristicTargetType("主线一-生存与能力线", "本线围绕能力升级与生存压力展开。", "doc.md")).toBe("story_outline")
    expect(heuristicTargetType("支线A：靖安司旧案", "与主线交汇于终局。", "doc.md")).toBe("story_outline")
    expect(heuristicTargetType("支线2：旧街区债网", "", "doc.md")).toBe("story_outline")
  })

  it("headingPath 含城市/地理 → location（城市子节修复，如内城/敛骨房）", () => {
    expect(heuristicTargetType("内城", "城主府、主要道院设施、阵法总控和高阶修士居所所在。", "doc.md", "8. 城邦生态：白烬城完整设定 · 8.3 城市布局")).toBe("location")
    expect(heuristicTargetType("敛骨房", "靖安司下属的遗骸处理、登记与初步检测机构。", "doc.md", "8. 城邦生态 · 8.3 城市布局")).toBe("location")
    // 路径无信号且标题无信号时维持 unknown，不靠正文单宽词猜
    expect(heuristicTargetType("敛骨房", "靖安司下属的遗骸处理机构。", "doc.md", "")).toBe("unknown")
  })

  it("正文单宽词不再误判（2026-11-08 阶段1：《敛骨人》错分修复）", () => {
    expect(heuristicTargetType("B. 原创故事机制", "世界规则必须改变社会结构、人物动机、资源分配、能力边界和剧情发生方式。", "doc.md")).toBe("unknown")
    expect(heuristicTargetType("E. 终局真相必须重释前文", "终局不是地图扩大，而是读者对修炼、飞升、长生与自由的理解发生改变。", "doc.md")).toBe("unknown")
    expect(heuristicTargetType("1.2 类型定位", "本书定位为都市悬疑灵异小说，主角为普通人。", "doc.md")).toBe("unknown")
  })

  it("正文完整强信号词仍生效（窄词表只删单宽词）", () => {
    expect(heuristicTargetType("随手记", "本节补充人物小传：陆衡的履历。", "doc.md")).toBe("character_profile")
    expect(heuristicTargetType("随手记", " 关于地点设定见下一节。", "doc.md")).toBe("location")
  })
})

describe("writing_method 创作方法分类（2026-11-08 阶段2）", () => {
  it("篇幅规划/叙事视角/一致性检查：标题与祖先路径 → writing_method", () => {
    expect(heuristicTargetType("23. 百万字篇幅规划与章节结构", "全书约三百万字。", "doc.md")).toBe("writing_method")
    expect(heuristicTargetType("建议篇幅", "正文每卷约六十万字。", "doc.md", "23. 百万字篇幅规划与章节结构")).toBe("writing_method")
    expect(heuristicTargetType("叙事视角", "全程第三人称限制视角。", "doc.md", "24. 叙事视角、语言风格与信息控制")).toBe("writing_method")
    expect(heuristicTargetType("陆衡检查", "检查主角动机是否连续。", "doc.md", "25. 设定一致性检查与防崩规则")).toBe("writing_method")
  })

  it("正文窄词表仍生效：完整强信号词命中 → writing_method", () => {
    expect(heuristicTargetType("随手记", "本节汇总写作技巧：每章字数控制在两千字上下。", "doc.md")).toBe("writing_method")
  })

  it("写作方法单元正文引用「第X章」不被章节词表拖走（判定先于 chapter_outline）", () => {
    expect(
      heuristicTargetType("章节的最低结构", "第1章开头三段内必须抛出钩子，结尾留悬念。", "doc.md", "23. 百万字篇幅规划与章节结构"),
    ).toBe("writing_method")
  })

  it("设定/剧情内容不误入创作方法", () => {
    expect(heuristicTargetType("第12章 深夜验尸", "他推门而入，尸体已经僵硬。", "doc.md")).toBe("chapter_outline")
    expect(heuristicTargetType("B. 原创故事机制", "世界规则必须改变社会结构、人物动机、资源分配、能力边界和剧情发生方式。", "doc.md")).toBe("unknown")
    expect(heuristicTargetType("荒原风险清单", "列出荒原旅行的危险条目。", "doc.md")).toBe("unknown")
  })

  it("兜底路径永不产生 custom（受控动态分类只来自模型计划）", () => {
    const result = heuristicTargetType("随手记", "任意内容", "doc.md")
    expect(result).not.toBe("custom")
  })
})

describe("受控动态分类 custom:（2026-11-08 阶段2）", () => {
  const content = sampleDoc()
  const units = parseStructureUnits(content)
  const fileName = "敛骨人世界观设定.md"

  it("normalizeCustomCategoryName：去重复前缀/包裹符/非法字符，折叠空白并限长", () => {
    expect(normalizeCustomCategoryName("  民俗考据  ")).toBe("民俗考据")
    expect(normalizeCustomCategoryName("custom:custom:民俗考据")).toBe("民俗考据")
    expect(normalizeCustomCategoryName("“民俗考据”")).toBe("民俗考据")
    expect(normalizeCustomCategoryName("「民俗考据」")).toBe("民俗考据")
    expect(normalizeCustomCategoryName("民/俗\\考:据*谱")).toBe("民俗考据谱")
    expect(normalizeCustomCategoryName("民俗  考据")).toBe("民俗 考据")
    const longName = "这是一个特别特别特别长的自定义分类名称已经超过二十个字符了"
    expect(normalizeCustomCategoryName(longName)).toBe(longName.slice(0, 20))
    expect(normalizeCustomCategoryName("custom:")).toBe("")
    expect(normalizeCustomCategoryName("///")).toBe("")
  })

  it("parseCustomTargetType：合法名/白名单纠正/无效名/非前缀", () => {
    expect(parseCustomTargetType("story_outline")).toBeNull()
    expect(parseCustomTargetType("custom:民俗考据")).toEqual({ targetType: "custom", customCategory: "民俗考据" })
    expect(parseCustomTargetType("Custom：民俗考据")).toEqual({ targetType: "custom", customCategory: "民俗考据" })
    // custom: 后跟白名单类型名 → 纠正为该白名单类目
    expect(parseCustomTargetType("custom:organization")).toEqual({ targetType: "organization", customCategory: null })
    // 空名 / unknown / 全非法字符 → unknown（调用方走启发式兜底）
    expect(parseCustomTargetType("custom:")).toEqual({ targetType: "unknown", customCategory: null })
    expect(parseCustomTargetType("custom:unknown")).toEqual({ targetType: "unknown", customCategory: null })
    expect(parseCustomTargetType("custom:///")).toEqual({ targetType: "unknown", customCategory: null })
  })

  it("parseStructurePlan 采纳 custom 计划：targetType=custom + 规范化类目名", () => {
    const plan = JSON.stringify([{ id: "u2", targetType: "custom:民俗考据", title: "民俗志" }])
    const result = parseStructurePlan(plan, units, content, fileName)
    expect(result.plannedCount).toBe(1)
    const assignment = result.assignments.get("u2")
    expect(assignment?.targetType).toBe("custom")
    expect(assignment?.customCategory).toBe("民俗考据")
    expect(assignment?.source).toBe("model")
  })

  it("custom:白名单名 纠正为白名单类目；无效 custom 名回落启发式兜底", () => {
    const plan = JSON.stringify([
      { id: "u2", targetType: "custom:organization", title: "行会" },
      { id: "u3", targetType: "custom:", title: "空名" },
      { id: "u4", targetType: "custom:unknown", title: "未知" },
    ])
    const result = parseStructurePlan(plan, units, content, fileName)
    expect(result.assignments.get("u2")?.targetType).toBe("organization")
    expect(result.assignments.get("u2")?.customCategory).toBeNull()
    // u1、u5 本就未出现在计划中，u3、u4 无效 → 共 4 个单元启发式兜底
    expect(result.assignments.get("u3")?.source).toBe("heuristic")
    expect(result.assignments.get("u4")?.source).toBe("heuristic")
    expect(result.plannedCount).toBe(1)
    expect(result.fallbackCount).toBe(4)
  })

  it("同一自定义类目可重复使用，不占每批去重名额", () => {
    const plan = JSON.stringify([
      { id: "u2", targetType: "custom:民俗考据", title: "甲" },
      { id: "u3", targetType: "custom:民俗考据", title: "乙" },
    ])
    const result = parseStructurePlan(plan, units, content, fileName)
    expect(result.plannedCount).toBe(2)
    expect(result.assignments.get("u3")?.customCategory).toBe("民俗考据")
  })

  it("每批最多 3 个不同自定义类目，第 4 个回落启发式兜底", () => {
    const plan = JSON.stringify([
      { id: "u2", targetType: "custom:民俗考据", title: "甲" },
      { id: "u3", targetType: "custom:风物志", title: "乙" },
      { id: "u4", targetType: "custom:轶闻集", title: "丙" },
      { id: "u5", targetType: "custom:器物谱", title: "丁" },
    ])
    const result = parseStructurePlan(plan, units, content, fileName)
    expect(result.assignments.get("u2")?.customCategory).toBe("民俗考据")
    expect(result.assignments.get("u3")?.customCategory).toBe("风物志")
    expect(result.assignments.get("u4")?.customCategory).toBe("轶闻集")
    // 第 4 个不同类目被拒绝 → 该单元走启发式兜底
    expect(result.assignments.get("u5")?.source).toBe("heuristic")
    expect(result.assignments.get("u5")?.targetType).not.toBe("custom")
  })

  it("buildItemsFromUnits：custom 条目落自定义分组（outline_folder=自定义名），字段映射正确", () => {
    const plan = parseStructurePlan(JSON.stringify([{ id: "u2", targetType: "custom:民俗考据", title: "民俗志" }]), units, content, fileName)
    const items = buildItemsFromUnits("D:\\p\\s.md", "s.md", content, units, plan)
    const target = items.find((item) => item.title === "民俗志")
    expect(target?.targetType).toBe("custom")
    expect(target?.type).toBe("outline")
    expect(target?.outline_folder).toBe("民俗考据")
    expect(target?.outline_type).toBeNull()
    expect(target?.outline_category).toBeNull()
    expect(target?.custom_category).toBe("民俗考据")
    expect(target?.classify_source).toBe("ai")
  })

  it("buildItemsFromUnits：writing_method 条目落「创作方法」分组", () => {
    const plan = parseStructurePlan(JSON.stringify([{ id: "u3", targetType: "writing_method", title: "篇幅控制" }]), units, content, fileName)
    const items = buildItemsFromUnits("D:\\p\\s.md", "s.md", content, units, plan)
    const target = items.find((item) => item.title === "篇幅控制")
    expect(target?.targetType).toBe("writing_method")
    expect(target?.type).toBe("outline")
    expect(target?.outline_folder).toBe("创作方法")
    expect(target?.outline_category).toBeNull()
    expect(target?.custom_category).toBeNull()
  })

  it("buildItemsFromUnits：custom 缺自定义名（防御）→ 按 unknown 处理，不产生空分组", () => {
    const plan: StructurePlanResult = {
      assignments: new Map([
        ["u2", { targetType: "custom" as const, customCategory: "", title: null, chapterNumber: null, characterName: null, source: "model" as const }],
      ]),
      plannedCount: 1,
      fallbackCount: 0,
      parseOk: true,
    }
    const items = buildItemsFromUnits("D:\\p\\s.md", "s.md", content, units, plan)
    const target = items.find((item) => item.title === "《敛骨人》世界观")
    expect(target?.targetType).toBe("unknown")
    expect(target?.type).toBe("unknown")
    expect(target?.outline_folder).toBe("未分类导入")
    expect(target?.custom_category ?? null).toBeNull()
  })
})

describe("真实《敛骨人》创作方法单元回归（存在时，2026-11-08 阶段2）", () => {
  const docExists = existsSync(REAL_DOC_PATH)

  it("23.x 篇幅 / 24.x 叙事 / 25.x 检查全部 → writing_method（阶段1落 unknown 的收容）", () => {
    if (!docExists) return
    const content = readFileSync(REAL_DOC_PATH, "utf-8")
    const units = parseStructureUnits(content)
    const fileName = "《敛骨人》完整世界观设定.md"
    const classify = (unit: StructureUnit) => heuristicTargetType(unit.title, getUnitBody(content, unit), fileName, unit.headingPath)

    const methodUnits = units.filter(
      (unit) => /^2[345]\.\s?/.test(unit.title) || /^2[345]\.\s?/.test(unit.headingPath),
    )
    expect(methodUnits.length).toBeGreaterThan(0)
    for (const unit of methodUnits) {
      expect(classify(unit), `「${unit.title}」应归 writing_method`).toBe("writing_method")
    }

    // 全文档仍不得有任何单元落入 project_soul（灵魂分组保持为空）
    for (const unit of units) {
      expect(classify(unit), `「${unit.title}」不应入 project_soul`).not.toBe("project_soul")
    }
  })
})
