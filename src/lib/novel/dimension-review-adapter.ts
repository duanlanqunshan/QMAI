import { streamChat, type StreamCallbacks } from "@/lib/llm-client"
import type { ChatMessage } from "@/lib/llm-providers"
import type { LlmConfig } from "@/stores/wiki-store"
import { useWikiStore } from "@/stores/wiki-store"
import { buildContextPack, contextPackToPrompt, type ContextPack } from "./context-engine"
import { resolveNovelModel } from "./model-resolver"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import type { NovelReviewResult } from "./review-adapter"

export type SixReviewDimensionKey = "thrill" | "consistency" | "pacing" | "character" | "continuity" | "pull"
export type DimensionReviewStatus = "error" | "high" | "medium" | "low" | "pass"

export interface SixReviewDimensionDefinition {
  key: SixReviewDimensionKey
  label: string
  objective: string
  stages: string[]
  checks: string[]
}

export interface DimensionReviewIssue extends NovelReviewResult {
  dimensionKey: SixReviewDimensionKey
  impact?: string
  rewriteTarget?: string
}

export interface DimensionReviewResult {
  dimensionKey: SixReviewDimensionKey
  score: number
  status: DimensionReviewStatus
  summary: string
  thinking: string
  issues: DimensionReviewIssue[]
}

export interface DimensionReviewCallbacks {
  onThinking?: (dimensionKey: SixReviewDimensionKey, thinking: string) => void
  /** 外部停止信号（用户点击"停止"时传入），让正在跑的 streamChat 能被中止 */
  signal?: AbortSignal
}

export interface SixDimensionReviewCallbacks {
  onDimensionProgress?: (dimensionKey: SixReviewDimensionKey, progress: string) => void
  onDimensionThinking?: (dimensionKey: SixReviewDimensionKey, thinking: string) => void
  onDimensionResult?: (dimensionKey: SixReviewDimensionKey, result: DimensionReviewResult) => void
  /** 外部停止信号 */
  signal?: AbortSignal
}

export const SIX_REVIEW_DIMENSION_ORDER: SixReviewDimensionKey[] = [
  "thrill",
  "consistency",
  "pacing",
  "character",
  "continuity",
  "pull",
]

export const SIX_REVIEW_DIMENSIONS: Record<SixReviewDimensionKey, SixReviewDimensionDefinition> = {
  thrill: {
    key: "thrill",
    label: "爽感密度",
    objective: "判断章节是否建立并兑现有效爽点，而不是只检查剧情是否发生。",
    stages: ["爽点预期识别", "压抑与释放链检查", "主角能动性检查", "爽点密度检查", "爽点失效诊断"],
    checks: ["打脸、反杀、成长、揭谜、奖励兑现是否成立", "期待、阻力、升级、反转、兑现链条是否完整", "爽点是否由主角选择、能力或决断推动", "解释、重复和旁人代打是否削弱爽感"],
  },
  consistency: {
    key: "consistency",
    label: "设定自治",
    objective: "判断设定是否能自洽地推动剧情，而不是临时为剧情让路。",
    stages: ["已登记设定读取", "新设定识别", "规则一致性检查", "代价与边界检查", "设定推动剧情检查"],
    checks: ["能力、物品、组织、地点和规则是否违背旧设定", "新增规则是否有边界、代价和触发条件", "设定是否参与冲突和选择", "是否存在作者硬送或临时开挂"],
  },
  pacing: {
    key: "pacing",
    label: "节奏张力",
    objective: "判断章节是否有推进力、压力变化和持续阅读的节奏。",
    stages: ["场景结构拆分", "张力曲线检查", "信息密度检查", "转折频率检查", "拖沓与跳跃诊断"],
    checks: ["每个场景是否有目标、阻力和结果", "张力是否升级或反转", "说明、内心和背景是否压过行动", "是否存在水文、重复、跳转过快或关键冲突没写足"],
  },
  character: {
    key: "character",
    label: "人设一致",
    objective: "判断人物行为、语言、认知和情绪是否符合既有人设。",
    stages: ["人物状态读取", "行为动机检查", "语言风格检查", "认知边界检查", "成长弧线检查"],
    checks: ["关键选择是否有动机", "台词是否符合身份、性格和关系", "角色是否知道了不该知道的信息", "变化是否有触发原因和过渡"],
  },
  continuity: {
    key: "continuity",
    label: "叙事衔接",
    objective: "判断本章是否和前文、大纲、记忆库顺畅连接。",
    stages: ["前章结尾对接", "章纲目标对接", "时间线检查", "地点与物品连续性检查", "因果链检查"],
    checks: ["开头是否承接上一章地点、状态、情绪和动作", "正文是否完成当前章纲目标", "时间、地点、伤势、物品和伏笔是否连续", "事件是否有清晰因果"],
  },
  pull: {
    key: "pull",
    label: "追读引力",
    objective: "判断读者看完本章后是否有继续阅读下一章的动力。",
    stages: ["本章核心悬念识别", "结尾钩子检查", "下一章承诺检查", "情绪停点检查", "假悬念过滤"],
    checks: ["是否留下新危机、新目标、新反转或新信息", "下一章期待是否明确", "结尾是否停在高张力或强情绪点", "悬念是否有正文证据而不是空钩子"],
  },
}

