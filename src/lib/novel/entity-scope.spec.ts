import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/commands/fs", () => ({
  listDirectory: vi.fn(),
  readFile: vi.fn(),
}))

import { listDirectory, readFile } from "@/commands/fs"
import {
  buildEntityIndex,
  extractChapterEntities,
  createEmptyEntityScope,
} from "./entity-scope"

const mockedListDirectory = vi.mocked(listDirectory)
const mockedReadFile = vi.mocked(readFile)

function entityPage(title: string, tag: string, aliases: string[] = []): string {
  return [
    "---",
    "type: entity",
    `title: "${title}"`,
    `tags: [${tag}]`,
    aliases.length ? `aliases: [${aliases.map((a) => `"${a}"`).join(", ")}]` : "aliases: []",
    "---",
    "",
    `# ${title}`,
    "",
  ].join("\n")
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("P2-9 本章实体范围（entity-scope）", () => {
  it("从 entities 目录按 frontmatter 构建索引并按类型归类", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/entities")) {
        return [
          { name: "小晴.md", path: "/P/wiki/entities/小晴.md", is_dir: false },
          { name: "旧城区.md", path: "/P/wiki/entities/旧城区.md", is_dir: false },
          { name: "夜枭会.md", path: "/P/wiki/entities/夜枭会.md", is_dir: false },
        ] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async (path) => {
      const p = String(path)
      if (p.endsWith("小晴.md")) return entityPage("小晴", "character", ["晴晴"])
      if (p.endsWith("旧城区.md")) return entityPage("旧城区", "location")
      if (p.endsWith("夜枭会.md")) return entityPage("夜枭会", "organization")
      return ""
    })

    const index = await buildEntityIndex("/P")
    expect(index.entries).toHaveLength(3)

    const scope = extractChapterEntities({
      index,
      chapterOutline: "本章：主角带小晴去旧城区翻旧屋，意外撞上夜枭会的外围眼线。",
      task: "生成第5章",
    })

    expect(scope.characters.has("小晴")).toBe(true)
    expect(scope.locations.has("旧城区")).toBe(true)
    expect(scope.organizations.has("夜枭会")).toBe(true)
    expect(scope.isEmpty()).toBe(false)
  })

  it("本章未涉及的实体不进 scope", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/entities")) {
        return [
          { name: "小晴.md", path: "/P/wiki/entities/小晴.md", is_dir: false },
          { name: "皇宫.md", path: "/P/wiki/entities/皇宫.md", is_dir: false },
        ] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async (path) => {
      const p = String(path)
      if (p.endsWith("小晴.md")) return entityPage("小晴", "character")
      if (p.endsWith("皇宫.md")) return entityPage("皇宫", "location")
      return ""
    })

    const index = await buildEntityIndex("/P")
    const scope = extractChapterEntities({
      index,
      chapterOutline: "本章：小晴在码头告别，独自上船离开。",
      task: "生成第6章",
    })

    expect(scope.characters.has("小晴")).toBe(true)
    expect(scope.locations.size).toBe(0) // 皇宫未出现，不应纳入
  })

  it("细纲与任务都为空时用最近章节摘要兜底；无匹配时返回空 scope", async () => {
    mockedListDirectory.mockImplementation(async (path) => {
      if (String(path).endsWith("wiki/entities")) {
        return [{ name: "小晴.md", path: "/P/wiki/entities/小晴.md", is_dir: false }] as never
      }
      return [] as never
    })
    mockedReadFile.mockImplementation(async () => entityPage("小晴", "character"))

    const index = await buildEntityIndex("/P")

    const fromSummary = extractChapterEntities({
      index,
      chapterOutline: "",
      task: "生成第7章",
      recentSummaries: ["第4章：小晴在旧屋发现第二把钥匙。"],
    })
    expect(fromSummary.characters.has("小晴")).toBe(true)

    const empty = extractChapterEntities({
      index: { entries: [] },
      chapterOutline: "本章：某人去某地。",
      task: "生成第8章",
    })
    expect(empty.isEmpty()).toBe(true)
    expect(empty.has("character")).toBe(false)
    expect(createEmptyEntityScope().isEmpty()).toBe(true)
  })
})
