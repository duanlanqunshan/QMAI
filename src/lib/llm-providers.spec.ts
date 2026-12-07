import { describe, expect, it } from "vitest"
import { getCustomCompatibleHeaders, getProviderConfig, withCustomOriginHeader } from "./llm-providers"
import type { LlmConfig, ReasoningMode } from "@/stores/wiki-store"

function customConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "custom",
    apiKey: "sk-test",
    model: "gpt-5.4",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "https://example.test/v1",
    maxContextSize: 204800,
    apiMode: "chat_completions",
    reasoning: { mode: "auto" },
    ...overrides,
  }
}

function requestBody(config: LlmConfig): Record<string, unknown> {
  return getProviderConfig(config).buildBody([
    { role: "user", content: "请回答。" },
  ]) as Record<string, unknown>
}

describe("llm provider reasoning options", () => {
  it("MiniMax 原生 high 思考默认额度为正文保留空间，而不是只多留一个 token", () => {
    const body = requestBody(customConfig({
      provider: "minimax",
      model: "MiniMax-M3.1-Flash",
      reasoning: { mode: "high" },
    }))

    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 8192 })
    expect(body.max_tokens).toBe(12288)
  })

  it("sends reasoning_effort for explicit custom OpenAI-compatible reasoning mode", () => {
    const body = requestBody(customConfig({ reasoning: { mode: "high" } }))

    expect(body.reasoning_effort).toBe("high")
  })

  it("enables Qwen3 thinking when explicit reasoning is enabled", () => {
    const body = requestBody(customConfig({
      model: "qwen3-235b-a22b",
      reasoning: { mode: "high" },
    }))

    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true })
    expect(body.reasoning_effort).toBe("high")
  })

  it("keeps Qwen3 thinking disabled when reasoning is off", () => {
    const body = requestBody(customConfig({
      model: "qwen3-235b-a22b",
      reasoning: { mode: "off" },
    }))

    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(body).not.toHaveProperty("reasoning_effort")
  })

  it("disables GLM thinking when reasoning is off (thinking tokens share max_tokens budget)", () => {
    const body = requestBody(customConfig({
      model: "glm-5.3-flash",
      reasoning: { mode: "off" },
    }))

    expect(body.thinking).toEqual({ type: "disabled" })
    expect(body).not.toHaveProperty("reasoning_effort")
  })

  it("sends explicit thinking enabled for GLM explicit reasoning modes without reasoning_effort", () => {
    const body = requestBody(customConfig({
      model: "glm-5.3-flash",
      reasoning: { mode: "high" },
    }))

    expect(body.thinking).toEqual({ type: "enabled" })
    expect(body).not.toHaveProperty("reasoning_effort")
  })

  it("detects GLM by z.ai endpoint even with a non-glm model name", () => {
    const body = requestBody(customConfig({
      model: "some-model",
      customEndpoint: "https://api.z.ai/api/paas/v4",
      reasoning: { mode: "off" },
    }))

    expect(body.thinking).toEqual({ type: "disabled" })
  })

  it("NIM GLM-5.3-Flash 使用原生 low 档位，保留思考及显式生成额度", () => {
    const body = getProviderConfig(customConfig({
      model: "z-ai/glm-5.3-flash",
      customEndpoint: "https://integrate.api.nvidia.com/v1",
      reasoning: { mode: "low" },
    })).buildBody([{ role: "user", content: "分类给定资料。" }], { max_tokens: 32768 }) as Record<string, unknown>

    expect(body.reasoning_effort).toBe("low")
    expect(body).not.toHaveProperty("thinking")
    expect(body.max_tokens).toBe(32768)
  })

  it.each<ReasoningMode>(["max", "custom"])("maps Responses API %s reasoning to high effort", (mode) => {
    const body = requestBody(customConfig({
      apiMode: "responses",
      customEndpoint: "https://example.test/v1",
      reasoning: mode === "custom" ? { mode, budgetTokens: 12000 } : { mode },
    }))

    expect(body.reasoning).toEqual({ effort: "high" })
  })
})

describe("custom provider headers", () => {
  it("clears Origin for remote custom gateways", () => {
    expect(getCustomCompatibleHeaders("sk-test", "https://example.test/v1/chat/completions")).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("keeps localhost Origin only for local endpoints", () => {
    expect(getCustomCompatibleHeaders("", "http://localhost:11434/v1/chat/completions")).toMatchObject({
      Origin: "http://localhost",
    })
  })

  it("preserves existing auth headers when clearing Origin", () => {
    expect(withCustomOriginHeader({ "x-api-key": "sk-test" }, "https://example.test/v1/messages")).toEqual({
      "x-api-key": "sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom OpenAI-compatible chat requests", () => {
    expect(getProviderConfig(customConfig()).headers).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom Responses API requests", () => {
    expect(getProviderConfig(customConfig({ apiMode: "responses" })).headers).toMatchObject({
      Authorization: "Bearer sk-test",
      Origin: "",
    })
  })

  it("clears Origin for actual custom Anthropic-compatible requests", () => {
    expect(getProviderConfig(customConfig({ apiMode: "anthropic_messages" })).headers).toMatchObject({
      "x-api-key": "sk-test",
      Origin: "",
    })
  })
})