export function buildDimensionReviewPrompt(
  pack: ContextPack,
  chapterContent: string,
  dimension: SixReviewDimensionDefinition,
): string {
  const novelConfig = useWikiStore.getState().novelConfig
  const contextBudget = novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : 128000
  return `${contextPackToPrompt(pack, contextBudget)}

六维独立审查维度：${dimension.label}
审查目标：${dimension.objective}

专业工作流：
${dimension.stages.map((stage, index) => `${index + 1}. ${stage}`).join("\n")}

检查标准：
${dimension.checks.map((check) => `- ${check}`).join("\n")}

阶段分析要求：
只输出阶段分析，不要输出结构化对象。必须先列已核对依据，再列阶段结论，并明确问题对应的正文证据。

结构化结果格式：
{
  "score": 0,
  "status": "error|high|medium|low|pass",
  "summary": "本维度审查摘要",
  "issues": [
    {
      "severity": "error|warning|info",
      "type": "${dimension.key}",
      "message": "问题描述",
      "evidence": "正文片段",
      "relatedMemory": "相关大纲、记忆或设定",
      "suggestion": "修改建议",
      "impact": "对本维度的影响",
      "rewriteTarget": "建议 AI 修改时定位的原文片段"
    }
  ]
}

章节正文：
${chapterContent.slice(0, 8000)}`
}

