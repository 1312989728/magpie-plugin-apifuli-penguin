// Penguin Go (go.penguin.ooo) 面板 + 网关客户端。
//
// 站点特征（经前端 bundle 逆向核对，2026-12）：
//  - 会话是 Cookie（同源 credentials:include），写操作必须带 x-csrf-token（来自 GET /api/session 的 csrfToken）。
//  - 登录只能走第三方 OAuth（qying.site）；没有账号密码接口。
//  - 网关基址：OpenAI 兼容 = <origin>/api/openai（/chat/completions、/responses），
//    Anthropic = <origin>/api/anthropic（/v1/messages），MMSP = <origin>/api/v1。
//  - 网关鉴权：Authorization: Bearer <relayKey>；坏 key 返回 401 {"error":"Invalid relay API key"}。
//  - 签到：GET /api/session 取 csrfToken → POST /api/me/daily-checkin（x-csrf-token, body {}）。

export class PenguinError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "PenguinError"
    this.status = status
    this.code = code
  }
}

export function amount(value, label) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`Penguin Go ${label}格式异常`)
  return number
}

// 把 Cookie 数组/字符串规范成 "k=v; k2=v2" 的 Cookie 头。
export function cookieHeader(cookies) {
  if (!cookies) return ""
  if (typeof cookies === "string") return cookies
  if (Array.isArray(cookies)) return cookies.filter(c => c && c.name).map(c => `${c.name}=${c.value}`).join("; ")
  if (typeof cookies === "object") return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ")
  return ""
}

// 北京时间（UTC+8）的 YYYY-MM-DD，用于判断"今天是否已签到"。
export function beijingDate(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 10)
}

function parseSetCookieHeaders(headers) {
  // 优先用 getSetCookie()（Node 20+/undici）；退化到单条 set-cookie 拆分。
  let list = []
  if (typeof headers.getSetCookie === "function") list = headers.getSetCookie()
  else {
    const raw = headers.get("set-cookie")
    if (raw) list = raw.split(/,(?=[^;]+?=)/)
  }
  const cookies = []
  for (const line of list) {
    const first = String(line).split(";")[0]
    const eq = first.indexOf("=")
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (name) cookies.push({ name, value })
  }
  return cookies
}

export function siteClient(baseOrigin, { cookie, csrfToken, userAgent } = {}) {
  const origin = new URL(baseOrigin).origin
  let currentCookie = cookieHeader(cookie)
  let currentCsrf = csrfToken ?? ""
  const listeners = new Set()

  function setSession({ cookie: nextCookie, csrfToken: nextCsrf } = {}) {
    if (nextCookie !== undefined) currentCookie = cookieHeader(nextCookie)
    if (nextCsrf !== undefined) currentCsrf = nextCsrf
    for (const listener of listeners) { try { listener({ cookie: currentCookie, csrfToken: currentCsrf }) } catch {} }
  }

  async function raw(path, { method = "GET", body, signal, csrf = false, cookieOverride } = {}) {
    const headers = { accept: "application/json" }
    const ck = cookieOverride !== undefined ? cookieHeader(cookieOverride) : currentCookie
    if (ck) headers.cookie = ck
    if (userAgent) headers["user-agent"] = userAgent
    if (body !== undefined) headers["content-type"] = "application/json"
    if (csrf) {
      if (!currentCsrf) throw new PenguinError("缺少 CSRF 令牌，请重新登录 Penguin Go", 401, "CSRF_TOKEN_MISSING")
      headers["x-csrf-token"] = currentCsrf
    }
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    })
    const cookies = parseSetCookieHeaders(response.headers)
    if (cookies.length) setSession({ cookie: mergeCookies(currentCookie, cookies) })
    let data
    const text = await response.text()
    try { data = text ? JSON.parse(text) : undefined } catch { data = undefined }
    if (!response.ok) {
      const message = data?.error?.message ?? data?.error ?? data?.message ?? `Penguin Go HTTP ${response.status}`
      throw new PenguinError(typeof message === "string" ? message : `Penguin Go HTTP ${response.status}`,
        response.status, data?.error?.code ?? data?.code)
    }
    return data
  }

  return {
    origin,
    setSession,
    onSession(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    get cookie() { return currentCookie },
    get csrfToken() { return currentCsrf },
    raw,
    // 会话信息：GET /api/session → { user, currency, csrfToken }
    async session(signal) {
      const value = await raw("/api/session", { signal })
      if (value?.csrfToken) setSession({ csrfToken: value.csrfToken })
      return value
    },
    // 账户面板：GET /api/me/shell → { user, dailyCheckin, availableModels, ... }
    async shell(signal) {
      return raw("/api/me/shell", { signal })
    },
    async overview(signal) {
      return raw("/api/me/overview", { signal })
    },
    async balance(signal) {
      return raw("/api/me/balance", { signal })
    },
    // 密钥列表/创建/删除/复制
    async keys(signal) {
      return raw("/api/keys", { method: "POST", body: {}, csrf: true, signal })
    },
    async createKey(name, signal) {
      return raw("/api/keys", { method: "POST", body: { name }, csrf: true, signal })
    },
    async deleteKey(id, signal) {
      return raw(`/api/keys/${encodeURIComponent(id)}`, { method: "DELETE", csrf: true, signal })
    },
    async copyKey(id, signal) {
      return raw(`/api/keys/${encodeURIComponent(id)}/copy`, { method: "POST", body: {}, csrf: true, signal })
    },
    async vouchers(signal) {
      return raw("/api/me/vouchers", { signal })
    },
    // 签到：POST /api/me/daily-checkin → { date, alreadyClaimed, generalAmount, googleCreditAmount }
    async checkin(signal) {
      return raw("/api/me/daily-checkin", { method: "POST", body: {}, csrf: true, signal })
    },
    // 用 relay key 拉模型列表（OpenAI 兼容）。basePath 缺省 /api/openai。
    async models(key, basePath = "/api/openai", signal) {
      const response = await fetch(`${origin}${basePath}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      })
      let data
      try { data = await response.json() } catch { data = undefined }
      if (!response.ok) {
        throw new PenguinError(data?.error?.message ?? data?.error ?? `Penguin Go HTTP ${response.status}`, response.status)
      }
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
      if (!list.length) throw new Error("Penguin Go 模型列表为空")
      return list.filter(m => typeof m.id === "string" && m.id)
    },
  }
}

function mergeCookies(existing, next) {
  const map = new Map()
  for (const pair of String(existing || "").split(";")) {
    const trimmed = pair.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf("=")
    if (eq > 0) map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
  }
  for (const { name, value } of next) map.set(name, value)
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}
