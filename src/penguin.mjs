import { readFileSync } from "node:fs"
import { openBrowserSession } from "./penguin-browser.mjs"
import { beijingDate, cookieHeader, siteClient, PenguinError } from "./penguin-client.mjs"
import { MODEL_SPECS, modelEntry } from "./penguin-models.mjs"
import { createChatResponse, createResponsesResponse } from "./mmsp.mjs"

const PROVIDER = "penguin"
const SITE = "https://go.penguin.ooo"
// Penguin Go 普通账号没有 OpenAI 兼容权限（/api/openai/* 返回 403 vip_required），
// 唯一可用的是 MMSP：Base URL /api/v1，POST /api/v1/stream（由 mmsp.mjs 做协议翻译）。
const MMSP_BASE = "/api/v1"

// 计算 apiKey：auth 里既可能是 { key }（纯 API Key），也可能是 { key, cookie, csrfToken }（OAuth 登录后建 key）。
const apiKey = auth => auth?.key ?? auth?.apiKey ?? ""

// Penguin Go（go.penguin.ooo）→ magpie / OpenCode 供应商插件。
// 支持：浏览器 OAuth 登录（可自动签到）、API Key 直填；多账号；每日签到；余额与模型列表。
// 站点会话是 Cookie+CSRF，所以签到只能用浏览器登录后的会话；纯 API Key 只能 chat 不能签到。
export const PenguinPlugin = async (input = {}, options = {}) => {
  const panelBase = new URL(options.baseUrl ?? SITE).origin
  const openaiBase = `${panelBase}${MMSP_BASE}`
  // 会话缓存：scope(auth) → { cookie, csrfToken }。用于签到/usage 需要 Cookie 的场合。
  const sessions = new Map()
  const claims = new Map()
  const signingIn = new Map()

  const scopeOf = auth => `${panelBase}|${apiKey(auth)}|${cookieHeader(auth?.cookie) ? "session" : "key"}`

  function clientFor(auth) {
    return siteClient(panelBase, { cookie: auth?.cookie, csrfToken: auth?.csrfToken, userAgent: options.userAgent })
  }

  async function saveAuth(auth) {
    sessions.set(scopeOf(auth), auth)
    try { await input.client?.auth?.set({ path: { id: PROVIDER }, body: auth }) } catch {}
    return auth
  }

  // 建立登录态：用 Cookie 调 /api/session 确认身份 + 拿 csrfToken，再确保有一个 relay key。
  async function signInWithCookie(cookie, explicitKey = "", signal) {
    const api = siteClient(panelBase, { cookie, userAgent: options.userAgent })
    const session = await api.session(signal)
    const user = session?.user
    if (!user?.id) throw new Error("Penguin Go 未登录成功（浏览器会话无效）")
    const guard = String(user.id)
    const previous = signingIn.get(guard) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      let shell = await api.shell(signal).catch(() => undefined)
      const listKeys = () => (Array.isArray(shell?.apiKeys) ? shell.apiKeys : [])
      let key = String(explicitKey ?? "").trim()
      let keyId
      if (!key) {
        // 已有 key 明文可取就直接复制（/api/keys 没有列表接口，列表只能从 shell.apiKeys 读）。
        const copyable = listKeys().find(k => k.copyable !== false)
        if (copyable?.id) {
          try { const copied = await api.copyKey(copyable.id, signal); key = copied?.key || ""; keyId = copyable.id } catch {}
        }
      }
      let created
      if (!key) {
        // 新建密钥：POST /api/keys {name} 只创建，明文要再用 /api/keys/{id}/copy 取。
        const name = `magpie-penguin-${Date.now().toString(36)}`
        created = await api.createKey(name, signal)
        key = typeof created?.key === "string" ? created.key : typeof created?.apiKey === "string" ? created.apiKey : ""
        keyId = created?.id ?? created?.apiKey?.id ?? created?.key?.id
        if (!key) {
          // 从创建响应或刷新后的列表里找到这条 key 的 id，再 copy 出明文。
          const candidates = []
          if (keyId) candidates.push(keyId)
          if (Array.isArray(created?.apiKeys)) for (const k of created.apiKeys) if (k?.id) candidates.push(k.id)
          shell = await api.shell(signal).catch(() => undefined)
          const fresh = listKeys().find(k => k?.name === name) ?? listKeys().find(k => k?.id && !candidates.includes(k.id) && k.copyable !== false)
          if (fresh?.id) candidates.push(fresh.id)
          for (const id of candidates) {
            try {
              const copied = await api.copyKey(id, signal)
              if (copied?.key) { key = copied.key; keyId = id; break }
            } catch {}
          }
        }
      }
      if (!key) {
        const detail = created === undefined ? "" : `（创建响应：${JSON.stringify(created).slice(0, 200)}）`
        throw new Error(`无法获取或创建 Penguin Go API Key${detail}，请先在网站创建密钥`)
      }
      // 校验 key 可用（能拉到模型列表）
      await api.models(key, MMSP_BASE, signal).catch(() => { throw new Error("Penguin Go API Key 校验失败") })
      return {
        type: "success",
        // magpie 的登录结果只有带 refresh 才会按 oauth 保存（并且会把其余字段一起留下）；
        // 只返回 key 会被当成 API Key 存，cookie/csrfToken 丢失，签到就不起作用了。
        refresh: key, access: key, expires: Date.now() + 365 * 24 * 3600 * 1000,
        key, cookie: api.cookie, csrfToken: api.csrfToken,
        accountId: user.email || user.name || guard, keyId,
        metadata: { userId: user.id, email: user.email, tier: user.membershipTier, role: user.role },
      }
    })
    signingIn.set(guard, work)
    try { return await work } finally { if (signingIn.get(guard) === work) signingIn.delete(guard) }
  }

  async function refreshSession(auth, signal) {
    // OAuth Cookie 会随请求滚动更新；这里用现存 cookie 重新取一次 /api/session 刷新 csrf。
    if (!auth.cookie && !auth.csrfToken) return auth
    const api = siteClient(panelBase, { cookie: auth.cookie, csrfToken: auth.csrfToken, userAgent: options.userAgent })
    const session = await api.session(signal).catch(() => undefined)
    if (!session?.user) throw new PenguinError("Penguin Go 会话已过期，请重新登录", 401, "SESSION_REQUIRED")
    return saveAuth({ ...auth, cookie: api.cookie, csrfToken: api.csrfToken })
  }

  async function models(provider, { auth, signal } = {}) {
    if (!auth || !apiKey(auth)) return provider.models
    let list
    try { list = await clientFor(auth).models(apiKey(auth), MMSP_BASE, signal) }
    catch { return provider.models }
    const result = {}
    for (const model of list) result[model.id] = modelEntry(model, openaiBase)
    return result
  }

  async function loader(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return {}
    return {
      apiKey: apiKey(auth),
      baseURL: openaiBase,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), openaiBase + "/")
        const headers = new Headers(init.headers ?? request?.headers)
        // 不要携带浏览器的 Cookie；认证统一用 Bearer relay key。
        headers.delete("cookie")
        headers.delete("x-api-key")
        headers.delete("x-goog-api-key")
        const current = await getAuth()
        const key = apiKey(current)
        if (!key) throw new Error("Penguin Go 账号未登录")
        if (url.origin !== new URL(openaiBase).origin) {
          // 外域请求原样放行（极少见）
          return fetch(request ?? url, { ...init, headers, signal: init.signal ?? request?.signal })
        }
        // 模型列表：转成 OpenAI 的 /v1/models 形状（host 可能用它校验 key）。
        if (url.pathname.endsWith("/models")) {
          const upstream = await fetch(`${panelBase}${MMSP_BASE}/models`, {
            headers: { authorization: `Bearer ${key}`, ...(options.userAgent ? { "user-agent": options.userAgent } : {}) },
            signal: init.signal ?? request?.signal,
          })
          const data = await upstream.json().catch(() => ({}))
          const list = (data.data ?? data.models ?? []).map(model => ({ id: model.id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: model.owned_by ?? "penguin" }))
          return new Response(JSON.stringify({ object: "list", data: list }), { status: upstream.status, headers: { "content-type": "application/json" } })
        }
        // Chat Completions → MMSP（普通账号唯一可用的入口）。
        if (url.pathname.endsWith("/chat/completions")) {
          let body = init.body
          if (body == null && request) body = await request.text()
          if (typeof body === "string") body = JSON.parse(body || "{}")
          else if (body instanceof Uint8Array) body = JSON.parse(new TextDecoder().decode(body))
          return createChatResponse({ origin: panelBase, key, body, userAgent: options.userAgent, signal: init.signal ?? request?.signal })
        }
        // Responses API → MMSP（magpie 内置 @ai-sdk/openai 走的就是这条）。
        if (url.pathname.endsWith("/responses")) {
          let body = init.body
          if (body == null && request) body = await request.text()
          if (typeof body === "string") body = JSON.parse(body || "{}")
          else if (body instanceof Uint8Array) body = JSON.parse(new TextDecoder().decode(body))
          return createResponsesResponse({ origin: panelBase, key, body, userAgent: options.userAgent, signal: init.signal ?? request?.signal })
        }
        return new Response(JSON.stringify({ error: { message: `Penguin Go 插件暂不支持该接口：${url.pathname}`, type: "invalid_request_error" } }), { status: 404, headers: { "content-type": "application/json" } })
      },
    }
  }

  async function usage(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return { error: "账号未登录", windows: [] }
    const windows = []
    let balance
    // 只有带 Cookie 会话的登录才能读到钱包/签到状态。
    if (auth?.cookie || auth?.csrfToken) {
      const api = clientFor(auth)
      const [overview, shell] = await Promise.allSettled([api.overview(), api.shell()])
      const ov = overview.status === "fulfilled" ? overview.value : undefined
      const sh = shell.status === "fulfilled" ? shell.value : undefined
      // 余额字段在不同视图里叫法不一，尽量兜底。
      const wallet = ov?.balance ?? ov?.wallets ?? sh?.balance
      try {
        if (wallet !== undefined) {
          balance = typeof wallet === "object" ? wallet.amountCny ?? wallet.generalAmount ?? wallet.balance : wallet
          if (balance !== undefined) windows.push({ name: "账户余额", amount: Number(balance), unit: "CNY" })
        }
      } catch {}
      const checkin = sh?.dailyCheckin
      const claimed = Boolean(checkin?.claimedToday && checkin?.date === beijingDate())
      windows.push({
        name: "每日签到", aside: true,
        display: !checkin ? "签到状态读取失败" :
          claimed ? "今日已签到" :
            `可领 ${Number(checkin?.config?.generalAmount ?? 0)} 通用 + ${Number(checkin?.config?.googleCreditAmount ?? 0)} Gemini 额度`,
      })
    } else {
      windows.push({ name: "每日签到", aside: true, display: "需浏览器登录后可自动签到（纯 API Key 无法签到）" })
    }
    return { plan: "Penguin Go", ...(balance === undefined ? {} : { balance: `${Number(balance).toFixed(2)} CNY` }), windows }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth?.cookie && !auth?.csrfToken) return { outcome: "ineligible", message: "请使用浏览器登录后签到（纯 API Key 无法签到）" }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)
    const operation = (async () => {
      try {
        const api = clientFor(auth)
        // 先取 shell 判断今日是否已签，避免无谓 POST。
        const shell = await api.shell().catch(() => undefined)
        const daily = shell?.dailyCheckin
        if (daily?.claimedToday && daily?.date === beijingDate()) {
          return { outcome: "done", message: "今日已签到" }
        }
        await api.session() // 刷新 csrfToken
        const result = await api.checkin()
        if (result?.alreadyClaimed) return { outcome: "done", message: "今日已签到" }
        const general = Number(result?.generalAmount ?? 0)
        const google = Number(result?.googleCreditAmount ?? 0)
        const parts = []
        if (general > 0) parts.push(`${general} 通用额度`)
        if (google > 0) parts.push(`${google} Gemini 专用额度`)
        return { outcome: "claimed", credit: general + google, message: `签到成功${parts.length ? `，获得 ${parts.join(" 和 ")}` : ""}` }
      } catch (error) {
        if (error instanceof PenguinError && error.status === 401) return { outcome: "failed", message: "Penguin Go 会话已过期，请重新登录" }
        return { outcome: "failed", message: error.message }
      }
    })()
    claims.set(scope, operation)
    try { return await operation } finally { claims.delete(scope) }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER], name: "Penguin Go", npm: "@ai-sdk/openai-compatible", api: openaiBase,
        models: Object.fromEntries(Object.entries(MODEL_SPECS).map(([id, spec]) => [id, modelEntry({ id, display_name: spec.name }, openaiBase)])),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/png;base64,${readFileSync(new URL("./icon-penguin.png", import.meta.url)).toString("base64")}`,
      refreshLead: 300000,
      async refresh(auth) { return auth.cookie || auth.csrfToken ? refreshSession(auth) : {} },
      loader, usage, checkin,
      methods: [
        {
          type: "oauth", label: "Penguin Go 浏览器登录（可自动签到）",
          async authorize(_values, { signal } = {}) {
            // 直接打开 OAuth 入口：/login 页面只是落地页，不会自动跳转，用户还要再点一次按钮；
            // /api/auth/oauth/login 会 302 到 qying.site 授权页（可用手机号/邮箱验证码、GitHub 或密码登录）。
            const loginUrl = `${panelBase}/api/auth/oauth/login?return_to=${encodeURIComponent("/login")}`
            const browser = await openBrowserSession(loginUrl, { signal })
            return {
              url: "", method: "auto", opened: true,
              instructions: "请在打开的浏览器窗口里登录 qying.site（手机号/邮箱验证码、GitHub 或密码均可），登录后会自动返回 Penguin Go 并完成授权。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const cookies = await browser.session(callbackSignal ?? signal)
                  if (!cookies) return { type: "failed", error: "未取得 Penguin Go 登录会话" }
                  return await signInWithCookie(cookies, "", callbackSignal ?? signal)
                } catch (error) { return { type: "failed", error: error.message } }
                finally { await browser.close().catch(() => {}) }
              },
            }
          },
        },
        {
          type: "api", label: "Penguin Go API Key",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "relay_…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await siteClient(panelBase, {}).models(key, MMSP_BASE, signal)
              return { type: "success", key, metadata: {} }
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}