export async function reviewChapterDimension({
  llmConfig,
  contextPack,
  chapterContent,
  dimension,
  callbacks = {},
}: {
  llmConfig: LlmConfig
  contextPack: ContextPack
  chapterContent: string
  dimension: SixReviewDimensionDefinition
  callbacks?: DimensionReviewCallbacks
}): Promise<DimensionReviewResult> {
  callbacks.onThinking?.(dimension.key, formatDimensionThinking(dimension, "正在读取上下文..."))
  const analysisPrompt = buildDimensionReviewPrompt(contextPack, chapterContent, dimension)
  const analysis = await runDimensionStage(
    llmConfig,
    dimension,
    analysisPrompt,
    callbacks,
  )

  const finalPrompt = [
    analysisPrompt,
    "",
    "=== 阶段分析结果（仅供参考，不是你的任务产出，只是上一阶段的思考） ===",
    analysis,
    "=== 阶段分析结束 ===",
    "",
    "本轮最终输出要求：",
    "你的任务是产出**最终 JSON 评估结果**。请忽略上面的阶段分析，直接从下面开始输出 JSON。",
    "",
    "【硬性要求】",
    "1. 必须只输出一个合法 JSON 对象，不要输出 markdown 代码块（不要 ```json）、不要输出任何解释文字、不要输出标题、不要分点叙述、不要复述阶段分析。",
    "2. JSON 必须以 `{` 开头，并以 `}` 结尾，中间不能出现 `markdown`、`分析`、`阶段` 等非 JSON 文字。",
    "3. JSON 中所有字符串值都必须用双引号包裹，字符串内如需出现双引号请用 `\\\"` 转义。",
    "4. 严禁输出 `**已核对依据：**`、`**爽点预期识别：**`、`阶段分析：` 这类 markdown 小标题——这是上一阶段的内容，你这一段只能产出 JSON。",
    "5. JSON 结构必须严格遵循如下模板：",
    `{ "score": 0, "status": "error|high|medium|low|pass", "summary": "本维度审查摘要", "issues": [ { "severity": "error|warning|info", "type": "${dimension.key}", "message": "问题描述", "evidence": "正文片段", "relatedMemory": "相关大纲、记忆或设定", "suggestion": "修改建议", "impact": "对本维度的影响", "rewriteTarget": "建议 AI 修改时定位的原文片段" } ] }`,
    "6. 第一行第一个字符必须是 `{`，最后一个字符必须是 `}`，二者之间只能是合法 JSON。",
    "",
    "现在直接输出 JSON（不要写任何引言）：",
  ].join("\n")
  const finalText = await runDimensionStage(llmConfig, dimension, finalPrompt, callbacks, 0, true)
  return parseDimensionReviewResult(dimension, finalText, analysis)
}

export async function runSixDimensionReview({
  projectPath,
  chapterContent,
  chapterNumber,
  dimensionKeys,
  callbacks = {},
}: {
  projectPath: string
  chapterContent: string
  chapterNumber?: number
  dimensionKeys?: SixReviewDimensionKey[]
  callbacks?: SixDimensionReviewCallbacks
}): Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>> {
  const state = useWikiStore.getState()
  const llmConfig = resolveNovelModel(state.llmConfig, state.novelConfig, "review")
  // 把不可用的根因显式抛出，避免外层 finally 静默结束造成"秒停"假象
  if (!state.novelMode) {
    throw new Error("未启用小说模式，无法进行六维审查")
  }
  if (!hasUsableLlm(llmConfig)) {
    throw new Error("审稿模型未配置或不可用（请在设置中检查审稿专用模型）")
  }

  const externalSignal = callbacks.signal
  if (externalSignal?.aborted) throw new Error("已停止生成")

  let contextPack: ContextPack
  try {
    contextPack = await buildContextPack(
      projectPath,
      `六维审查第${chapterNumber || "?"}章`,
      chapterNumber,
    )
  } catch (err) {
    // 不再静默 return {}，否则外层 finally 会无 error 直接结束，UI 显示为"秒停"
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`构建上下文失败，无法进行六维审查：${reason}`)
  }

  if (externalSignal?.aborted) throw new Error("已停止生成")

  const results: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  for (const key of dimensionKeys ?? SIX_REVIEW_DIMENSION_ORDER) {
    // 用户点击停止时立即跳出循环
    if (externalSignal?.aborted) throw new Error("已停止生成")
    const dimension = SIX_REVIEW_DIMENSIONS[key]
    callbacks.onDimensionProgress?.(key, `${dimension.label}：正在开始专业审查`)
    try {
      const result = await reviewChapterDimension({
        llmConfig,
        contextPack,
        chapterContent,
        dimension,
        callbacks: {
          onThinking: (dimensionKey, thinking) => {
            callbacks.onDimensionThinking?.(dimensionKey, thinking)
          },
          signal: externalSignal,
        },
      })
      results[key] = result
      callbacks.onDimensionResult?.(key, result)
    } catch (error) {
      // 用户主动停止时直接抛出，不兜底
      if (externalSignal?.aborted || (error instanceof Error && error.message === "已停止生成")) {
        throw error
      }
      const result = buildFailedDimensionResult(dimension, error)
      results[key] = result
      callbacks.onDimensionThinking?.(key, result.thinking)
      callbacks.onDimensionResult?.(key, result)
    }
  }
  return results
}

