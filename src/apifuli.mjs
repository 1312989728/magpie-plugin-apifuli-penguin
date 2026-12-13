import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openBrowserSession } from "./apifuli-browser.mjs"
import { amount, parseSession, siteClient } from "./apifuli-client.mjs"
import { modelRecordCount, normalizeResponses, packHistory } from "./history.mjs"
import { credentialHash, createToolProbe, MODEL_SPECS, modelEntry, UA_PRESETS } from "./apifuli-models.mjs"
import { inspectStream } from "./stream-limits.mjs"
import { createLimitStore, limitScope, turnFeedback } from "./turn-limits.mjs"

const PROVIDER = "apifuli"
const SITE = "https://apifuli.com"
const apiKey = auth => auth.key ?? auth.access ?? ""

// AI福利站（apifuli.com）→ magpie / OpenCode 供应商插件。
// 支持：账号密码登录、浏览器登录、网页令牌登录、API Key 直填；多账号；分组模型；
// 每日签到（/api/v1/redeem/checkin）；额度与长会话打包。
export const ApifuliPlugin = async (input = {}, options = {}) => {
  const baseUrl = new URL(options.baseUrl ?? `${SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? new URL(baseUrl).origin).href.replace(/\/+$/, "")
  const userAgent = UA_PRESETS[options.userAgent] ?? options.userAgent
  const api = siteClient(panelBase, baseUrl, userAgent)
  const cache = createLimitStore(input.directory)
  const probe = createToolProbe(baseUrl, userAgent)
  const refreshes = new Map()
  const sessions = new Map()
  const signingIn = new Map()
  const claims = new Map()
  const routes = new Map()
  const catalogFile = input.directory ? join(input.directory, "apifuli-groups.json") : undefined
  let catalogWrite = Promise.resolve()
  const scopeOf = auth => credentialHash(JSON.stringify([panelBase, apiKey(auth)]))

  async function saveAuth(auth) {
    sessions.set(scopeOf(auth), auth)
    await input.client?.auth?.set({ path: { id: PROVIDER }, body: auth })
    return auth
  }

  async function refresh(auth, signal) {
    if (!auth.refresh) throw new Error("网页会话已过期，请重新登录 AI福利站")
    const current = sessions.get(scopeOf(auth))
    if (current && current.refresh !== auth.refresh && current.expires > Date.now()) return current
    if (refreshes.has(auth.refresh)) return refreshes.get(auth.refresh)
    const pending = api.renew(auth.refresh, signal).then(renewed => saveAuth({ ...auth, ...renewed }))
    refreshes.set(auth.refresh, pending)
    try { return await pending } finally { refreshes.delete(auth.refresh) }
  }

  async function withSession(auth, operation, signal) {
    const current = sessions.get(scopeOf(auth)) ?? auth
    try { return await operation(current.panelToken) }
    catch (error) {
      if (error.status !== 401) throw error
      const renewed = await refresh(current, signal)
      return operation(renewed.panelToken)
    }
  }

  async function groupRoutes(token, selectedKey, provision, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const usable = keys.filter(key => (key.status ?? "active") === "active" &&
      (!key.expires_at || Date.parse(key.expires_at) > Date.now()) &&
      (!key.quota || (key.quota_used ?? 0) < key.quota))
    if (selectedKey && !usable.some(key => key.key === selectedKey && groups.some(group => group.id === key.group_id))) {
      throw new Error("填写的 API Key 不属于此账号的有效 OpenAI 分组")
    }
    const groupKeys = {}
    for (const group of groups) {
      const existing = usable.find(key => key.group_id === group.id && key.key === selectedKey) ?? usable.find(key => key.group_id === group.id && key.key)
      if (existing) { groupKeys[group.id] = existing.key; continue }
      if (!provision || keys.some(key => key.group_id === group.id)) continue
      const created = await api.panel("/keys", { token, signal, method: "POST", body: { name: `magpie-apifuli-g${group.id}`, group_id: group.id } })
      if (typeof created?.key !== "string" || !created.key) throw new Error("AI福利站新建密钥后没有返回 API Key")
      groupKeys[group.id] = created.key
    }
    return { groups, groupKeys }
  }

  async function signIn(session, explicitKey = "", signal) {
    const profile = await api.profile(session.access_token, signal)
    const previous = signingIn.get(profile.id ?? profile.email) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      const available = await groupRoutes(session.access_token, explicitKey, !explicitKey && options.createKeysOnLogin !== false, signal)
      const primaryGroup = available.groups.find(group => available.groupKeys[group.id] === explicitKey)?.id ??
        available.groups.find(group => available.groupKeys[group.id])?.id
      const key = explicitKey || (primaryGroup ? available.groupKeys[primaryGroup] : "")
      if (!key) throw new Error("此账号没有可用的 OpenAI 分组 Key，请先在网站创建密钥")
      await api.models(key, signal)
      sessions.delete(scopeOf({ access: key }))
      routes.delete(scopeOf({ access: key }))
      return {
        type: "success", access: key, refresh: session.refresh_token, expires: session.expires_at,
        panelToken: session.access_token, accountId: profile.email,
        metadata: { userId: profile.id, email: profile.email, primaryGroup, ...available },
      }
    })
    const guard = profile.id ?? profile.email
    signingIn.set(guard, work)
    try { return await work } finally { if (signingIn.get(guard) === work) signingIn.delete(guard) }
  }

  async function cachedGroups(key) {
    if (!catalogFile) return undefined
    let data
    try { data = JSON.parse(await readFile(catalogFile, "utf8")) }
    catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined
      throw error
    }
    const entry = data[credentialHash(JSON.stringify([panelBase, key]))]
    if (!entry || !Array.isArray(entry.groups) || typeof entry.modelGroups !== "object") return undefined
    return { ...entry, groupKeys: { [entry.primaryGroup]: key } }
  }

  async function saveGroups(auth, metadata) {
    routes.set(scopeOf(auth), metadata)
    if (auth.panelToken) await saveAuth({ ...(sessions.get(scopeOf(auth)) ?? auth), metadata })
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let prior = {}
      try { prior = JSON.parse(await readFile(catalogFile, "utf8")) }
      catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error }
      for (const [group, key] of Object.entries(metadata.groupKeys)) {
        if (!key) continue
        prior[credentialHash(JSON.stringify([panelBase, key]))] = {
          groups: metadata.groups.filter(item => item.id === Number(group)), primaryGroup: Number(group),
          modelGroups: Object.fromEntries(Object.entries(metadata.modelGroups).filter(([, value]) => value === Number(group))),
        }
      }
      await mkdir(input.directory, { recursive: true })
      const temporary = `${catalogFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(prior) + "\n", { mode: 0o600 })
      await rename(temporary, catalogFile)
    })
    catalogWrite = pending
    await pending.catch(() => {})
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    if (!auth || !apiKey(auth)) return provider.models
    const savedRoutes = routes.get(scopeOf(auth)) ?? auth.metadata
    const available = auth.panelToken
      ? !refreshCatalog && savedRoutes?.groups && savedRoutes?.groupKeys ? savedRoutes :
        await withSession(auth, token => groupRoutes(token, "", false, signal), signal)
      : (savedRoutes?.groups ? savedRoutes : await cachedGroups(apiKey(auth))) ?? { groups: [], groupKeys: {} }
    const profile = auth.panelToken && available.groups.some(group => group.source === "dedicated")
      ? await withSession(auth, token => api.profile(token, signal), signal) : undefined
    const funded = group => {
      if (!profile) return true
      if (group.source === "dedicated") return profile.dedicatedBalance === undefined || profile.dedicatedBalance > 0
      return profile.balance > 0
    }
    const primary = auth.metadata?.primaryGroup ?? available.primaryGroup
    const groups = [...(available.groups ?? [])].sort((a, b) => Number(funded(b)) - Number(funded(a)) ||
      Number(b.id === primary) - Number(a.id === primary) || a.rate - b.rate)
    const selections = []
    for (const group of groups) {
      const key = available.groupKeys[group.id]
      if (!key) continue
      for (const model of await api.models(key, signal)) {
        if (!selections.some(entry => entry.model.id === model.id)) selections.push({ model, group, key })
      }
    }
    if (!selections.length) {
      for (const model of await api.models(apiKey(auth), signal)) selections.push({ model, key: apiKey(auth) })
    }
    const result = {}
    const queue = [...selections]
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (;;) {
        const selection = queue.shift()
        if (!selection) return
        const support = options.probeToolSupport === true ? await probe(selection.key, selection.model.id, signal) : undefined
        result[selection.model.id] = modelEntry(selection.model, baseUrl, selection.group, support, !selection.group || funded(selection.group))
      }
    }))
    const metadata = { ...auth.metadata, ...available, primaryGroup: primary,
      modelGroups: Object.fromEntries(selections.filter(entry => entry.group).map(entry => [entry.model.id, entry.group.id])) }
    await saveGroups(auth, metadata)
    return Object.fromEntries(selections.map(entry => [entry.model.id, result[entry.model.id]]))
  }

  async function loader(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return {}
    return {
      apiKey: apiKey(auth), baseURL: baseUrl,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), baseUrl + "/")
        const headers = new Headers(init.headers ?? request?.headers)
        headers.delete("authorization")
        headers.delete("x-api-key")
        headers.delete("x-goog-api-key")
        if (url.origin !== new URL(baseUrl).origin) return fetch(request ?? url, { ...init, headers, redirect: "manual" })
        const current = await getAuth()
        const source = init.body ?? (request?.body ? await request.clone().text() : undefined)
        const json = source !== undefined && (typeof source === "string" || source instanceof Uint8Array || source instanceof ArrayBuffer) &&
          !headers.get("content-type")?.includes("multipart")
        const parsed = json ? JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source)) : undefined
        const routing = routes.get(scopeOf(current)) ?? current.metadata
        const group = routing?.modelGroups?.[parsed?.model]
        const key = group ? routing.groupKeys[group] : apiKey(current)
        if (!key) throw new Error("此模型的分组密钥不可用，请刷新模型列表或重新登录 AI福利站")
        headers.set("authorization", `Bearer ${key}`)
        if (userAgent) headers.set("user-agent", userAgent)
        const settings = { ...init, signal: init.signal ?? request?.signal, headers, redirect: "manual" }
        const original = parsed && /\/responses\/?$/.test(url.pathname) && "input" in parsed ? normalizeResponses(parsed) : undefined
        if (!original) return fetch(request ?? url, { ...settings, body: source })
        const userScope = limitScope(baseUrl, key, original.model, "user")
        const modelScope = limitScope(baseUrl, key, original.model, "model")
        const packed = async () => ({ ...original, input: options.historyPacking === false || !Array.isArray(original.input) ? original.input :
          packHistory(original.input, { user: await cache.get(userScope), model: await cache.get(modelScope) }) })
        let body = await packed()
        let retriedUserAgent = false
        let retriedHistory = false
        for (;;) {
          headers.delete("content-length")
          const sentModels = Array.isArray(body.input) ? modelRecordCount(body.input) : 0
          const remember = async feedback => {
            if (feedback.metric === "user") return cache.remember(userScope, "user", feedback.limit)
            if (feedback.limit === undefined && !sentModels) return
            const budget = feedback.limit === undefined ? Math.max(0, Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) - 5) : Math.max(0, feedback.limit - 5)
            await cache.remember(modelScope, "model", budget)
          }
          const upstream = await fetch(request ?? url, { ...settings, body: JSON.stringify(body) })
          const inspected = await inspectStream(upstream, remember, { peek: !retriedHistory || !retriedUserAgent })
          const stream = inspected.response.headers.get("content-type")?.includes("text/event-stream")
          const payload = !stream && (!upstream.ok || upstream.headers.get("content-type")?.includes("json"))
            ? await inspected.response.clone().json().catch(() => undefined) : undefined
          const hasOutput = Boolean(payload?.output?.length || payload?.response?.output?.length)
          const feedback = inspected.feedback ?? (!hasOutput ? turnFeedback(payload) : undefined)
          const code = inspected.code ?? payload?.error?.code
          if (!retriedUserAgent && code === "client_not_allowed" && !hasOutput) {
            retriedUserAgent = true
            headers.set("user-agent", UA_PRESETS.opencode)
            await inspected.response.body?.cancel()
            continue
          }
          if (feedback) await remember(feedback)
          if (!feedback || retriedHistory || hasOutput || options.historyPacking === false || !Array.isArray(original.input)) return inspected.response
          const retry = await packed()
          const count = records => feedback.metric === "model" ? modelRecordCount(records) : records.filter(record => record.role === "user").length
          if (count(retry.input) >= count(body.input)) return inspected.response
          retriedHistory = true
          body = retry
          await inspected.response.body?.cancel()
        }
      },
    }
  }

  async function usage(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return { error: "账号未登录", windows: [] }
    const [wallet, status] = await Promise.allSettled([
      api.json(`${baseUrl}/usage?timezone=Asia%2FShanghai`, { token: apiKey(auth) }).catch(() => undefined),
      auth.panelToken ? withSession(auth, token => api.status(token)) : Promise.resolve(undefined),
    ])
    const windows = []
    let balance
    if (wallet.status === "fulfilled" && wallet.value) {
      const data = wallet.value
      try { balance = amount(data.balance, "余额") } catch { balance = 0 }
      const total = Number(data.usage?.total?.actual_cost ?? 0)
      windows.push({ name: "账户余额", amount: balance, limit: balance + total, unit: data.unit ?? "USD" })
      if (data.usage?.today) {
        const today = data.usage.today
        windows.push({ name: "今日消费", aside: true, display:
          `${Number(today.actual_cost ?? 0).toFixed(4)} USD · ${today.requests ?? 0} 次请求 · ${today.total_tokens ?? 0} tokens` })
      }
    } else if (auth.panelToken) {
      const profile = await withSession(auth, token => api.profile(token)).catch(() => undefined)
      if (profile) { balance = profile.balance; windows.push({ name: "账户余额", amount: profile.balance, unit: "USD" }) }
    }
    const state = status.status === "fulfilled" ? status.value : undefined
    windows.push({ name: "每日签到", aside: true, ...(state?.until ? { resetsAt: state.until } : {}), display:
      !auth.panelToken ? "需登录（网页令牌或浏览器）后自动签到" :
        status.status === "rejected" ? (status.reason?.message ?? "签到状态读取失败") :
        !state.enabled ? "签到已暂停" : state.claimed ? `本轮已签到${state.streak === undefined ? "" : ` · 连续 ${state.streak} 天`}` :
          `本轮可领 ${state.amount ?? "?"} 额度` })
    return { plan: "钱包余额", ...(balance === undefined ? {} : { balance: `${balance.toFixed(2)} USD` }), windows }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth.panelToken) return { outcome: "ineligible", message: "请使用浏览器或网页令牌登录后签到" }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)
    const operation = (async () => {
      try {
        const state = await withSession(auth, token => api.status(token))
        if (!state.enabled) return { outcome: "inactive", until: state.until, message: "签到已暂停" }
        if (state.claimed) return { outcome: "done", until: state.until, ...(state.streak === undefined ? {} : { streak: state.streak }), message: "本轮已签到" }
        const { credit, state: next } = await withSession(await getAuth(), token => api.claim(token))
        const confirmed = await withSession(await getAuth(), token => api.status(token)).catch(() => next)
        return { outcome: "claimed", credit: credit ?? confirmed?.amount, until: confirmed?.until ?? state.until,
          ...(confirmed?.streak === undefined ? {} : { streak: confirmed.streak }),
          message: `签到成功${credit === undefined ? "" : `，获得 ${credit} 额度`}` }
      } catch (error) {
        if (error.status === 409 || /ALREADY_CLAIMED|CHECKIN_ALREADY_CLAIMED/i.test(String(error.code))) {
          const state = await withSession(await getAuth(), token => api.status(token)).catch(() => undefined)
          return { outcome: "done", ...(state ? { until: state.until } : {}), message: "本轮已签到" }
        }
        if (/captcha|turnstile|验证/i.test(String(error.code) + error.message)) return { outcome: "captcha", message: "网站要求验证，请在浏览器完成签到" }
        if (error.status === 403 && /暂停|disabled|inactive/i.test(error.message)) return { outcome: "inactive", message: "签到已暂停" }
        return { outcome: "failed", message: error.status === 401 ? "网页会话已过期，请重新登录 AI福利站" : error.message }
      }
    })()
    claims.set(scope, operation)
    try { return await operation } finally { claims.delete(scope) }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = { ...config.provider[PROVIDER], name: "AI福利站", npm: "@ai-sdk/openai", api: baseUrl,
        models: Object.fromEntries(Object.entries(MODEL_SPECS).map(([id, spec]) => [id, modelEntry({ id, display_name: spec.name }, baseUrl)])) }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/jpeg;base64,${readFileSync(new URL("./icon-apifuli.jpg", import.meta.url)).toString("base64")}`,
      refreshLead: 300000,
      async refresh(auth) { return auth.refresh ? refresh(auth) : {} },
      loader, usage, checkin,
      methods: [
        { type: "api", label: "AI福利站 账号密码登录（可自动签到）", prompts: [
          { type: "text", key: "email", message: "登录邮箱", placeholder: "you@example.com" },
          { type: "password", key: "password", message: "密码" },
          { type: "password", key: "apiKey", message: "API Key（留空则自动复用或创建）" },
        ], async authorize(values, { signal } = {}) {
          try {
            const email = String(values.email ?? "").trim()
            const password = String(values.password ?? "")
            if (!email || !password) throw new Error("请填写邮箱和密码")
            const data = await api.login(email, password, signal)
            const session = {
              access_token: data.access_token,
              refresh_token: String(data.refresh_token ?? ""),
              expires_at: Number(data.expires_in) > 0 ? Date.now() + Number(data.expires_in) * 1000 : 0,
            }
            return await signIn(session, String(values.apiKey ?? "").trim(), signal)
          } catch (error) { return { type: "failed", error: error.message } }
        } },
        { type: "oauth", label: "AI福利站 浏览器登录（可自动签到）",
          async authorize(_values, { signal } = {}) {
            const browser = await openBrowserSession(`${panelBase}/login`, { signal })
            return { url: "", method: "auto", opened: true, instructions: "请在独立的 Chrome / Edge 窗口登录 AI福利站，登录后会自动完成。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(callbackSignal ?? signal)
                  if (!session) return { type: "failed", error: "未取得 AI福利站 登录会话" }
                  return await signIn(parseSession(JSON.stringify(session)), "", callbackSignal ?? signal)
                } catch (error) { return { type: "failed", error: error.message } }
                finally { await browser.close().catch(() => {}) }
              } }
          } },
        { type: "api", label: "AI福利站 API Key", prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await api.models(key, signal)
              return { type: "success", key, metadata: { keyId: credentialHash(key), ...await cachedGroups(key) } }
            } catch (error) { return { type: "failed", error: error.message } }
          } },
        { type: "api", label: "AI福利站 网页令牌（可自动签到）", prompts: [
          { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
          { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）" },
          { type: "password", key: "apiKey", message: "API Key（留空则复用或创建）" },
        ], async authorize(values, { signal } = {}) {
          try { return await signIn(parseSession(values.accessToken, values.refreshToken), String(values.apiKey ?? "").trim(), signal) }
          catch (error) { return { type: "failed", error: error.message } }
        } },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}
