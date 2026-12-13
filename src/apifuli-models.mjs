import { createHash } from "node:crypto"

// 站点不常给出固定的内置模型清单时，host 需要至少一个占位模型；登录后由 provider.models() 动态覆盖。
export const MODEL_SPECS = {
  "gpt-4o": { name: "GPT-4o", context: 128000, output: 16384 },
  "claude-sonnet-4": { name: "Claude Sonnet 4", context: 200000, output: 64000 },
  "claude-opus-4": { name: "Claude Opus 4", context: 200000, output: 32000 },
  "gemini-2.5-pro": { name: "Gemini 2.5 Pro", context: 1000000, output: 65536 },
  "deepseek-chat": { name: "DeepSeek Chat", context: 128000, output: 8192 },
}

export const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

export const credentialHash = key => createHash("sha256").update(key).digest("hex")

export function modelEntry(value, baseUrl, group, toolSupport, funded = true) {
  const spec = MODEL_SPECS[value.id]
  // 默认视为支持思考等级（reasoning effort）；只有上游显式声明不支持时才关闭。
  // Codex 面板仅当 reasoning=true 且 variants 带档位键时才显示“思考等级”选择器。
  const reasoning = value.reasoning !== false && spec?.reasoning !== false
  const levels = ["low", "medium", "high", "xhigh", "max"]
  const maximum = levels.indexOf(group?.maxEffort)
  const efforts = maximum >= 0 ? levels.slice(0, maximum + 1) : levels
  const tools = toolSupport ?? (spec ? true : undefined)
  const name = value.display_name ?? spec?.name ?? value.id
  const context = Number(value.context_length ?? value.context ?? spec?.context ?? 128000)
  const output = Number(value.max_output_tokens ?? spec?.output ?? 32768)
  return {
    id: value.id,
    name: `${name}${group ? ` · ${group.rate}×（${group.name}）` : ""}${funded ? "" : "（余额不足）"}`,
    api: { id: value.id, url: baseUrl, npm: "@ai-sdk/openai" },
    limit: { context: Number.isFinite(context) && context > 0 ? context : 128000, output: Number.isFinite(output) && output > 0 ? output : 32768 },
    reasoning,
    ...(tools === undefined ? {} : { tool_call: tools }),
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning, temperature: !reasoning, attachment: false,
      ...(tools === undefined ? {} : { toolcall: tools }), input: { text: true }, output: { text: true },
    },
    variants: reasoning ? Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])) : {},
    ...(group ? { rate: group.rate } : {}),
  }
}

export function createToolProbe(baseUrl, userAgent) {
  const results = new Map()
  const pending = new Map()
  return async (key, model, signal) => {
    const scope = credentialHash(JSON.stringify([baseUrl, key, model]))
    const cached = results.get(scope)
    if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.result
    if (pending.has(scope)) return pending.get(scope)
    const task = (async () => {
      try {
        const response = await fetch(`${baseUrl}/responses`, {
          method: "POST", redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
          body: JSON.stringify({
            model, store: false, max_output_tokens: 64, input: "Call the connectivity_check function with ok=true.",
            tools: [{ type: "function", name: "connectivity_check", description: "Verify tool support", parameters: {
              type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false,
            }, strict: true }], tool_choice: { type: "function", name: "connectivity_check" },
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        })
        const value = await response.json()
        if (response.ok && value.output?.some(item => item.type === "function_call" && item.name === "connectivity_check")) return true
        if (!response.ok && /(?:only supports Chat Completions|tool(?:s| calls?)?.*(?:not supported|unsupported)|does not support.*tool)/i.test(value.error?.message ?? "")) return false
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