async function runDimensionStage(
  llmConfig: LlmConfig,
  dimension: SixReviewDimensionDefinition,
  userPrompt: string,
  callbacks: DimensionReviewCallbacks,
  retryCount = 0,
  jsonMode = false,
): Promise<string> {
  const externalSignal = callbacks.signal
  if (externalSignal?.aborted) throw new Error("已停止生成")

  const systemContent = jsonMode
    ? `你是专业网文审稿编辑，当前只负责"${dimension.label}"这一项审查。输出必须使用中文。本轮你必须**只输出一个完整、合法的 JSON 对象**，绝对不允许输出：markdown 代码块、`+"` ``` `"+`、`+"``阶段分析：`"+`、`+"`**xxx：**`"+` 这类小标题、任何前言、任何后记、任何分析叙述。JSON 必须以 \`{\` 开头并以 \`}\` 结尾，两者之间只能是合法 JSON。即使你之前看到了"阶段分析结果"这样的输入内容，那也是上一阶段的产物，你这一段要立即丢弃任何延续它的冲动，直接从 \`{\` 开始产出最终 JSON。`
    : `你是专业网文审稿编辑，当前只负责"${dimension.label}"这一项审查。输出必须使用中文。`

  const messages: ChatMessage[] = [
    { role: "system", content: systemContent },
    { role: "user", content: userPrompt },
  ]
  let result = ""
  const streamCallbacks: StreamCallbacks = {
    onToken: (token: string) => {
      result += token
      callbacks.onThinking?.(dimension.key, formatDimensionThinking(dimension, result))
    },
    onDone: () => {},
    onError: (error: Error) => {
      console.error(`[Dimension Review] ${dimension.key} stream error:`, error)
    },
  }

  // 2 分钟超时 + 外部停止信号组合
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), 120000)
  const combinedSignal = externalSignal
    ? combineDimensionSignals(externalSignal, timeoutController.signal)
    : timeoutController.signal

  try {
    await streamChat(
      llmConfig,
      messages,
      streamCallbacks,
      combinedSignal,
      // JSON 阶段强制关闭 reasoning，让模型把 token 全部花在输出 JSON 上，
      // 避免 reasoning 占用全部预算导致最后没输出 JSON
      // 同时提高 max_tokens 到 8192，避免完整 JSON（含 issues 数组）被截断
      jsonMode ? { reasoning: { mode: "off" }, max_tokens: 8192 } : { reasoning: { mode: "high" } },
    )
    clearTimeout(timeoutId)
  } catch (err) {
    clearTimeout(timeoutId)
    if (externalSignal?.aborted) throw new Error("已停止生成")
    if (retryCount < 2) {
      console.warn(`[Dimension Review] ${dimension.key} failed, retrying (${retryCount + 1}/2)...`)
      callbacks.onThinking?.(dimension.key, formatDimensionThinking(dimension, "网络波动，正在重试..."))
      await new Promise((resolve) => setTimeout(resolve, 2000))
      return runDimensionStage(llmConfig, dimension, userPrompt, callbacks, retryCount + 1, jsonMode)
    }
    throw err
  }

  if (externalSignal?.aborted) throw new Error("已停止生成")
  return result.trim()
}

/** 组合两个 AbortSignal，任一被中止时都会中止组合信号 */
function combineDimensionSignals(signalA: AbortSignal, signalB: AbortSignal): AbortSignal {
  const controller = new AbortController()
  const abort = () => controller.abort()
  for (const signal of [signalA, signalB]) {
    if (signal.aborted) {
      controller.abort()
      return controller.signal
    }
    signal.addEventListener("abort", abort, { once: true })
  }
  return controller.signal
}

