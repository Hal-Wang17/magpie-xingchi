import { createHash } from "node:crypto"

export const MODEL_SPECS = {
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", context: 1050000, output: 128000, reasoning: true },
  "gpt-6.2-astra": { name: "GPT-6.2 Astra", context: 1050000, output: 128000, reasoning: true },
  "gpt-6.2-sol": { name: "GPT-6.2 Sol", context: 1050000, output: 128000, reasoning: true },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, reasoning: true },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, reasoning: true },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, reasoning: true },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, reasoning: true },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 400000, output: 128000, reasoning: true },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 400000, output: 128000, reasoning: true },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 400000, output: 128000, reasoning: true },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 400000, output: 128000, reasoning: true },
  "claude-opus-4-6": { name: "Claude Opus 4.6", context: 1000000, output: 64000, reasoning: true },
  "claude-sonnet-4-6": { name: "Claude Sonnet 4.6", context: 1000000, output: 64000, reasoning: true },
  "gemini-3.1-pro": { name: "Gemini 3.1 Pro", context: 1048576, output: 65536, reasoning: true },
  "gemini-3-flash": { name: "Gemini 3 Flash", context: 1048576, output: 65536, reasoning: true },
  "deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash", context: 131072, output: 32768, reasoning: true },
  "deepseek-v4-pro": { name: "DeepSeek V4 Pro", context: 131072, output: 32768, reasoning: true },
  "deepseek-v4-flash": { name: "DeepSeek V4 Flash", context: 131072, output: 32768, reasoning: true },
  "glm-5.4": { name: "GLM-5.4", context: 200000, output: 32768, reasoning: true },
  "kimi-k3.1-pro": { name: "Kimi K3.1 Pro", context: 262144, output: 32768, reasoning: true },
  "minimax-m4": { name: "MiniMax M4", context: 200000, output: 32768, reasoning: true },
  "qwen4-max": { name: "Qwen4 Max", context: 262144, output: 32768, reasoning: true },
}

export const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  claude: "claude-cli/2.1.357 (external, cli)",
  codex: "codex_cli_rs/0.167.0 (Mac OS 26.6.0; arm64) Apple_Terminal/455",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

export const credentialHash = key => createHash("sha256").update(key).digest("hex")

export function protocolBaseUrl(baseUrl, version = "v1") {
  const clean = String(baseUrl ?? "").replace(/\/+$/, "")
  const stripped = clean.replace(/\/v1(?:beta)?$/i, "")
  return `${stripped}/${version}`
}

export function geminiVersionedBase(baseUrl) {
  return protocolBaseUrl(baseUrl, "v1beta")
}

export function anthropicVersionedBase(baseUrl) {
  return protocolBaseUrl(baseUrl, "v1")
}

