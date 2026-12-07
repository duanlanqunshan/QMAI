import type { LlmConfig } from "@/stores/wiki-store"
import { isAzureOpenAiEndpoint } from "@/lib/azure-openai"
import { getProviderConfig, type RequestOverrides } from "./llm-providers"
import { getHttpFetch, isFetchNetworkError } from "./tauri-fetch"
import { countReasoningCharsInLine, extractReasoningTextFromLine } from "./reasoning-detector"
import { resolveRuntimeLocalCliConfig } from "./local-cli-config"
import { ReasoningOnlyResponseError } from "./llm-errors"

export type { ChatMessage, RequestOverrides } from "./llm-providers"
export { isFetchNetworkError } from "./tauri-fetch"

export interface StreamCallbacks {
  onToken: (token: string) => void
  onReasoningToken?: (token: string) => void
  /**
   * 流结束回调。
   * - 正常结束：info.finishReason 取自 provider 末段 chunk 的 stop 信号
   *   （OpenAI: `finish_reason`、Anthropic: `stop_reason`、Gemini: `finishReason`）；
   *   未知 provider 或本地 CLI 透传可能为 undefined。
   * - 用户/超时取消：仍调 onDone，info 为 undefined。
   * - 错误：调 onError，不调 onDone。
   *
   * 常见 finishReason 取值：
   *   - "stop"        模型自然结束（正常）
   *   - "length"      max_tokens 用尽，输出被截断（关键信号，调用方应提示用户）
   *   - "content_filter" 内容被过滤
   *   - "tool_use"     主动调用工具
   *
   * 旧的 `onDone: () => void` 仍可调用——info 为可选参数，向后兼容。
   */
  onDone: (info?: { finishReason?: string }) => void
  onError: (error: Error) => void
}

// Lazy import keeps the Tauri event/invoke bindings out of bundles that
// never touch the subprocess provider (e.g. vitest with a fetch mock).
async function streamViaClaudeCodeCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./claude-cli-transport")
  return mod.streamClaudeCodeCli(config, messages, callbacks, signal, requestOverrides)
}

async function streamViaCodexCli(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) {
  const mod = await import("./codex-cli-transport")
  return mod.streamCodexCli(config, messages, callbacks, signal, requestOverrides)
}

const NETWORK_RETRY_DELAYS_MS = [30_000, 60_000, 90_000, 120_000]
export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 30 * 60 * 1000

/**
 * 首 token 超时：连接已建立，但服务端在此时长内没有吐出任何内容（含 reasoning）时提前失败。
 *
 * 场景（2026-11-05）：NVIDIA NIM 等免费通道排队/冷启动可能几十秒无首字；旧行为是等到
 * 调用方自己的总超时后静默返回空结果，用户只看到"未返回内容"这种难懂的报错。
 * 现在改为明确报"首字响应超时"，并让真正的死连接更快暴露。
 */
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 90 * 1000

/**
 * SSE stream terminator markers across the providers we support.
 *
 * Why this exists: OpenAI-compatible parsers (parseOpenAiLine /
 * parseResponsesLine) return `null` for the `data: [DONE]` sentinel
 * instead of signaling end-of-stream. Gemini's parser does the same
 * for its `finishReason` event. Anthropic emits a `message_stop` event
 * and similarly lets the parser drop it as `null`.
 *
 * Without this check, the reader loop keeps calling `reader.read()`
 * after the terminator has arrived, waiting for the provider or proxy
 * to close the HTTP body. Most well-behaved endpoints do close it
 * quickly, but some intermediate proxies (and certain misbehaving
 * OpenAI-compatible relays) hold the body open anyway — which surfaces
 * to users as "still generating" for tens of minutes until the 30-min
 * backstop fires. Detecting the terminator and cancelling the reader
 * lets us end the stream deterministically as soon as the upstream
 * told us it is done.
 */
function isStreamTerminatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.startsWith("data:")) return false
  const data = trimmed.slice(5).trim()
  if (data === "[DONE]") return true
  // Anthropic Messages API emits these terminal event types; the
  // anthropic parser returns null for them but the upstream body may
  // not close promptly.
  if (data === "event: message_stop" || data.startsWith('{"type":"message_stop"')) return true
  return false
}