function parseDimensionReviewResult(
  dimension: SixReviewDimensionDefinition,
  finalText: string,
  thinking: string,
): DimensionReviewResult {
  const cleaned = finalText.trim()
  // 去除所有 markdown 代码块标记（模型可能输出 ```json ... ``` 包裹 JSON，也可能输出多段代码块）
  const stripped = cleaned
    .replace(/```[a-zA-Z]*\s*\n?/gi, "")
    .replace(/\n?```/gi, "")
    .trim()

  let parsed: Record<string, unknown> | null = null

  // 第 0 次尝试：直接整体解析（模型有时真的就老老实实返回了纯 JSON）
  try {
    parsed = JSON.parse(stripped) as Record<string, unknown>
  } catch {}

  // 第 1 次尝试：用平衡花括号提取最外层 JSON 对象
  if (!parsed) {
    const rawJsonStr = extractBalancedJsonObject(stripped) ?? stripped
    if (rawJsonStr !== stripped) {
      try {
        parsed = JSON.parse(rawJsonStr) as Record<string, unknown>
      } catch {}
    }
  }

  // 第 2 次尝试：宽容自动修补（容错末尾逗号、单引号、未引号键名等）
  if (!parsed) {
    try {
      const fixed = repairJsonString(stripped)
      parsed = JSON.parse(fixed) as Record<string, unknown>
    } catch {}
  }

  // 第 3 次尝试：先用平衡花括号提取，再修补
  if (!parsed) {
    const rawJsonStr = extractBalancedJsonObject(stripped)
    if (rawJsonStr) {
      try {
        const fixed = repairJsonString(rawJsonStr)
        parsed = JSON.parse(fixed) as Record<string, unknown>
      } catch {}
    }
  }

  // 第 4 次尝试：尝试修复"字符串内未转义双引号"这种最棘手的畸形
  if (!parsed) {
    const recovered = recoverUnescapedQuotesJson(stripped)
    if (recovered) {
      try {
        parsed = JSON.parse(recovered) as Record<string, unknown>
      } catch {}
    }
  }

  // 第 5 次尝试：再用宽松正则兜底
  if (!parsed) {
    const fallbackMatch = stripped.match(/\{[\s\S]*\}/)
    if (fallbackMatch) {
      try {
        const fixed = repairJsonString(fallbackMatch[0])
        parsed = JSON.parse(fixed) as Record<string, unknown>
      } catch {}
    }
  }

  // 第 6 次尝试：截断 JSON 兜底——模型因 max_tokens 限制导致 JSON 未写完就被截断。
  // 这种情况 finalText 末尾不是 } 也不是 ]，而是被切在某个对象字段中间。
  // 策略：从后往前找到最后一个完整的键值对（以 `,` 或 `:` 结尾也算半截），
  // 截断位置若是字符串/键未闭合则补 `,`，再按当前栈状态补齐 } 与 ]。
  if (!parsed) {
    const recovered = recoverTruncatedJson(stripped)
    if (recovered) {
      try {
        parsed = JSON.parse(recovered) as Record<string, unknown>
      } catch {}
    }
  }

  // 所有尝试均失败：降级为带 warning 的占位结果，同时把模型实际输出写入控制台便于排查
  if (!parsed) {
    console.warn(`[DimensionReview] ${dimension.key} 无法解析模型输出为 JSON。原始 finalText 长度=${finalText.length}，前 500 字符：\n`, finalText.slice(0, 500))
    return {
      dimensionKey: dimension.key,
      score: 60,
      status: "medium",
      summary: `模型未返回标准 JSON，原始内容摘要：${finalText.slice(0, 300)}`,
      thinking: formatDimensionThinking(dimension, thinking + "\n\n### 原始输出\n" + finalText),
      issues: [{
        severity: "warning",
        type: dimension.key,
        dimensionKey: dimension.key,
        message: "模型输出格式未能被严格解析为结构化数据，请参考思考过程。",
        evidence: "",
        relatedMemory: "",
        suggestion: "建议尝试更换模型或重新审查；如持续失败，可在开发者工具控制台查看模型原始输出。",
        impact: "部分结构化指标可能不够精确。",
        rewriteTarget: "",
      }],
    }
  }

  const issues = Array.isArray(parsed.issues) ? (parsed.issues as Record<string, unknown>[]) : []
  return {
    dimensionKey: dimension.key,
    score: normalizeScore(parsed.score),
    status: validateStatus(parsed.status, issues.length),
    summary: String(parsed.summary || "审查完成"),
    thinking: formatDimensionThinking(dimension, thinking),
    issues: issues.map((item) => normalizeIssue(dimension.key, item)),
  }
}

