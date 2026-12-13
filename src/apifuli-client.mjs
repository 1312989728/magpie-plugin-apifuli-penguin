// AI福利站 (apifuli.com) 面板客户端。
// 该站响应统一为 {code:0,message:"success",data:...}；code!==0 时以 SiteError 抛出。
export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "SiteError"
    this.status = status
    this.code = code
  }
}

export function amount(value, label) {
  if (!(typeof value === "number" || typeof value === "string" && value.trim()) ||
      !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new Error(`AI福利站 ${label}格式异常`)
  }
  return Number(value)
}

// 解析网页令牌：接受裸 access_token、或含 access_token/refresh_token/expires_at 的 JSON。
export function parseSession(raw, refresh = "") {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请填写网页 access_token")
  const value = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  if (typeof value.access_token !== "string" || !value.access_token.trim()) throw new Error("网页令牌缺少 access_token")
  const expires = Number(value.expires_at ?? 0)
  let jwtExpiry = 0
  try { jwtExpiry = JSON.parse(Buffer.from(value.access_token.split(".")[1], "base64url").toString()).exp * 1000 } catch {}
  return {
    access_token: value.access_token.trim(),
    refresh_token: String(value.refresh_token || refresh).trim(),
    expires_at: Number.isFinite(expires) && expires > 0 ? expires : Number.isFinite(jwtExpiry) ? jwtExpiry : 0,
  }
}

// 「AI福利站」签到状态：GET /api/v1/redeem/checkin 返回的 data。
// 关键字段（经前端 bundle 核对）：enabled, checked_in, reward(金额), streak_day,
// consecutive_days, next_claim_at, progress_count, calendar[]。
export function checkinState(data) {
  if (!data || typeof data !== "object") throw new Error("AI福利站 签到状态格式异常")
  const enabled = data.enabled !== false
  const claimed = data.checked_in === true
  const reset = data.next_claim_at
  return {
    enabled,
    // 该站不提供独立 can_checkin；只要签到开启且今日未领，即视为可领。
    eligible: enabled && !claimed,
    claimed,
    amount: data.reward === undefined ? undefined : amount(data.reward, "签到奖励"),
    ...(Number.isSafeInteger(data.streak_day) && data.streak_day >= 0 ? { streak: data.streak_day }
      : Number.isSafeInteger(data.consecutive_days) && data.consecutive_days >= 0 ? { streak: data.consecutive_days } : {}),
    ...(Number.isSafeInteger(data.consecutive_days) ? { consecutive: data.consecutive_days } : {}),
    ...(Number.isSafeInteger(data.progress_count) ? { progress: data.progress_count } : {}),
    until: typeof reset === "string" && Number.isFinite(Date.parse(reset)) ? reset : reset,
  }
}

export function siteClient(panelBase, baseUrl, userAgent) {
  async function json(url, { token, method = "GET", body, signal, panel = false } = {}) {
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined && method !== "POST" ? {} : { "content-type": "application/json" }),
        ...(panel ? { "X-User-UI-Request": "1" } : {}),
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      redirect: "error",
    })
    let data
    try { data = await response.json() } catch { throw new SiteError(`AI福利站返回非 JSON 响应（HTTP ${response.status}）`, response.status) }
    if (!response.ok || data.code !== undefined && data.code !== 0) {
      throw new SiteError(data.message ?? data.error?.message ?? `AI福利站 HTTP ${response.status}`, response.status,
        data.reason ?? data.error?.code ?? data.code)
    }
    return data.code === 0 ? data.data : data
  }
  const panel = (path, options) => json(`${panelBase}/api/v1${path}`, { ...options, panel: true })
  return {
    json,
    panel,
    // 账号密码登录。返回 access_token / refresh_token / expires_in / user。
    async login(email, password, signal) {
      const value = await panel("/auth/login", { method: "POST", body: { email, password }, signal })
      if (value?.requires_2fa) throw new Error("该账号启用了两步验证，请改用浏览器登录")
      if (typeof value?.access_token !== "string" || !value.access_token) throw new Error("AI福利站登录未返回 access_token")
      return value
    },
    async profile(token, signal) {
      const value = await panel("/auth/me", { token, signal })
      const balance = value?.balance ?? value?.quota ?? 0
      return {
        id: value?.id, email: value?.email ?? "",
        balance: amount(balance, "余额"),
        ...(value?.dedicated_balance === undefined ? {} : { dedicatedBalance: amount(value.dedicated_balance, "专属余额") }),
      }
    },
    async groups(token, signal) {
      const value = await panel("/groups/available", { token, signal })
      const list = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : []
      return list.filter(group => (group.status ?? "active") === "active" && (group.platform ?? "openai") === "openai").map(group => ({
        id: group.id, name: group.name ?? `分组 ${group.id}`, rate: Number(group.rate_multiplier ?? 1) || 1,
        maxEffort: group.max_reasoning_effort, source: group.balance_source ?? "wallet",
      }))
    },
    async keys(token, signal) {
      const collected = []
      const seen = new Set()
      for (let page = 1; page <= 50; page++) {
        const value = await panel(`/keys?page=${page}&page_size=100`, { token, signal })
        const items = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : []
        for (const key of items) {
          const id = key.id ?? key.key
          if (id === undefined || seen.has(id)) continue
          seen.add(id)
          collected.push(key)
        }
        const total = Number(value?.total)
        if (!Number.isFinite(total) || collected.length >= total || items.length === 0 || items.length < (Number(value?.page_size) || 100)) break
      }
      return collected
    },
    async models(key, signal) {
      const value = await json(`${baseUrl}/models`, { token: key, signal })
      if (!Array.isArray(value.data) || value.data.some(model => typeof model.id !== "string" || !model.id)) throw new Error("AI福利站模型列表格式异常")
      return value.data.filter(model => !/^gpt-image/.test(model.id))
    },
    async status(token, signal) {
      return checkinState(await panel("/redeem/checkin", { token, signal }))
    },
    async claim(token, signal) {
      const data = await panel("/redeem/checkin", { token, method: "POST", signal })
      // POST 返回新的签到状态（前端把 {...旧, ...新} 合并）；奖励取 reward 字段。
      const state = checkinState({ ...data, checked_in: data?.checked_in ?? true })
      return { credit: state.amount, state }
    },
    async renew(refreshToken, signal) {
      const value = await panel("/auth/refresh", { method: "POST", body: { refresh_token: refreshToken }, signal })
      if (typeof value.access_token !== "string" || !value.access_token ||
          typeof value.refresh_token !== "string" || !value.refresh_token ||
          !Number.isFinite(value.expires_in) || value.expires_in <= 0) throw new Error("AI福利站续期返回的令牌格式异常")
      return { panelToken: value.access_token, refresh: value.refresh_token, expires: Date.now() + value.expires_in * 1000 }
    },
  }
}