/**
 * 启发式从 SSE chunk 行里抽 provider 末段 finish_reason / stop_reason / finishReason。
 * 支持：
 *   - OpenAI 兼容：`"finish_reason":"stop"` / `"finish_reason":"length"` 出现在最后 chunk 的 choices[].finish_reason
 *   - Anthropic：`message_delta` 事件里 `"stop_reason":"end_turn"` / `"stop_reason":"max_tokens"`
 *   - Gemini：`"finishReason":"STOP"` 出现在最后 chunk 的 candidates[].finishReason
 *
 * 输入是 strip 掉 `data: ` 前缀后的 JSON 字符串。非 JSON / 不含该字段返回 undefined。
 *
 * 这一层是有意做成纯字符串探针，不依赖任何 provider 类型契约：
 * OpenAI-compatible 中转/Gemini/Anthropic 三家字段名都不一样，强行加接口反而脆。
 * 实际 SSE chunk 里 finish_reason 字段名稳定，JSON.parse 之后探三个 key 即可，
 * parse 失败就当没有，永远不抛错。
 */
function tryExtractFinishReasonFromLine(line: string): string | undefined {
  const data = line.startsWith("data:") ? line.slice(5).trim() : line.trim()
  if (!data || data === "[DONE]" || !data.startsWith("{")) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return undefined
  }
  if (!payload || typeof payload !== "object") return undefined
  const candidates: unknown[] = []
  // 直挂顶层（罕见）
  candidates.push(payload)
  // Anthropic 的 message_delta 事件：{ type: "message_delta", delta: { stop_reason, stop_sequence } }
  // Gemini/OpenAI 都把信号挂在 choices / candidates 数组的元素里。
  for (const key of ["choices", "candidates", "delta", "message", "usage"]) {
    const arr = (payload as Record<string, unknown>)[key]
    if (Array.isArray(arr)) {
      for (const item of arr) candidates.push(item)
    } else if (arr && typeof arr === "object") {
      candidates.push(arr)
    }
  }
  for (const c of candidates) {
    if (!c || typeof c !== "object") continue
    const rec = c as Record<string, unknown>
    const v =
      rec["finish_reason"] ?? rec["stop_reason"] ?? rec["finishReason"] ?? rec["_stopReason"]
    if (typeof v === "string" && v.length > 0) return v
  }
  return undefined
}


export function shouldRetryWithBrowserFetch(errorDetail: string): boolean {
  return /client not allowed/i.test(errorDetail) && /tauri-plugin-http/i.test(errorDetail)
}

