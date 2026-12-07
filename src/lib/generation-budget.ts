import type { LlmConfig } from "@/stores/wiki-store"

type ModelRoute = Pick<LlmConfig, "provider" | "model" | "customEndpoint" | "apiMode">

/**
 * 工作额度而非服务端硬上限，**与具体模型无关**。
 * 思考型模型的"思考"计入 max_tokens，且新模型层出不穷、无法靠模型名识别，
 * 因此不按模型名分配额度：调用方按任务性质给 initial（valid>0 时优先），
 * 未指定时用对思考型安全的通用默认；真正只返回思考（ReasoningOnlyResponseError）时
 * 由 nextReasoningOutputBudget 行为驱动地增额，而不是预先猜模型。
 * 上限只是"输出空间"不是"花费"——模型写够即停，给大了不浪费。
 */
export function resolveGenerationBudget(_config: ModelRoute, requested?: number): { initial: number; ceiling: number } {
  const valid = typeof requested === "number" && Number.isFinite(requested) && requested > 0
    ? Math.floor(requested)
    : 0
  const initial = valid || 16384
  return { initial, ceiling: Math.max(initial, 32768) }
}

/** 只返回思考/额度截断时，直接提升到 ceiling：思考型模型的思考计入 max_tokens，
 *  基础额度被思考耗尽后，逐步翻倍只会反复失败，直接给到 ceiling 为思考与正文留出足够空间。
 *  与模型名无关——任何模型（含未来新模型）只返回思考时都走这里。 */
export function nextReasoningOutputBudget(_config: ModelRoute, current: number, observed?: number): number {
  const actual = typeof observed === "number" && Number.isFinite(observed) && observed > 0 ? Math.floor(observed) : 0
  const base = Math.max(resolveGenerationBudget(_config, current).initial, actual)
  return resolveGenerationBudget(_config, base).ceiling
}
