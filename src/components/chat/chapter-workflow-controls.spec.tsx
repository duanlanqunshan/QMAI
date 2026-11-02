import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("chapter workflow controls", () => {
  const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

  it("presents task type separately from processing depth", () => {
    expect(source).toContain('aria-label="写章节"')
    expect(source).toContain('aria-label="改章节"')
    expect(source).toContain('aria-label="标准处理"')
    expect(source).toContain('aria-label="深度处理"')
  })

  it("routes outline composition explicitly to chapter writing", () => {
    expect(source).toMatch(/handleSend\(prompt,\s*\{[\s\S]*taskType:\s*"write_chapter"/)
  })
})
