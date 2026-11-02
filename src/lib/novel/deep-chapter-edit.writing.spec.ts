import { expect, it, vi } from "vitest"
import { runDeepChapterEdit } from "./deep-chapter-edit"

it("深度改稿只对新正文启用技能，SEARCH保留原文", async () => {
  const collectText = vi.fn().mockResolvedValueOnce("计划").mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n原句\n=======\n新句\n>>>>>>> REPLACE")
  await runDeepChapterEdit({ userRequest: "修改", chapters: [{ chapterNumber: 1, content: "原句" }], llmConfig: {
    provider: "openai", apiKey: "test", model: "test", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000,
  } }, undefined, { collectText })
  const prompt = collectText.mock.calls[1][1].map((message: { content: string }) => message.content).join("\n")
  expect(prompt).toContain("Human Writing")
  expect(prompt).toContain("SEARCH 必须逐字复制原文")
  expect(prompt).toContain("原句")
})
