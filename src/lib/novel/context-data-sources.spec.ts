import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", () => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
}))

vi.mock("@/lib/search", async () => {
  const actual = await vi.importActual<typeof import("@/lib/search")>("@/lib/search")
  return {
    ...actual,
    searchWiki: vi.fn(),
  }
})

import { readFile, listDirectory } from "@/commands/fs"
import { searchWiki } from "@/lib/search"
import {
  characterBioDataSource,
  extractFrontmatterList,
  normalizeMetaValue,
  relatedSettingsDataSource,
  scoreSettingCandidate,
} from "./context-data-sources"

const mockedReadFile = vi.mocked(readFile)
const mockedSearchWiki = vi.mocked(searchWiki)
const mockedListDirectory = vi.mocked(listDirectory)

beforeEach(() => {
  vi.clearAllMocks()
})

describe("context data sources helpers", () => {
  it("normalizes frontmatter list values from strings and arrays", () => {
    expect(extractFrontmatterList("  宫廷, 权谋 , 夜谈 ")).toEqual(["宫廷", "权谋", "夜谈"].map(normalizeMetaValue))
    expect(extractFrontmatterList([" 主线 ", "对抗"])).toEqual(["主线", "对抗"].map(normalizeMetaValue))
    expect(extractFrontmatterList(null)).toEqual([])
  })

  it("prefers setting pages whose tags and statuses match current context", () => {
    const strongMatch = scoreSettingCandidate(
      {
        type: "setting",
        tags: ["宫廷", "权谋", "夜谈"],
        status: "active",
      },
      ["宫廷", "权谋"].map(normalizeMetaValue),
      ["active"],
    )

    const weakMatch = scoreSettingCandidate(
      {
        type: "setting",
        tags: ["江湖"],
        status: "archived",
      },
      ["宫廷", "权谋"].map(normalizeMetaValue),
      ["active"],
    )

    expect(strongMatch).toBeGreaterThan(weakMatch)
  })

  it("still gives a small baseline score to plain setting pages without metadata", () => {
    expect(scoreSettingCandidate({ type: "setting" }, [], [])).toBeGreaterThan(0)
    expect(scoreSettingCandidate({ type: "note" }, [], [])).toBe(1)
  })

  it("prefers related settings matching selected frontmatter tags and status", async () => {
    mockedSearchWiki.mockImplementation(async (_projectPath, query) => {
      if (query.includes("outline") && !query.includes("setting")) {
        return [
          { path: "/Novel/wiki/outlines/chapter-012-outline.md", title: "第12章纲", snippet: "", titleMatch: false, score: 1, images: [] }
        ]
      }
      return [
        { path: "/Novel/wiki/settings/jianghu.md", title: "江湖规则", snippet: "", titleMatch: false, score: 1, images: [] },
        { path: "/Novel/wiki/settings/palace-power.md", title: "宫廷权谋", snippet: "", titleMatch: true, score: 10, images: [] },
        { path: "/Novel/wiki/settings/night-talk.md", title: "夜谈密议", snippet: "", titleMatch: true, score: 9, images: [] },
      ]
    })

    mockedReadFile.mockImplementation(async (path) => {
      if (String(path).endsWith("palace-power.md")) {
        return "---\ntype: setting\ntags: [宫廷, 权谋]\nstatus: active\n---\n\n宫廷权谋设定"
      }
      if (String(path).endsWith("night-talk.md")) {
        return "---\ntype: setting\ntags: [宫廷, 夜谈]\nstatus: active\n---\n\n夜谈密议设定"
      }
      if (String(path).endsWith("chapter-012-outline.md")) {
        return "---\ntype: outline\nchapter_number: 12\n---\n写第12章，发生宫廷权谋争斗"
      }
      return "---\ntype: setting\ntags: [江湖]\nstatus: archived\n---\n\n江湖旧设定"
    })

    const related = await relatedSettingsDataSource.load({
      projectPath: "/Novel",
      task: "根据章纲写第12章",
      chapterNumber: 12,
      selectedFile: "/Novel/wiki/outlines/chapter-012-outline.md",
      selectedFrontmatter: {
        type: "outline",
        tags: ["宫廷", "权谋"],
        status: "active",
      },
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(related).toContain("宫廷权谋设定")
    expect(related).toContain("夜谈密议设定")
    expect(related.indexOf("宫廷权谋设定")).toBeLessThan(related.indexOf("江湖旧设定"))
  })

  it("P2-9: 人物小传按本章实体裁剪 —— 未出场人物的小传不注入", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/outlines")) {
        return [
          { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
            { name: "主角.md", path: "/Novel/wiki/outlines/人物小传/主角.md", is_dir: false },
            { name: "反派机关师.md", path: "/Novel/wiki/outlines/人物小传/反派机关师.md", is_dir: false },
          ] },
        ] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async (path) => {
      const p = String(path)
      if (p.endsWith("主角.md")) return "---\noutline_category: characters\ntitle: 主角\n---\n\n# 主角\n\n【基础信息】\n24岁，夜枭会逃奴，左肩旧伤。\n\n【性格】\n沉默寡言。"
      if (p.endsWith("反派机关师.md")) return "---\noutline_category: characters\ntitle: 反派机关师\n---\n\n# 反派机关师\n\n【基础信息】\n40岁，操纵傀儡机关。\n\n【性格】\n冷酷。"
      return ""
    })

    const scope = {
      ...createScope(["主角"]),
      isEmpty: () => false,
      has: (t: string) => t === "character",
    } as never

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第9章",
      chapterNumber: 9,
      entityScope: scope,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("主角")
    expect(bios).toContain("24岁")
    expect(bios).not.toContain("反派机关师")
  })

  it("P2-9: scope 为空时人物小传退化为加载全部", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/outlines")) {
        return [
          { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
            { name: "主角.md", path: "/Novel/wiki/outlines/人物小传/主角.md", is_dir: false },
            { name: "反派机关师.md", path: "/Novel/wiki/outlines/人物小传/反派机关师.md", is_dir: false },
          ] },
        ] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async (path) => {
      const p = String(path)
      if (p.endsWith("主角.md")) return "---\ntitle: 主角\n---\n\n# 主角\n\n【基础信息】\n24岁。\n\n【性格】\n沉默。"
      if (p.endsWith("反派机关师.md")) return "---\ntitle: 反派机关师\n---\n\n# 反派机关师\n\n【基础信息】\n40岁。\n\n【性格】\n冷酷。"
      return ""
    })

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第1章",
      chapterNumber: 1,
      entityScope: { ...createScope([]), isEmpty: () => true, has: () => false } as never,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("主角")
    expect(bios).toContain("反派机关师")
  })

  it("人物小传兼容无【基础信息】段的格式（**键值行 兜底提取）", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/outlines")) {
        return [
          { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
            { name: "主角.md", path: "/Novel/wiki/outlines/人物小传/主角.md", is_dir: false },
          ] },
        ] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async (path) => {
      if (String(path).endsWith("主角.md")) {
        return "---\noutline_category: characters\ntitle: 主角\n---\n\n# 主角\n\n**身份**：第二视角系统创始人\n\n**年龄**：33岁\n\n### 一句话标签\n\n理性而克制。"
      }
      return ""
    })

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第1章",
      chapterNumber: 1,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("主角")
    expect(bios).toContain("身份：第二视角系统创始人")
    expect(bios).toContain("33岁")
  })

  it("人物小传支持「陆衡·人物基础设定」这类描述性标题", async () => {
    mockedListDirectory.mockResolvedValue([
      { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
        { name: "陆衡·人物基础设定.md", path: "/Novel/wiki/outlines/人物小传/陆衡·人物基础设定.md", is_dir: false },
        { name: "顾观星：最终的旧秩序守门者.md", path: "/Novel/wiki/outlines/人物小传/顾观星：最终的旧秩序守门者.md", is_dir: false },
      ] },
    ] as never)
    mockedReadFile.mockImplementation(async (path) => {
      if (String(path).includes("陆衡")) {
        return "---\ntitle: 陆衡·人物基础设定\n---\n\n# 陆衡·人物基础设定\n\n【基础信息】\n穿越者，原身为白烬城收尸人。"
      }
      return "---\ntitle: 顾观星：最终的旧秩序守门者\n---\n\n# 顾观星\n\n【基础信息】\n旧秩序守门者。"
    })
    const scope = {
      ...createScope(["陆衡"]),
      isEmpty: () => false,
      has: (type: string) => type === "character",
    } as never

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第2章",
      chapterNumber: 2,
      entityScope: scope,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("陆衡·人物基础设定")
    expect(bios).toContain("穿越者，原身为白烬城收尸人")
    expect(bios).not.toContain("顾观星")
  })

  it("人物小传保留普通 Markdown 标题、列表与段落，不再静默丢弃", async () => {
    mockedListDirectory.mockResolvedValue([
      { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
        { name: "陆衡.md", path: "/Novel/wiki/outlines/人物小传/陆衡.md", is_dir: false },
      ] },
    ] as never)
    mockedReadFile.mockResolvedValue(
      "---\ntitle: 陆衡\n---\n\n# 陆衡\n\n## 核心身份\n\n- 姓名：陆衡\n- 身份：穿越者与原身并存\n\n## 行为边界\n\n不轻易暴露穿越秘密。",
    )
    const scope = {
      ...createScope(["陆衡"]),
      isEmpty: () => false,
      has: (type: string) => type === "character",
    } as never

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第2章",
      chapterNumber: 2,
      entityScope: scope,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("身份：穿越者与原身并存")
    expect(bios).toContain("不轻易暴露穿越秘密")
  })

  it("核心人物一览等汇总资料按正文中的本章人物匹配", async () => {
    mockedListDirectory.mockResolvedValue([
      { name: "人物小传", path: "/Novel/wiki/outlines/人物小传", is_dir: true, children: [
        { name: "核心人物一览.md", path: "/Novel/wiki/outlines/人物小传/核心人物一览.md", is_dir: false },
      ] },
    ] as never)
    mockedReadFile.mockResolvedValue(
      "---\ntitle: 核心人物一览\n---\n\n# 核心人物一览\n\n## 陆衡\n\n- 身份：穿越者\n- 当前目标：在白烬城立足\n\n## 穆玄策\n\n- 身份：白烬城城主",
    )
    const scope = {
      ...createScope(["陆衡"]),
      isEmpty: () => false,
      has: (type: string) => type === "character",
    } as never

    const bios = await characterBioDataSource.load({
      projectPath: "/Novel",
      task: "生成第2章",
      chapterNumber: 2,
      entityScope: scope,
      config: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        snapshotLookback: 3,
        revisionFeedbackWindowConfig: {},
      },
    })

    expect(bios).toContain("核心人物一览")
    expect(bios).toContain("当前目标：在白烬城立足")
  })
})

function createScope(characters: string[]) {
  return {
    characters: new Set(characters),
    locations: new Set<string>(),
    organizations: new Set<string>(),
    items: new Set<string>(),
    powers: new Set<string>(),
  }
}
