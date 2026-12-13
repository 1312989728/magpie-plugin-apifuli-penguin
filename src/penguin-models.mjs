// Penguin Go 模型占位清单 + modelEntry 构造。
// 站点不保证固定的内置模型清单，host 需要至少一个占位模型；登录后由 provider.models() 动态覆盖。
// 与 https://go.penguin.ooo/api/v1/models 实测返回一致（2026-12-13，共 21 个，这里只列常用文本模型作为未登录时的占位）。
// 注意：站点没有 deepseek-v4-flash / gpt-4o / claude-* —— 只有 DeepSeek 与 Gemini 两家的模型。
export const MODEL_SPECS = {
  "deepseek-v4-pro": { name: "DeepSeek V4 Pro", context: 128000, output: 32768 },
  "deepseek-flash": { name: "DeepSeek Flash", context: 128000, output: 32768 },
  "gemini-3.8-flash": { name: "Gemini 3.8 Flash", context: 1000000, output: 65536 },
  "gemini-3.6-flash": { name: "Gemini 3.6 Flash", context: 1000000, output: 65536 },
  "gemini-3.1-pro-preview": { name: "Gemini 3.1 Pro Preview", context: 1000000, output: 65536 },
}

export const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
}

// 思考等级（reasoning effort）可选档位，与 magpie / xingchi / apifuli 一致。
// Codex 只有在该模型的 reasoning=true 且 variants 里带档位键时，才会显示“思考等级”选择器。
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"]

export function modelEntry(value, baseUrl, maxEffort) {
  const spec = MODEL_SPECS[value.id]
  const name = value.display_name ?? value.name ?? spec?.name ?? value.id
  const context = Number(value.context_length ?? value.context ?? spec?.context ?? 128000)
  const output = Number(value.max_output_tokens ?? spec?.output ?? 32768)
  // reasoning 默认视为支持：网关对多数模型都接受 reasoning.effort。
  // 若上游显式声明不支持（value.reasoning===false），才关闭。
  const reasoning = value.reasoning !== false
  // 按 group.maxEffort 截断档位（上游可只开放部分档位）。
  const maximum = maxEffort ? EFFORT_LEVELS.indexOf(String(maxEffort).toLowerCase()) : -1
  const efforts = maximum >= 0 ? EFFORT_LEVELS.slice(0, maximum + 1) : EFFORT_LEVELS
  const variants = reasoning
    ? Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))
    : {}
  return {
    id: value.id,
    name,
    api: { id: value.id, url: baseUrl, npm: "@ai-sdk/openai-compatible" },
    limit: { context: Number.isFinite(context) && context > 0 ? context : 128000, output: Number.isFinite(output) && output > 0 ? output : 32768 },
    reasoning,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning, temperature: !reasoning, attachment: false,
      toolcall: true, input: { text: true }, output: { text: true },
    },
    variants,
  }
}
