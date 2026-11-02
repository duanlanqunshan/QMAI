import { describe, expect, it, vi } from "vitest"
import { buildCharacterAuraContext } from "./character-aura"

vi.mock("@/commands/fs", () => ({
  readFile: vi.fn(async (path: string) => {
    if (path.endsWith("/.qmai/character-aura.json")) {
      return JSON.stringify({
        customAuras: [],
        bindings: [
          { characterName: "小晴", auraId: "builtin-li-qingzhao" },
          { characterName: "陆沉", auraId: "builtin-zhang-liang" },
        ],
      })
    }
    return ""
  }),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
  listDirectory: vi.fn(async () => []),
}))

describe("buildCharacterAuraContext", () => {
  it("绑定角色全量注入 —— 即使章纲不带人名也不漏", async () => {
    const context = await buildCharacterAuraContext("E:/Novel", "生成第3章", {
      matchingText: "第3章章纲：雨夜旧屋，主角推开第二扇门。",
    })

    // 章纲只写了“主角”，未点名小晴/陆沉，但绑定角色仍应全部注入
    expect(context).toContain("【角色·小晴】灵魂约束")
    expect(context).toContain("【角色·陆沉】灵魂约束")
    expect(context).toContain("说话 / 表达特征")
    expect(context).toContain("价值观反模式")
    expect(context).toContain("角色灵魂必须服从大纲")
  })

  it("scope 命中人物时收缩为「绑定 ∩ 本章出场」", async () => {
    const scope = {
      characters: new Set(["小晴"]),
      locations: new Set<string>(),
      organizations: new Set<string>(),
      items: new Set<string>(),
      powers: new Set<string>(),
      isEmpty: () => false,
      has: (t: string) => t === "character",
    }
    const context = await buildCharacterAuraContext("E:/Novel", "生成第3章", {
      matchingText: "",
      entityScope: scope as never,
    })

    expect(context).toContain("【角色·小晴】灵魂约束")
    expect(context).not.toContain("陆沉")
  })
})
