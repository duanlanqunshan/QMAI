import type { LlmConfig, NovelConfig, NovelTaskLlmConfig } from "@/stores/wiki-store"

export type NovelTaskType = "writing" | "review" | "summary" | "extract" | "lint" | "materialImport"

export interface ResolvedNovelModelResult {
  config: LlmConfig
  model: string
  usedFallbackModel: boolean
  usedDedicatedLlm: boolean
}

function getTaskModel(novelConfig: NovelConfig, taskType: NovelTaskType): string {
  const modelMap: Record<NovelTaskType, string> = {
    writing: novelConfig.writingModel,
    review: novelConfig.reviewModel,
    summary: novelConfig.summaryModel,
    extract: novelConfig.extractModel,
    lint: novelConfig.reviewModel,
    materialImport: novelConfig.materialImportModel,
  }
  return modelMap[taskType]
}

export function getNovelTaskLlmConfig(
  novelConfig: NovelConfig,
  taskType: NovelTaskType,
): NovelTaskLlmConfig {
  const configMap: Record<NovelTaskType, NovelTaskLlmConfig> = {
    writing: novelConfig.writingLlm,
    review: novelConfig.reviewLlm,
    summary: novelConfig.summaryLlm,
    extract: novelConfig.extractLlm,
    lint: novelConfig.reviewLlm,
    materialImport: novelConfig.materialImportLlm,
  }
  return configMap[taskType]
}

export function resolveNovelModelConfig(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  taskType: NovelTaskType,
): ResolvedNovelModelResult {
  const taskModel = getTaskModel(novelConfig, taskType).trim()
  const taskLlmConfig = getNovelTaskLlmConfig(novelConfig, taskType)

  if (!taskLlmConfig.useDedicatedLlm) {
    if (!taskModel) {
      return {
        config: llmConfig,
        model: llmConfig.model.trim(),
        usedFallbackModel: true,
        usedDedicatedLlm: false,
      }
    }

    return {
      config: { ...llmConfig, model: taskModel },
      model: taskModel,
      usedFallbackModel: false,
      usedDedicatedLlm: false,
    }
  }

  const dedicatedModel = taskLlmConfig.model.trim() || taskModel
  return {
    config: {
      provider: taskLlmConfig.provider,
      apiKey: taskLlmConfig.apiKey,
      model: dedicatedModel,
      ollamaUrl: taskLlmConfig.ollamaUrl,
      customEndpoint: taskLlmConfig.customEndpoint,
      azureApiVersion: taskLlmConfig.provider === "azure" ? taskLlmConfig.azureApiVersion : undefined,
      azureModelFamily: taskLlmConfig.provider === "azure" ? taskLlmConfig.azureModelFamily : undefined,
      apiMode: taskLlmConfig.provider === "custom" ? taskLlmConfig.apiMode : undefined,
      maxContextSize: llmConfig.maxContextSize,
      reasoning: llmConfig.reasoning,
      localCliIsolation: taskLlmConfig.provider === "claude-code" || taskLlmConfig.provider === "codex-cli"
        ? llmConfig.localCliIsolation
        : false,
      codexCliTimeoutMinutes: taskLlmConfig.provider === "codex-cli"
        ? llmConfig.codexCliTimeoutMinutes
        : undefined,
    },
    model: dedicatedModel,
    usedFallbackModel: !taskLlmConfig.model.trim() && !taskModel,
    usedDedicatedLlm: true,
  }
}

export function resolveNovelModel(
  llmConfig: LlmConfig,
  novelConfig: NovelConfig,
  taskType: NovelTaskType,
): LlmConfig {
  return resolveNovelModelConfig(llmConfig, novelConfig, taskType).config
}
