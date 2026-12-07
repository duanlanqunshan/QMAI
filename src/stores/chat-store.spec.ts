import { beforeEach, describe, expect, it } from "vitest"
import { useChatStore } from "./chat-store"
import type { ChapterQualityStatus } from "@/lib/novel/chapter-quality"

describe("chat store chapter quality metadata", () => {
  beforeEach(() => {
    useChatStore.setState({
      conversations: [],
      activeConversationId: null,
      messages: [],
      isStreaming: false,
      streamingContent: "",
    })
  })

  it("finalizeStream 保留审稿与终稿复核的真实状态", () => {
    const conversationId = useChatStore.getState().createConversation()
    const chapterQuality: ChapterQualityStatus = {
      initialReview: "failed",
      finalReview: "completed",
      initialReviewMode: "full",
      finalReviewMode: "compact",
      initialReviewReason: "初审停滞",
      requiresManualReview: true,
    }

    useChatStore.getState().finalizeStream("# 第2章\n\n正文", [], undefined, chapterQuality)

    const messages = useChatStore.getState().getActiveMessages()
    expect(messages).toHaveLength(1)
    expect(messages[0]?.conversationId).toBe(conversationId)
    expect(messages[0]?.chapterQuality).toEqual(chapterQuality)
  })
})