/**
 * 用括号栈匹配首位最外层平衡的 JSON 对象片段。
 * 能在模型输出 "...说明文字... { ...json... } 后续说明" 时，精准取出中间 JSON。
 */
function extractBalancedJsonObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start === -1) return null
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escape) {
        escape = false
      } else if (ch === "\\") {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === "{") {
      depth += 1
    } else if (ch === "}") {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

/**
 * 修复模型最棘手的畸形：JSON 字符串值里写了未转义的双引号。
 * 例如："evidence": "他说"你过来"。
 * 思路：把字符串值里所有未成对出现的 " 转义为 \"。
 * 实现采用状态机：跟踪是否处于字符串内、字符串内是否刚被转义。
 */
function recoverUnescapedQuotesJson(raw: string): string | null {
  // 仅当输入确实是 JSON 对象开头才尝试
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{")) return null
  let out = ""
  let inString = false
  let escape = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (!inString) {
      out += ch
      if (ch === '"') inString = true
      continue
    }
    // 在字符串内
    if (escape) {
      out += ch
      escape = false
      continue
    }
    if (ch === "\\") {
      out += ch
      escape = true
      continue
    }
    if (ch === '"') {
      // 判断这个 " 是字符串结束符还是字符串内部的未转义双引号。
      // 规则：如果后面紧跟的是 : , } ] 之一的字符（可前置空白），认为是结束符；否则视为内部畸形双引号，转义之。
      let j = i + 1
      while (j < trimmed.length && /\s/.test(trimmed[j])) j += 1
      const next = trimmed[j]
      if (next === ":" || next === "," || next === "}" || next === "]" || next === undefined) {
        out += ch
        inString = false
      } else {
        out += '\\"'
      }
      continue
    }
    out += ch
  }
  return out
}

/**
 * 截断 JSON 兜底器。当模型因 max_tokens 限制导致 JSON 未写完就被截断时，
 * 通过状态机扫描栈，自动补齐未闭合的 } 与 ]，并尽量修复半截字段。
 */
function recoverTruncatedJson(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{")) return null

  // 简化栈扫描：跟踪是否在字符串内、对象栈与数组栈
  let inString = false
  let escape = false
  const stack: ("{" | "[")[] = []

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") stack.push("{")
    else if (ch === "[") stack.push("[")
    else if (ch === "}" || ch === "]") stack.pop()
  }

  // 若扫描后栈为空，说明本就没被截断，跳过此兜底
  if (stack.length === 0) return null

  // 检查末尾是否停在字符串中间或字段半截状态
  let repaired = trimmed

  // 1) 若末尾在字符串中间，闭合字符串
  if (inString) {
    repaired += '"'
  }

  // 2) 检查末尾是不是停在 "key": value 的字段半截上
  //    例如 `"evidence": "正文片段` 或 `"evidence":` 或 `"evid`
  //    - 若以 `:` 结尾，补一个占位值
  //    - 若末尾键独立无 `:`，直接当作没写这个字段，删除末尾的逗号或键
  //    - 若停在 value 中间，已经处理过字符串情况；其他原值先不动

  // 去除末尾不完整的 token：去掉末尾的悬挂 `,` 与空白
  repaired = repaired.replace(/,\s*$/, "")

  // 3) 按栈逆序补齐 } 和 ]
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    repaired += stack[i] === "{" ? "}" : "]"
  }

  // 4) 删除可能因闭合产生的新悬挂逗号
  repaired = repaired.replace(/,\s*([}\]])/g, "$1")

  return repaired
}