function parseLines(chunk: Uint8Array, buffer: string, decoder: TextDecoder): [string[], string] {
  const text = buffer + decoder.decode(chunk, { stream: true })
  const lines = text.split("\n")
  const remaining = lines.pop() ?? ""
  return [lines, remaining]
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timeoutId)
      resolve(false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function streamChat(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  /**
   * Wire-agnostic sampling knobs. The provider's buildBody() translates
   * these into its native schema — OpenAI-style wires accept them at
   * the top level ({temperature: 0.1}), Gemini nests them under
   * generationConfig with renamed keys ({generationConfig: {temperature: 0.1}}).
   * Previously we spread them onto the body here, which broke Gemini
   * with "Unknown name 'temperature': Cannot find field." HTTP 400.
   */
  requestOverrides?: RequestOverrides,
): Promise<void> {
  if (signal?.aborted) { callbacks.onDone(); return }
  const runtimeConfig = await resolveRuntimeLocalCliConfig(config)
  if (signal?.aborted) { callbacks.onDone(); return }
  const { onToken, onError } = callbacks
  // onDone 在多处分支被调用（正常结束 / 用户取消 / abort / timeout-after-retry）。
  // 我们把实际"模型自然停止"信号抽到 finishReason 局部，仅在正常路径回传；
  // 取消/timeout 路径仍调 onDone() 不带 info，让 onDone(info?) 的可选语义保持简单。
  const onDone = callbacks.onDone
  let finishReason: string | undefined

  // Claude Code CLI uses a subprocess transport (stdin/stdout), not
  // HTTP. Dispatch before getProviderConfig — that function throws for
  // this provider because it has no URL/headers.
  if (runtimeConfig.provider === "claude-code") {
    return streamViaClaudeCodeCli(runtimeConfig, messages, callbacks, signal, requestOverrides)
  }

  if (runtimeConfig.provider === "codex-cli") {
    return streamViaCodexCli(runtimeConfig, messages, callbacks, signal, requestOverrides)
  }

  const providerConfig = getProviderConfig(runtimeConfig)

  // Combined abort: (a) user cancel, (b) our long-horizon timeout.
  // The long timeout is a backstop for truly stuck requests; it's NOT
  // what fires when a user sees "Timeout" after 2 seconds — that is
  // almost always a fast network failure (DNS, TLS, 404, refused) that
  // WebKit surfaces as a generic "Load failed". We track whether the
  // backstop actually fired so we can tell the two apart in the error.
  const timeoutMs = DEFAULT_LLM_REQUEST_TIMEOUT_MS // 30 min — generous backstop for huge-context reasoning models
  let combinedSignal = signal
  let timeoutController: AbortController | undefined
  let timeoutFired = false
  // 首 token 超时（见 DEFAULT_FIRST_TOKEN_TIMEOUT_MS）：连接建立后迟迟无首字时提前失败。
  let firstTokenController: AbortController | undefined
  let firstTokenTimedOut = false
  let firstTokenTimerId: ReturnType<typeof setTimeout> | undefined

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const onUserAbort = () => {
    clearTimeout(timeoutId)
    timeoutController?.abort()
  }
  try {
  if (typeof AbortSignal.timeout === "function") {
    timeoutController = new AbortController()
    timeoutId = setTimeout(() => {
      timeoutFired = true
      timeoutController?.abort()
    }, timeoutMs)

    if (signal) {
      signal.addEventListener("abort", onUserAbort, { once: true })
    }
    // 首 token 超时通过桥接汇入 timeoutController，使读取循环的 combinedSignal 检查即可感知。
    firstTokenController = new AbortController()
    firstTokenController.signal.addEventListener(
      "abort",
      () => { timeoutController?.abort() },
      { once: true },
    )
    combinedSignal = timeoutController.signal
  }

  const body = providerConfig.buildBody(messages, requestOverrides)
  const requestInit: RequestInit = {
    method: "POST",
    headers: providerConfig.headers,
    body: JSON.stringify(body),
    signal: combinedSignal,
  }

  let response: Response
  try {
    const httpFetch = await getHttpFetch()
    let attempt = 0
    while (true) {
      if (combinedSignal?.aborted) throw new DOMException("请求已取消", "AbortError")
      try {
        response = await httpFetch(providerConfig.url, requestInit)
        if (response.ok) {
          break
        }
        if ([502, 503, 504].includes(response.status)) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`)
        }
        break
      } catch (err) {
        if (signal?.aborted || combinedSignal?.aborted) throw err
        const isTransientHttp = err instanceof Error && /HTTP (502|503|504)/.test(err.message)
        const isNetErr = isFetchNetworkError(err)
        if (!isNetErr && !isTransientHttp) throw err
        if (timeoutFired) throw err
        
        const retryDelay = isTransientHttp
          ? [2000, 5000, 10000][attempt]
          : NETWORK_RETRY_DELAYS_MS[attempt]
          
        if (retryDelay === undefined) {
          if (isTransientHttp) throw err
          throw new Error(
            `无法连接到模型接口：软件已自动等待并重试，但仍然连接失败。` +
            `常见原因是网络不稳定、代理不可用、接口地址无法访问、服务商网关暂时中断，或本机网络环境阻断了访问。` +
            `请检查网络、代理和接口地址后再重试。接口地址：${providerConfig.url}`,
          )
        }
        attempt += 1
        const shouldContinue = await waitForRetry(retryDelay, combinedSignal)
        if (!shouldContinue) throw err
      }
    }
  } catch (err) {
    if (signal?.aborted || (combinedSignal?.aborted && !timeoutFired)) {
      onDone()
      return
    }
    if (err instanceof Error && err.name === "AbortError") {
      // Backstop timeout aborted the request (we tracked this via
      // timeoutFired); treat it as a real timeout rather than a cancel.
      if (timeoutFired) {
        onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
        return
      }
      onDone()
      return
    }
    if (isFetchNetworkError(err)) {
      if (timeoutFired) {
        onError(new Error(`Request timed out after ${Math.round(timeoutMs / 60000)} min. Try a faster model or a smaller context.`))
        return
      }
      // Fast fetch failure: DNS, TLS handshake, connection refused,
      // wrong endpoint, CORS preflight rejection, etc. All webviews
      // collapse this class of failure into an opaque error — point
      // users at the likely cause (endpoint / key / connectivity).
      onError(new Error(`网络连接中断，请检查网络、代理或接口地址后重试。接口地址：${providerConfig.url}`))
      return
    }
    onError(err instanceof Error ? err : new Error(String(err)))
    return
  }

  if (!response.ok) {
    let errorDetail = `HTTP ${response.status}: ${response.statusText}`
    try {
      const body = await response.text()
      if (body) errorDetail += ` — ${body}`
    } catch {
      // ignore body read failure
    }
    if (
      response.status === 404 &&
      (runtimeConfig.provider === "azure" ||
        (runtimeConfig.provider === "custom" && isAzureOpenAiEndpoint(runtimeConfig.customEndpoint)))
    ) {
      onError(
        new Error(
          `${errorDetail}。Azure OpenAI 返回 404 通常表示部署名称不正确。请确认模型栏填写的是 Azure deployment name，而不是模型 SKU；接口地址填写 https://<resource>.openai.azure.com 或包含 /openai/deployments/<deployment-name> 的地址。`,
        ),
      )
      return
    }
    if (shouldRetryWithBrowserFetch(errorDetail) && typeof globalThis.fetch === "function") {
      try {
        response = await globalThis.fetch(providerConfig.url, requestInit)
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)))
        return
      }

      if (!response.ok) {
        let retryErrorDetail = `HTTP ${response.status}: ${response.statusText}`
        try {
          const retryBody = await response.text()
          if (retryBody) retryErrorDetail += ` — ${retryBody}`
        } catch {
          // ignore body read failure
        }
        onError(new Error(retryErrorDetail))
        return
      }
    } else {
      onError(new Error(errorDetail))
      return
    }
  }

  if (!response.body) {
    onError(new Error("Response body is null"))
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let lineBuffer = ""

  // Diagnostic counters. Some OpenAI-compatible endpoints stream
  // chain-of-thought through a `reasoning_content` (DeepSeek-R1,
  // Kimi K2.x) or `reasoning` (Qwen-flavored deployments) field
  // and only put the actual answer in `delta.content` after
  // thinking ends. Misbehaving endpoints sometimes emit kilobytes
  // of reasoning and end the stream with no content at all,
  // leaving the user with a silent empty analysis. We track the
  // two channels separately so the stream-end path can tell the
  // difference between "model said nothing" and "model thought
  // out loud but never produced an answer". See reasoning-
  // detector.ts.
  let contentCharsEmitted = 0
  let reasoningCharsObserved = 0
  const clearFirstTokenTimer = () => {
    if (firstTokenTimerId) {
      clearTimeout(firstTokenTimerId)
      firstTokenTimerId = undefined
    }
  }
  const recordToken = (text: string) => {
    clearFirstTokenTimer()
    contentCharsEmitted += text.length
    onToken(text)
  }
  const recordReasoning = (line: string) => {
    const reasoningParts = extractReasoningTextFromLine(line)
    if (reasoningParts.length > 0) clearFirstTokenTimer()
    for (const part of reasoningParts) {
      callbacks.onReasoningToken?.(part)
    }
  }

  // 首 token 计时：连接已就绪，若 90 秒内没有任何内容（含 reasoning）则判定首字超时，
  // 走明确错误而不是静默空结果。
  if (typeof AbortSignal.timeout === "function") {
    firstTokenTimerId = setTimeout(() => {
      if (contentCharsEmitted === 0 && reasoningCharsObserved === 0 && !combinedSignal?.aborted) {
        firstTokenTimedOut = true
        firstTokenController?.abort()
      }
    }, DEFAULT_FIRST_TOKEN_TIMEOUT_MS)
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (combinedSignal?.aborted) throw new DOMException("请求已取消", "AbortError")

      if (done) {
        lineBuffer += decoder.decode()
        if (lineBuffer.trim()) {
          const trimmed = lineBuffer.trim()
          finishReason = tryExtractFinishReasonFromLine(trimmed) ?? finishReason
          reasoningCharsObserved += countReasoningCharsInLine(trimmed)
          recordReasoning(trimmed)
          const token = providerConfig.parseStream(trimmed)
          if (token !== null) recordToken(token)
        }
        break
      }

      const [lines, remaining] = parseLines(value, lineBuffer, decoder)
      lineBuffer = remaining

      let terminatorSeen = false
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (isStreamTerminatorLine(trimmed)) {
          terminatorSeen = true
        }
        // 抽 provider 末段 chunk 的 finish 信号（OpenAI finish_reason / Anthropic stop_reason / Gemini finishReason）。
        // 启发式纯字符串探针；漏抽不致命，抓住就用来走「层4 截断告警」。
        // 保留最后一个非空值——一般只出现在最后那一两个 chunk。
        const extracted = tryExtractFinishReasonFromLine(trimmed)
        if (extracted) finishReason = extracted
        reasoningCharsObserved += countReasoningCharsInLine(trimmed)
        recordReasoning(trimmed)
        const token = providerConfig.parseStream(trimmed)
        if (token !== null) recordToken(token)
      }

      // The provider signaled end-of-stream via `[DONE]` /
      // `message_stop`. End the reader now rather than waiting for
      // the upstream body to close; that close can be delayed by
      // proxies and hold generation open for tens of minutes.
      if (terminatorSeen) {
        try {
          await reader.cancel()
        } catch {
          // ignore cancel failure — releasing lock below
        }
        break
      }
    }

    // Stream ended cleanly. If the model produced thinking tokens
    // but no actual answer, surface that as a clear diagnostic
    // instead of letting the caller silently see "" (which usually
    // surfaces several layers up as "analysis not available" with
    // no clue why). Threshold guards against single-stray-byte
    // false positives from spurious empty `reasoning:""` deltas.
    const REASONING_DIAGNOSTIC_THRESHOLD = 200
    if (
      contentCharsEmitted === 0 &&
      reasoningCharsObserved >= REASONING_DIAGNOSTIC_THRESHOLD
    ) {
      const sentBody = body && typeof body === "object" ? body as Record<string, unknown> : {}
      onError(
        new ReasoningOnlyResponseError({
          reasoningChars: reasoningCharsObserved,
          finishReason,
          outputBudget: [
            sentBody.max_tokens,
            sentBody.max_completion_tokens,
            sentBody.max_output_tokens,
            (sentBody.generationConfig as Record<string, unknown> | undefined)?.maxOutputTokens,
          ].find((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0),
        }),
      )
      return
    }

    onDone({ finishReason })
  } catch (err) {
    if (firstTokenTimedOut) {
      onError(new Error(
        `模型已连接，但 ${Math.round(DEFAULT_FIRST_TOKEN_TIMEOUT_MS / 1000)} 秒内没有返回任何内容（首字响应超时）。`
        + `常见原因是该服务排队/负载高，或该模型在服务端暂不可用；可稍后重试或更换模型。`,
      ))
      return
    }
    if (timeoutFired) {
      onError(new Error(`模型请求超过 ${Math.round(timeoutMs / 60000)} 分钟，已停止。`))
      return
    }
    if (err instanceof Error && (err.name === "AbortError" || (signal?.aborted))) {
      onDone()
      return
    }
    if (isFetchNetworkError(err)) {
      // Stream reader threw a network error mid-response (connection
      // dropped, server closed early, network blip). Same message
      // regardless of whether the webview is WebKit or Chromium.
      onError(new Error("Connection lost during streaming. Try again."))
      return
    }
    onError(err instanceof Error ? err : new Error(String(err)))
  } finally {
    reader.releaseLock()
  }
  } finally {
    if (firstTokenTimerId) clearTimeout(firstTokenTimerId)
    clearTimeout(timeoutId)
    signal?.removeEventListener("abort", onUserAbort)
  }
}

