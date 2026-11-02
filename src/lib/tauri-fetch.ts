/**
 * Shared HTTP helpers routed through Tauri's Rust-backed plugin so
 * third-party endpoints that don't set browser-friendly CORS headers
 * still work. Every part of the app that hits a user-configured URL
 * (LLM chat, embedding, web search, anything new) should import from
 * here rather than call `fetch` directly.
 *
 * Why it matters:
 *  - MiniMax's /anthropic endpoint: CORS allow-headers omits x-api-key
 *  - Volcengine Ark /api/coding/v3: CORS omits Authorization entirely
 *  - Any enterprise / on-prem gateway that doesn't anticipate browser
 *    origins — a common shape across domestic Chinese clouds
 *
 * In unit tests (vitest / node), the plugin's browser-only globals
 * aren't available; `getHttpFetch` lazily imports and falls back to
 * `globalThis.fetch` so helper functions in this file can be imported
 * from any environment without crashing at module load.
 */

let pluginFetchPromise: Promise<typeof globalThis.fetch> | null = null
let httpStreamFetchPromise: Promise<typeof globalThis.fetch | null> | null = null

/**
 * True when running outside a browser / webview (vitest, SSR, any
 * Node-based tooling). The Tauri plugin is importable in Node
 * (resolution succeeds) but its internals reach for `window` at call
 * time, so we must avoid invoking it — guard BEFORE the dynamic
 * import rather than trying to .catch() an error that happens later.
 */
const isNodeEnv = typeof window === "undefined"
const isTauriEnv = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

async function getPluginFetch(): Promise<typeof globalThis.fetch> {
  if (!pluginFetchPromise) {
    if (isNodeEnv || !isTauriEnv()) {
      pluginFetchPromise = Promise.resolve(globalThis.fetch.bind(globalThis))
    } else {
      pluginFetchPromise = (async () => {
        try {
          const m = await import("@tauri-apps/plugin-http")
          return m.fetch as unknown as typeof globalThis.fetch
        } catch {
          return globalThis.fetch.bind(globalThis)
        }
      })()
    }
  }
  return pluginFetchPromise
}

async function getHttpStreamFetch(): Promise<((typeof globalThis.fetch) | null)> {
  if (!httpStreamFetchPromise) {
    if (isNodeEnv || !isTauriEnv()) {
      httpStreamFetchPromise = Promise.resolve(null)
    } else {
      httpStreamFetchPromise = (async () => {
        try {
          const { getHttpStreamFetchIfAvailable } = await import("./http-stream-client")
          return getHttpStreamFetchIfAvailable()
        } catch {
          return null
        }
      })()
    }
  }
  return httpStreamFetchPromise
}

/**
 * Returns a fetch function that routes through Tauri's HTTP plugin in
 * production, falling back to the platform's native fetch in non-Tauri
 * environments (tests / SSR / storybook). Call this once per request:
 *
 *   const httpFetch = await getHttpFetch()
 *   const response = await httpFetch(url, opts)
 *
 * The promise is cached, so repeated calls don't re-import the plugin.
 */
export function getHttpFetch(): Promise<typeof globalThis.fetch> {
  return Promise.resolve(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isNodeEnv && isTauriEnv()) {
      try {
        const url = typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
        const { shouldUseHttpStreamFetch } = await import("./http-stream-client")
        if (shouldUseHttpStreamFetch(url, init)) {
          const streamFetch = await getHttpStreamFetch()
          if (streamFetch) return streamFetch(input, init)
        }
      } catch {
        // Fallback to plugin/native fetch below.
      }
    }

    const pluginFetch = await getPluginFetch()
    return pluginFetch(input, init)
  }) as Promise<typeof globalThis.fetch>
}

export function resetHttpFetchForTests(): void {
  pluginFetchPromise = null
  httpStreamFetchPromise = null
}

/**
 * Detect fetch-level network failures across Tauri's different webview
 * backends. Each platform phrases the same failure class differently:
 *
 *   macOS / iOS (WebKit):       Error,  message === "Load failed"
 *   Windows    (Edge WebView2): TypeError, message === "Failed to fetch"
 *   Linux      (WebKitGTK):     Error,  message === "Load failed"
 *
 * They all collapse DNS / TLS / connection-refused / CORS-preflight
 * into a single opaque error with no structured detail. The only
 * reliable cross-platform signal is "not an AbortError AND one of
 * these generic network error shapes", which this helper centralizes.
 */
export function isFetchNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === "AbortError") return false
  // Chromium / Edge WebView2
  if (err.name === "TypeError") return true
  // WebKit (macOS / Linux GTK)
  if (err.message === "Load failed") return true
  // Chromium mid-stream drop
  if (err.message === "Failed to fetch") return true
  // Tauri plugin-http / Rust reqwest send-stage failure
  if (/error sending request for url/i.test(err.message)) return true
  if (err.message.includes("network error")) return true
  // Tauri plugin-http / Rust reqwest body read / decode failure —
  // 服务器在 SSE 流式传输中途断开 TCP 连接、代理篡改 chunk 编码，
  // 或者服务器返回的 chunked body 无法被 hyper decoder 解析时抛出。
  if (/error decoding response body/i.test(err.message)) return true
  return false
}
