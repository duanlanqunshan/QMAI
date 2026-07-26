import { useWikiStore } from "@/stores/wiki-store"
import { resolveNovelModelConfig } from "./model-resolver"

export function resolveReviewModel(): string {
  const { llmConfig, novelConfig } = useWikiStore.getState()
  return resolveNovelModelConfig(llmConfig, novelConfig, "review").model.trim()
}