export function inferModelProtocol(modelId, supportedEndpointTypes) {
  const id = String(modelId ?? "").trim()
  const bare = id.replace(/^models\//i, "").split("/").at(-1).toLowerCase()
  const endpoints = Array.isArray(supportedEndpointTypes) ? supportedEndpointTypes.map(t => String(t).toLowerCase()) : []
  if (bare.startsWith("claude") || id.toLowerCase().startsWith("anthropic/")) return "@ai-sdk/anthropic"
  if (bare.startsWith("gemini") || id.toLowerCase().startsWith("google/")) return "@ai-sdk/google"
  if (endpoints.length > 0 && !endpoints.includes("openai")) {
    if (endpoints.includes("anthropic")) return "@ai-sdk/anthropic"
    if (endpoints.includes("gemini")) return "@ai-sdk/google"
  }
  if (/^(?:gpt|chatgpt|codex)(?:[-_.0-9]|$)/i.test(bare) || /^o[134](?:[-_.]|$)/i.test(bare) ||
      id.toLowerCase().startsWith("openai/")) return "@ai-sdk/openai"
  return "@ai-sdk/openai-compatible"
}

export function protocolForModel(modelId, baseUrl, supportedEndpointTypes) {
  const npm = inferModelProtocol(modelId, supportedEndpointTypes)
  const url = npm === "@ai-sdk/google" ? geminiVersionedBase(baseUrl) : anthropicVersionedBase(baseUrl)
  const apiId = npm === "@ai-sdk/google" ? String(modelId).replace(/^models\//i, "") : modelId
  return { npm, url, api: { id: apiId, url, npm }, provider: { npm, api: url } }
}

export function modelEntry(value, baseUrl, group, toolSupport, funded = true) {
  const id = value.id
  const spec = MODEL_SPECS[id]
  const target = protocolForModel(id, baseUrl, value.supported_endpoint_types)
  const isGptFamily = target.npm === "@ai-sdk/openai"
  const reasoning = spec?.reasoning ?? (isGptFamily || value.reasoning === true || target.npm === "@ai-sdk/anthropic" || target.npm === "@ai-sdk/google")
  const levels = ["low", "medium", "high", "xhigh", "max"]
  const maximum = levels.indexOf(group?.maxEffort)
  const efforts = maximum >= 0 ? levels.slice(0, maximum + 1) : levels
  const tools = toolSupport ?? (spec ? true : undefined)
  const rawDisplay = value.display_name && value.display_name !== id ? value.display_name : undefined
  const name = rawDisplay ?? spec?.name ?? id
  return {
    id,
    name: `${name}${group ? ` · ${group.rate}×（${group.name}）` : ""}${funded ? "" : "（余额不足）"}`,
    api: target.api,
    provider: target.provider,
    limit: { context: spec?.context ?? 128000, output: spec?.output ?? 32768 },
    reasoning,
    ...(tools === undefined ? {} : { tool_call: tools }),
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning,
      temperature: !reasoning,
      attachment: false,
      ...(tools === undefined ? {} : { toolcall: tools }),
      input: { text: true },
      output: { text: true },
    },
    variants: reasoning && target.npm !== "@ai-sdk/openai-compatible" ? Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])) : {},
    ...(group ? { rate: group.rate } : {}),
  }
}

export function createToolProbe(baseUrl, userAgent, fetchImpl = globalThis.fetch) {
  const results = new Map()
  const pending = new Map()
  return async (key, model, signal) => {
    if (inferModelProtocol(model) !== "@ai-sdk/openai") return undefined
    const scope = credentialHash(JSON.stringify([baseUrl, key, model]))
    const cached = results.get(scope)
    if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.result
    if (pending.has(scope)) return pending.get(scope)
    const task = (async () => {
      try {
        const response = await fetchImpl(`${anthropicVersionedBase(baseUrl)}/responses`, {
          method: "POST",
          redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "user-agent": userAgent || UA_PRESETS.codex },
          body: JSON.stringify({
            model,
            store: false,
            stream: true,
            max_output_tokens: 64,
            input: "Call the connectivity_check function with ok=true.",
            tools: [{
              type: "function",
              name: "connectivity_check",
              description: "Verify tool support",
              parameters: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
              strict: true,
            }],
            tool_choice: { type: "function", name: "connectivity_check" },
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        })
        if (!response.ok) {
          const text = await response.text()
          if (/(?:only supports Chat Completions|tool(?:s| calls?)?.*(?:not supported|unsupported)|does not support.*tool)/i.test(text)) return false
          return undefined
        }
        if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
          const text = await response.text()
          return text.includes('"type":"function_call"') || text.includes('"type": "function_call"') ? true : undefined
        }
        const value = await response.json()
        if (response.ok && value.output?.some(item => item.type === "function_call" && item.name === "connectivity_check")) return true
        return undefined
      } catch (error) {
        if (signal?.aborted) throw error
        return undefined
      }
    })()
    pending.set(scope, task)
    try {
      const result = await task
      if (result !== undefined) results.set(scope, { at: Date.now(), result })
      return result
    } finally { pending.delete(scope) }
  }
}
