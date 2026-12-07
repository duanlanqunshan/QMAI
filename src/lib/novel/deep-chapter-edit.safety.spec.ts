import { describe, expect, it, vi } from "vitest"
import { runDeepChapterEdit } from "./deep-chapter-edit"

const llmConfig = { provider: "openai" as const, model: "test", apiKey: "test", ollamaUrl: "", customEndpoint: "", maxContextSize: 128000 }
const original = "原有章节正文。".repeat(30)

describe("深度改稿写回安全", () => {
  it("单章请求拒绝标题指向另一章的重写稿", async () => {
    const collectText = vi.fn().mockResolvedValueOnce("计划").mockResolvedValueOnce(`【整章重写】\n# 第2章\n${original}`)
    await expect(runDeepChapterEdit({ userRequest: "重写第1章", chapters: [{ chapterNumber: 1, content: original }], llmConfig }, undefined, { collectText })).rejects.toThrow("没有返回有效")
  })
  it("多章重写缺少唯一目标时拒绝结果", async () => {
    const collectText = vi.fn().mockResolvedValueOnce("计划").mockResolvedValueOnce(`【整章重写】\n${original}`)
    await expect(runDeepChapterEdit({ userRequest: "重写", chapters: [
      { chapterNumber: 1, content: original }, { chapterNumber: 2, content: original },
    ], llmConfig }, undefined, { collectText })).rejects.toThrow("唯一对应")
  })
  it("长篇解释不能冒充整章正文", async () => {
    const collectText = vi.fn().mockResolvedValueOnce("计划").mockResolvedValueOnce("修改建议：请先核对人物动机和既定事实。".repeat(40))
    await expect(runDeepChapterEdit({ userRequest: "修改", chapters: [{ chapterNumber: 1, content: original }], llmConfig }, undefined, { collectText })).rejects.toThrow("没有返回有效")
  })
  it("仅返回思考后的重试保留原思考档位并增加结果余量", async () => {
    const collectText = vi.fn()
      .mockRejectedValueOnce(new Error("reasoning / chain-of-thought, but no actual response content"))
      .mockResolvedValueOnce("计划")
      .mockResolvedValueOnce("【第1章】\n<<<<<<< SEARCH\n旧句\n=======\n新句\n>>>>>>> REPLACE")
    await runDeepChapterEdit({ userRequest: "修改", chapters: [{ chapterNumber: 1, content: "旧句" }], llmConfig }, undefined, { collectText })
    expect(collectText.mock.calls[1][3]).toMatchObject({ max_tokens: 32768, reasoning: { mode: "low" } })
  })
  it("底层在取消后正常结束也不能接受修改稿", async () => {
    const controller = new AbortController()
    let calls = 0
    await expect(runDeepChapterEdit({ userRequest: "修改", chapters: [{ chapterNumber: 1, content: "旧句" }], llmConfig }, controller.signal, {
      streamChat: async (_config, _messages, callbacks) => {
        callbacks.onToken(++calls === 1 ? "计划" : "【第1章】\n<<<<<<< SEARCH\n旧句\n=======\n新句\n>>>>>>> REPLACE")
        if (calls === 2) controller.abort()
        callbacks.onDone()
      },
    })).rejects.toThrow("已取消")
  })
  it("多章请求只返回标题明确指向的重写章节", async () => {
    const collectText = vi.fn().mockResolvedValueOnce("只改第2章").mockResolvedValueOnce(`【整章重写】\n# 第2章\n${original}`)
    const result = await runDeepChapterEdit({ userRequest: "只改第2章", chapters: [
      { chapterNumber: 1, content: original }, { chapterNumber: 2, content: original },
    ], llmConfig }, undefined, { collectText })
    expect(result.chapters.map((chapter) => chapter.chapterNumber)).toEqual([2])
  })
})
