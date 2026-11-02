import { beforeEach, describe, expect, test, vi } from "vitest"

const { createDirectory, fileExists, readFile, writeFile } = vi.hoisted(() => ({
  createDirectory: vi.fn(async () => {}),
  fileExists: vi.fn(async () => false),
  readFile: vi.fn(async () => ""),
  writeFile: vi.fn(async () => {}),
}))

vi.mock("@/commands/fs", () => ({
  createDirectory,
  fileExists,
  listDirectory: vi.fn(async () => []),
  readFile,
  writeFile,
}))

import { importOutlineCandidates, importOutlineFiles } from "./outline-import"

describe("outline import target folder", () => {
  beforeEach(() => {
    createDirectory.mockClear()
    fileExists.mockClear()
    readFile.mockClear()
    writeFile.mockClear()
  })

  test("imports selected files directly into the explicit target folder", async () => {
    readFile.mockResolvedValueOnce("# 人物设定\n\n角色内容")

    const imported = await importOutlineFiles("D:/project", ["D:/source/人物设定.md"], ["我的设定"])

    expect(imported).toEqual(["D:/project/wiki/outlines/我的设定/人物设定.md"])
    expect(writeFile).toHaveBeenCalledWith(
      "D:/project/wiki/outlines/我的设定/人物设定.md",
      expect.stringContaining('outline_folder: "我的设定"'),
    )
  })

  test("keeps imported folder hierarchy below the explicit target folder", async () => {
    readFile.mockResolvedValueOnce("故事内容")

    const imported = await importOutlineCandidates(
      "D:/project",
      [{ path: "D:/source/sub/story.txt", name: "story.txt", targetFolders: ["source", "sub"] }],
      ["B"],
    )

    expect(imported).toEqual(["D:/project/wiki/outlines/B/source/sub/story.md"])
  })

  test("retains automatic classification without an explicit target folder", async () => {
    readFile.mockResolvedValueOnce("角色设定内容")

    const imported = await importOutlineFiles("D:/project", ["D:/source/角色设定.txt"])

    expect(imported).toEqual(["D:/project/wiki/outlines/人物小传/角色设定.md"])
  })
})
