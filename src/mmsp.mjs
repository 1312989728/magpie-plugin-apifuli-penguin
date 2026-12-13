// OpenAI Chat Completions ⇄ MMSP（Model Message Stream Protocol）适配层。
//
// Penguin Go 的普通用户只能用 MMSP：Base URL /api/v1，POST /api/v1/stream。
// 现有 OpenAI 兼容入口 /api/openai/* 对普通账号返回 403 vip_required
// （{"code":"vip_required","message":"Please use MMSP with Base URL /api/v1."}）。
// 所以这里把 OpenAI 请求翻译成 MMSP，再把 MMSP 的 SSE 事件翻译回 OpenAI 分片。

const FINISH_REASON = { stop: "stop", length: "length", tool_call: "tool_calls", unknown: "stop" }

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map(part => typeof part === "string" ? part : part?.text ?? part?.content ?? "").join("")
}

function contentItemsOf(content) {
  const items = []
  if (typeof content === "string") {
    if (content) items.push({ type: "text.done", text: content })
    return items
  }
  if (!Array.isArray(content)) return items
  for (const part of content) {
    if (!part) continue
    const type = part.type
    if (type === "text" || type === "input_text" || type === "output_text") {
      if (part.text) items.push({ type: "text.done", text: part.text })
    } else if (type === "image_url" || type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? part.image_url
      if (url) items.push({ type: "image_url.done", image_url: url })
    }
  }
  return items
}

// OpenAI Chat Completions body → MMSP { model, messages, config }
export function openAiToMmsp(body = {}) {
  const messages = []
  let system = ""
  for (const message of body.messages ?? []) {
    const role = message?.role
    if (role === "system" || role === "developer") {
      const text = textOf(message.content)
      if (text) system += (system ? "\n\n" : "") + text
      continue
    }
    if (role === "tool") {
      messages.push({
        role: "user",
        content_items: [{ type: "tool_result.done", text: textOf(message.content), tool_call_id: String(message.tool_call_id ?? "") }],
      })
      continue
    }
    if (role === "assistant") {
      const items = contentItemsOf(message.content)
      for (const call of message.tool_calls ?? []) {
        items.push({
          type: "tool_call.done",
          name: call?.function?.name ?? "",
          arguments: call?.function?.arguments ?? "{}",
          tool_call_id: String(call?.id ?? ""),
        })
      }
      if (items.length) messages.push({ role: "assistant", content_items: items })
      continue
    }
    const items = contentItemsOf(message?.content)
    if (items.length) messages.push({ role: "user", content_items: items })
  }

  const config = {}
  if (system) config.system_prompt = system
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens
  if (maxTokens != null) config.max_tokens = Number(maxTokens)
  if (Array.isArray(body.tools) && body.tools.length) {
    config.tools = body.tools.map(tool => tool?.function
      ? { name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters }
      : { name: tool?.name, description: tool?.description, parameters: tool?.parameters })
  }
  if (typeof body.tool_choice === "string") config.tool_choice = body.tool_choice
  else if (body.tool_choice?.function?.name) config.tool_choice = [body.tool_choice.function.name]
  const effort = body.reasoning_effort ?? body.reasoning?.effort
  if (effort) config.thinking_level = effort === "minimal" ? "low" : String(effort)
  // 温度不转发：Gemini / DeepSeek 官方客户端对非默认温度会直接报错。
  if (body.prompt_cache_key) config.session_id = String(body.prompt_cache_key).slice(0, 64)
  return { model: body.model, messages, config }
}

// 逐行解析 MMSP SSE（data: <UniEvent>，以 data: [DONE] 结束）。
async function* readEvents(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const raw of lines) {
        const line = raw.trim()
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        if (payload === "[DONE]") return
        try { yield JSON.parse(payload) } catch {}
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
}

function chunkPayload(id, created, model, delta, finishReason = null, usage) {
  const payload = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] }
  if (usage) payload.usage = usage
  return `data: ${JSON.stringify(payload)}\n\n`
}

function usageOf(meta) {
  if (!meta) return undefined
  const prompt = Number(meta.prompt_tokens ?? 0)
  const response = Number(meta.response_tokens ?? 0)
  const thoughts = Number(meta.thoughts_tokens ?? 0)
  return {
    prompt_tokens: prompt,
    completion_tokens: response + thoughts,
    total_tokens: prompt + response + thoughts,
    prompt_tokens_details: { cached_tokens: Number(meta.cached_tokens ?? 0) },
  }
}