export async function fetchChatCompletion(
  config: LlmConfig,
  messages: import("./llm-providers").ChatMessage[],
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
): Promise<string> {
  const runtimeConfig = await resolveRuntimeLocalCliConfig(config)
  const providerConfig = getProviderConfig(runtimeConfig)

  const body = providerConfig.buildBody(messages, { ...requestOverrides, stream: false })
  const requestInit: RequestInit = {
    method: "POST",
    headers: {
      ...providerConfig.headers,
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal,
  }

  let response: Response
  let attempt = 0
  const httpFetch = await getHttpFetch()
  while (true) {
    try {
      response = await httpFetch(providerConfig.url, requestInit)
      if (response.ok) {
        break
      }
      if ([502, 503, 504].includes(response.status)) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }
      break
    } catch (err) {
      if (signal?.aborted) throw err
      const isTransientHttp = err instanceof Error && /HTTP (502|503|504)/.test(err.message)
      const isNetErr = isFetchNetworkError(err)
      if (!isNetErr && !isTransientHttp) throw err
      
      const retryDelay = isTransientHttp
        ? [2000, 5000, 10000][attempt]
        : NETWORK_RETRY_DELAYS_MS[attempt]
        
      if (retryDelay === undefined) {
        if (isTransientHttp) throw err
        throw new Error(
          `无法连接到模型接口：软件已自动等待并重试，但仍然连接失败。` +
          `常见原因是网络不稳定、代理不可用、接口地址无法访问、服务商网关暂时中断，或本机网络环境阻断了访问。` +
          `请检查网络、代理和接口地址后再重试。接口地址：${providerConfig.url}`,
        )
      }
      attempt += 1
      const shouldContinue = await waitForRetry(retryDelay, signal)
      if (!shouldContinue) throw err
    }
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}: ${response.statusText}`
    try {
      const text = await response.text()
      if (text) detail += ` — ${text}`
    } catch { /* ignore */ }
    throw new Error(detail)
  }

  const contentType = response.headers.get("content-type") ?? ""
  const text = await response.text()

  if (/\/json/i.test(contentType) || text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string }; delta?: { content?: string } }>
        error?: { message?: string }
      }
      if (parsed.error?.message) {
        throw new Error(`模型接口返回错误：${parsed.error.message}`)
      }
      const choices = parsed.choices ?? []
      if (choices.length === 0) {
        throw new Error("服务端返回了空的 choices 数组。这通常意味着该模型在服务端暂时不可用、未部署或配置错误。")
      }
      const content = choices[0]?.message?.content ?? choices[0]?.delta?.content ?? ""
      const trimmed = content.trim()
      if (!trimmed) {
        throw new Error("模型已连接，但非流式响应中没有可用内容。")
      }
      return trimmed
    } catch (err) {
      if (err instanceof Error && (err.message.includes("非流式响应") || err.message.includes("choices") || err.message.includes("模型接口返回错误"))) throw err
      throw new Error(`非流式响应 JSON 解析失败：${text.slice(0, 200)}`)
    }
  }

  const lines = text.split("\n").filter((l) => l.startsWith("data: ") && l.trim() !== "data: [DONE]")
  let content = ""
  for (const line of lines) {
    const token = providerConfig.parseStream(line.trim())
    if (token !== null) content += token
  }
  const trimmed = content.trim()
  if (!trimmed) {
    throw new Error("模型已连接，但响应中没有可用内容。")
  }
  return trimmed
}
