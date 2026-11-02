import { describe, expect, it } from "vitest"
import { resolveChapterWorkflow } from "./chapter-workflow"

describe("resolveChapterWorkflow", () => {
  it.each([
    ["write_chapter", "standard", "standard-write"],
    ["write_chapter", "deep", "deep-write"],
    ["edit_chapter", "standard", "standard-edit"],
    ["edit_chapter", "deep", "deep-edit"],
  ] as const)("routes %s + %s to %s", (taskType, workflow, expected) => {
    expect(resolveChapterWorkflow({ taskType, workflow })).toBe(expected)
  })
})