/**
 * 容忍模型常见不规范 JSON 写法，尝试修补为可解析 JSON。
 * 涵盖：末尾悬挂逗号、单引号→双引号、未加引号的键名、行内注释、键值之间多余字符等。
 */
function repairJsonString(raw: string): string {
  let s = raw

  // 去除 // 单行注释与 /* */ 块注释
  s = s.replace(/\/\/[^\n\r]*/g, "")
  s = s.replace(/\/\*[\s\S]*?\*\//g, "")

  // 去除字符串字面量以外的单引号，统一为双引号
  // 先把合法双引号字符串保护起来，避免误伤
  const placeholders: string[] = []
  s = s.replace(/"(?:\\.|[^"\\])*"/g, (m) => {
    placeholders.push(m)
    return `\u0000${placeholders.length - 1}\u0000`
  })

  // 单引号字符串 → 双引号字符串
  s = s.replace(/'(?:\\.|[^'\\])*'/g, (m) => {
    const inner = m.slice(1, -1).replace(/"/g, '\\"')
    return `"${inner}"`
  })

  // 未加引号的键名 → "key":
  s = s.replace(/([{,]\s*)([a-zA-Z_$][a-zA-Z0-9_$]*)(\s*:)/g, '$1"$2"$3')

  // 去除键值对之间的多余字符（例如 : 和值之间出现多个冒号）
  s = s.replace(/:\s*:/g, ":")

  // 去除对象/数组末尾的悬挂逗号
  s = s.replace(/,\s*([}\]])/g, "$1")

  // 还原被保护的双引号字符串
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)])

  return s
}

function normalizeIssue(dimensionKey: SixReviewDimensionKey, item: Record<string, unknown>): DimensionReviewIssue {
  const evidence = String(item.evidence || "")
  return {
    severity: validateSeverity(item.severity),
    type: String(item.type || dimensionKey),
    dimensionKey,
    message: String(item.message || ""),
    evidence,
    relatedMemory: String(item.relatedMemory || ""),
    suggestion: String(item.suggestion || ""),
    impact: String(item.impact || ""),
    rewriteTarget: String(item.rewriteTarget || evidence),
  }
}

function buildFailedDimensionResult(
  dimension: SixReviewDimensionDefinition,
  error: unknown,
): DimensionReviewResult {
  const message = error instanceof Error ? error.message : "未知错误"
  return {
    dimensionKey: dimension.key,
    score: 0,
    status: "error",
    summary: `${dimension.label}审查失败：${message}`,
    thinking: formatDimensionThinking(dimension, `审查失败：${message}`),
    issues: [{
      severity: "error",
      type: dimension.key,
      dimensionKey: dimension.key,
      message: `${dimension.label}审查失败：${message}`,
      evidence: "",
      relatedMemory: "",
      suggestion: "请检查模型设置后重新审查此维度。",
      impact: "该维度暂时没有可用审查结果。",
      rewriteTarget: "",
    }],
  }
}

function formatDimensionThinking(dimension: SixReviewDimensionDefinition, content: string): string {
  return `## ${dimension.label}\n${content.trim()}`
}

function normalizeScore(value: unknown): number {
  const score = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(score)) return 0
  return Math.max(0, Math.min(100, Math.round(score)))
}

function validateStatus(value: unknown, issueCount: number): DimensionReviewStatus {
  if (value === "error" || value === "high" || value === "medium" || value === "low" || value === "pass") {
    return value
  }
  return issueCount === 0 ? "pass" : "medium"
}

function validateSeverity(value: unknown): "error" | "warning" | "info" {
  if (value === "error" || value === "warning" || value === "info") return value
  return "warning"
}