// 把 MMSP 的一条事件转成若干 OpenAI delta（流式）或累加到 state（非流式）。
function applyEvent(event, state, emit) {
  const items = Array.isArray(event?.content_items) ? event.content_items : []
  const toolIndex = () => state.toolCalls.length
  for (const item of items) {
    const type = String(item?.type ?? "")
    if (type === "text.delta") {
      const text = String(item.text ?? "")
      if (text) { state.text += text; emit?.({ content: text }) }
    } else if (type === "text.done") {
      const text = String(item.text ?? "")
      if (text && text.length > state.text.length && text.startsWith(state.text)) {
        const suffix = text.slice(state.text.length)
        state.text = text
        if (suffix) emit?.({ content: suffix })
      } else if (text && !state.text.includes(text)) {
        state.text += text
        emit?.({ content: text })
      }
    } else if (type === "thinking.delta") {
      const text = String(item.thinking ?? "")
      if (text) { state.reasoning += text; emit?.({ reasoning_content: text }) }
    } else if (type === "thinking.done") {
      const text = String(item.thinking ?? "")
      if (text && text.length > state.reasoning.length) {
        const suffix = text.slice(state.reasoning.length)
        state.reasoning = text
        if (suffix) emit?.({ reasoning_content: suffix })
      }
    } else if (type === "tool_call.delta") {
      const id = String(item.tool_call_id ?? "")
      let entry = state.toolCalls.find(call => id && call.id === id)
      if (!entry) {
        entry = { id: id || `call_${state.toolCalls.length + 1}`, name: "", arguments: "", started: false }
        state.toolCalls.push(entry)
      }
      if (item.name) entry.name = String(item.name)
      const fragment = item.arguments == null ? "" : String(item.arguments)
      if (fragment) entry.arguments += fragment
      const call = { index: state.toolCalls.indexOf(entry), function: { arguments: fragment } }
      if (!entry.started) { entry.started = true; call.id = entry.id; call.type = "function"; call.function.name = entry.name }
      emit?.({ tool_calls: [call] })
    } else if (type === "tool_call.done") {
      const id = String(item.tool_call_id ?? "")
      let entry = state.toolCalls.find(call => id && call.id === id)
      if (!entry) {
        entry = { id: id || `call_${state.toolCalls.length + 1}`, name: "", arguments: "", started: false }
        state.toolCalls.push(entry)
      }
      if (item.name) entry.name = String(item.name)
      const full = item.arguments == null ? "" : String(item.arguments)
      // 上游的 done 带完整 arguments；只把还没发出去的后缀当作增量发，避免客户端拼接时重复。
      let suffix = ""
      if (full && full.length > entry.arguments.length && full.startsWith(entry.arguments)) {
        suffix = full.slice(entry.arguments.length)
        entry.arguments = full
      } else if (!entry.arguments && full) {
        suffix = full
        entry.arguments = full
      }
      if (suffix) {
        const call = { index: state.toolCalls.indexOf(entry), function: { arguments: suffix } }
        if (!entry.started) { entry.started = true; call.id = entry.id; call.type = "function"; call.function.name = entry.name }
        emit?.({ tool_calls: [call] })
      }
    }
  }
  if (event?.event_type === "stop") {
    state.finishReason = event.finish_reason ?? "stop"
    state.usage = event.usage_metadata ?? state.usage
  }
}

function toOpenAiMessage(state) {
  const message = { role: "assistant", content: state.text || (state.toolCalls.length ? null : "") }
  if (state.reasoning) message.reasoning_content = state.reasoning
  if (state.toolCalls.length) {
    message.tool_calls = state.toolCalls.map(call => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" } }))
  }
  return message
}

// OpenAI Responses API 的请求 → MMSP。magpie 内置的 @ai-sdk/openai 会优先打 /responses，
// 所以这里同时支持 Responses（input/instructions/max_output_tokens）与 Chat Completions。
export function responsesToMmsp(body = {}) {
  const messages = []
  let system = typeof body.instructions === "string" ? body.instructions : ""
  const input = body.input
  const entries = typeof input === "string" ? [{ role: "user", content: input }] : Array.isArray(input) ? input : []
  let pendingAssistant = null
  const flushAssistant = () => {
    if (pendingAssistant?.content_items.length) messages.push(pendingAssistant)
    pendingAssistant = null
  }
  for (const entry of entries) {
    if (!entry) continue
    const type = entry.type
    if (type === "function_call") {
      if (!pendingAssistant) pendingAssistant = { role: "assistant", content_items: [] }
      pendingAssistant.content_items.push({
        type: "tool_call.done",
        name: entry.name ?? "",
        arguments: entry.arguments ?? "{}",
        tool_call_id: String(entry.call_id ?? entry.id ?? ""),
      })
      continue
    }
    if (type === "function_call_output") {
      flushAssistant()
      messages.push({
        role: "user",
        content_items: [{ type: "tool_result.done", text: String(entry.output ?? ""), tool_call_id: String(entry.call_id ?? "") }],
      })
      continue
    }
    const role = entry.role
    if (role === "system" || role === "developer") {
      const text = textOf(entry.content)
      if (text) system += (system ? "\n\n" : "") + text
      continue
    }
    const items = contentItemsOf(entry.content)
    if (role === "assistant") {
      flushAssistant()
      if (items.length) messages.push({ role: "assistant", content_items: items })
    } else if (items.length) {
      flushAssistant()
      messages.push({ role: "user", content_items: items })
    }
  }
  flushAssistant()

  const config = {}
  if (system) config.system_prompt = system
  if (body.max_output_tokens != null) config.max_tokens = Number(body.max_output_tokens)
  if (Array.isArray(body.tools) && body.tools.length) {
    config.tools = body.tools.map(tool => ({ name: tool?.name ?? tool?.function?.name, description: tool?.description ?? tool?.function?.description, parameters: tool?.parameters ?? tool?.function?.parameters }))
  }
  if (typeof body.tool_choice === "string") config.tool_choice = body.tool_choice
  else if (body.tool_choice?.name) config.tool_choice = [body.tool_choice.name]
  const effort = body.reasoning?.effort ?? body.reasoning_effort
  if (effort) config.thinking_level = effort === "minimal" ? "low" : String(effort)
  if (body.prompt_cache_key) config.session_id = String(body.prompt_cache_key).slice(0, 64)
  return { model: body.model, messages, config }
}

// 发起一次 MMSP 调用，返回 OpenAI Chat Completions 兼容的 Response（流式或非流式）。
export async function createChatResponse({ origin, key, body, userAgent, signal }) {
  const wantsStream = body?.stream === true
  const payload = openAiToMmsp(body)
  const id = `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const created = Math.floor(Date.now() / 1000)
  const model = String(body?.model ?? payload.model ?? "")

  let response
  try {
    response = await fetch(`${origin}/api/v1/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    return new Response(JSON.stringify({ error: { message: error.message, type: "upstream_error" } }), { status: 502, headers: { "content-type": "application/json" } })
  }

  if (!response.ok) {
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch {}
    const message = data?.error?.message ?? data?.error ?? text.slice(0, 400) ?? `Penguin Go HTTP ${response.status}`
    return new Response(JSON.stringify({ error: { message: typeof message === "string" ? message : "Penguin Go 请求失败", type: data?.error?.type ?? "upstream_error", code: data?.error?.code } }), {
      status: response.status,
      headers: { "content-type": "application/json" },
    })
  }

  const state = { text: "", reasoning: "", toolCalls: [], finishReason: null, usage: undefined }

  if (!wantsStream) {
    for await (const event of readEvents(response)) applyEvent(event, state)
    const finish = FINISH_REASON[state.finishReason] ?? "stop"
    const completion = {
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: toOpenAiMessage(state), finish_reason: finish }],
      usage: usageOf(state.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }
    return new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } })
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const send = text => controller.enqueue(encoder.encode(text))
      try {
        send(chunkPayload(id, created, model, { role: "assistant", content: "" }))
        for await (const event of readEvents(response)) {
          applyEvent(event, state, delta => send(chunkPayload(id, created, model, delta)))
        }
        const finish = FINISH_REASON[state.finishReason] ?? "stop"
        send(chunkPayload(id, created, model, {}, finish, usageOf(state.usage)))
        send("data: [DONE]\n\n")
      } catch (error) {
        send(`data: ${JSON.stringify({ error: { message: error.message, type: "upstream_error" } })}\n\n`)
        send("data: [DONE]\n\n")
      } finally {
        controller.close()
      }
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}

// ---------- OpenAI Responses API 兼容层 ----------

function responseId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function responsesUsage(meta) {
  const prompt = Number(meta?.prompt_tokens ?? 0)
  const output = Number(meta?.response_tokens ?? 0)
  const thoughts = Number(meta?.thoughts_tokens ?? 0)
  return {
    input_tokens: prompt,
    input_tokens_details: { cached_tokens: Number(meta?.cached_tokens ?? 0) },
    output_tokens: output + thoughts,
    output_tokens_details: { reasoning_tokens: thoughts },
    total_tokens: prompt + output + thoughts,
  }
}

function responseObject({ id, created, model, status, output, usage, incomplete }) {
  const payload = { id, object: "response", created_at: created, status, model, output, parallel_tool_calls: true, tool_choice: "auto", tools: [] }
  if (usage) payload.usage = usage
  if (incomplete) payload.incomplete_details = { reason: "max_output_tokens" }
  return payload
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`
}

// 发起一次 MMSP 调用，返回 OpenAI Responses API 兼容的 Response（流式或非流式）。
export async function createResponsesResponse({ origin, key, body, userAgent, signal }) {
  const wantsStream = body?.stream === true
  const payload = responsesToMmsp(body)
  const id = responseId("resp")
  const messageId = responseId("msg")
  const created = Math.floor(Date.now() / 1000)
  const model = String(body?.model ?? payload.model ?? "")

  let response
  try {
    response = await fetch(`${origin}/api/v1/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    return new Response(JSON.stringify({ error: { message: error.message, type: "upstream_error" } }), { status: 502, headers: { "content-type": "application/json" } })
  }

  if (!response.ok) {
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch {}
    const message = data?.error?.message ?? data?.error ?? text.slice(0, 400) ?? `Penguin Go HTTP ${response.status}`
    return new Response(JSON.stringify({ error: { message: typeof message === "string" ? message : "Penguin Go 请求失败", type: data?.error?.type ?? "upstream_error", code: data?.error?.code } }), {
      status: response.status,
      headers: { "content-type": "application/json" },
    })
  }

  const state = { text: "", reasoning: "", toolCalls: [], finishReason: null, usage: undefined }
  const outputItems = () => {
    const items = []
    if (state.text) {
      items.push({ type: "message", id: messageId, status: "completed", role: "assistant", content: [{ type: "output_text", text: state.text, annotations: [] }] })
    }
    for (const call of state.toolCalls) {
      items.push({ type: "function_call", id: responseId("fc"), call_id: call.id, name: call.name, arguments: call.arguments || "{}", status: "completed" })
    }
    return items
  }

  if (!wantsStream) {
    for await (const event of readEvents(response)) applyEvent(event, state)
    const incomplete = state.finishReason === "length"
    const result = responseObject({
      id, created, model,
      status: incomplete ? "incomplete" : "completed",
      output: outputItems(),
      usage: responsesUsage(state.usage),
      incomplete,
    })
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } })
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const send = text => controller.enqueue(encoder.encode(text))
      let textOpen = false
      try {
        send(sse("response.created", { response: responseObject({ id, created, model, status: "in_progress", output: [], usage: null }) }))
        send(sse("response.in_progress", { response: responseObject({ id, created, model, status: "in_progress", output: [], usage: null }) }))
        for await (const event of readEvents(response)) {
          applyEvent(event, state, delta => {
            if (typeof delta.content === "string" && delta.content) {
              if (!textOpen) {
                textOpen = true
                send(sse("response.output_item.added", { output_index: 0, item: { type: "message", id: messageId, status: "in_progress", role: "assistant", content: [] } }))
                send(sse("response.content_part.added", { item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }))
              }
              send(sse("response.output_text.delta", { item_id: messageId, output_index: 0, content_index: 0, delta: delta.content }))
            }
          })
        }
        if (textOpen) {
          send(sse("response.output_text.done", { item_id: messageId, output_index: 0, content_index: 0, text: state.text }))
          send(sse("response.content_part.done", { item_id: messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: state.text, annotations: [] } }))
          send(sse("response.output_item.done", { output_index: 0, item: { type: "message", id: messageId, status: "completed", role: "assistant", content: [{ type: "output_text", text: state.text, annotations: [] }] } }))
        }
        const incomplete = state.finishReason === "length"
        const completed = responseObject({ id, created, model, status: incomplete ? "incomplete" : "completed", output: outputItems(), usage: responsesUsage(state.usage), incomplete })
        send(sse(incomplete ? "response.incomplete" : "response.completed", { response: completed }))
      } catch (error) {
        send(sse("response.failed", { response: { id, object: "response", created_at: created, status: "failed", model, error: { code: "upstream_error", message: error.message } } }))
      } finally {
        controller.close()
      }
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
