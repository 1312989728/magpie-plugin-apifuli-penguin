// 使用独立的浏览器 profile 完成 Penguin Go 的 OAuth 登录（qying.site），
// 登录后通过 CDP 的 Network.getAllCookies 读取 go.penguin.ooo 的会话 Cookie。
// profile 持久保留，下次重新登录可直接复用 qying.site 的会话。
import { spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

const browsers = new Set()
process.once("exit", () => { for (const browser of browsers) browser.kill("SIGKILL") })

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.PENGUIN_PROFILE) return env.PENGUIN_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "penguin-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "penguin-browser")
}

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.PENGUIN_BROWSER && existsSync(env.PENGUIN_BROWSER)) return env.PENGUIN_BROWSER
  const home = env.HOME || ""
  const candidates = platform === "win32"
    ? [
        join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
        join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
        join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
      ]
    : platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  return candidates.find(path => path && existsSync(path)) ?? ""
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolvePort(port))
    })
  })
}

async function pageTarget(port, origin) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
    if (!response.ok) return undefined
    return (await response.json()).find(target => target.type === "page" && target.webSocketDebuggerUrl && new URL(target.url).origin === origin)
  } catch { return undefined }
}

// 通过 CDP 读取所有 Cookie（含 HttpOnly）。返回 [{name,value}] 仅限目标域名。
function getAllCookies(webSocketUrl, origin) {
  return new Promise((resolveValue, reject) => {
    const socket = new WebSocket(webSocketUrl)
    const host = new URL(origin).hostname
    const timer = setTimeout(() => { socket.close(); reject(new Error("Penguin Go 登录会话读取超时")) }, 4000)
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Network.getAllCookies", params: {} }))
    socket.onerror = () => { clearTimeout(timer); reject(new Error("无法读取 Penguin Go 登录会话")) }
    socket.onmessage = event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (message.error) return reject(new Error(message.error.message || "无法读取 Cookie"))
      const list = message.result?.cookies ?? []
      // 只保留主域及其父域的 Cookie（host 结尾匹配），外加 qying 的回调不需保留。
      resolveValue(list.filter(c => c.domain && (c.domain.replace(/^\./, "") === host || host.endsWith(c.domain.replace(/^\./, ""))))
        .map(c => ({ name: c.name, value: c.value })))
    }
  })
}

export async function openBrowserSession(url, { signal, root = profileRoot(), timeoutMs = 5 * 60 * 1000, headless = false } = {}) {
  signal?.throwIfAborted()
  const browserPath = findBrowser()
  if (!browserPath) throw new Error("未找到 Chrome 或 Edge。请设置 PENGUIN_BROWSER，或改用 API Key 登录")

  const port = await freePort()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(root)
  // 用固定 profile（不是每次新建临时目录）：qying.site 的登录 Cookie 会留在里面，
  // 下次重新登录时 OAuth 能直接复用会话、不用再手动登录一遍。
  const directory = join(absoluteRoot, "profile")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (dirname(directory) !== absoluteRoot || !directory.startsWith(absoluteRoot + sep)) throw new Error("浏览器目录不在设置的目录内")

  const child = spawn(browserPath, [
    `--user-data-dir=${directory}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    "--new-window",
    url,
  ], { stdio: "ignore", windowsHide: false })
  browsers.add(child)
  let exited = false
  let spawnError
  child.once("error", error => { spawnError = error.message; exited = true })
  child.once("exit", () => { exited = true })

  let closing
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      browsers.delete(child)
      signal?.removeEventListener("abort", abort)
      if (!exited && child.pid && process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      }
      if (!exited) child.kill("SIGTERM")
      await new Promise(resolveDone => {
        if (exited) return resolveDone()
        const timeout = setTimeout(resolveDone, 2000)
        child.once("exit", () => { clearTimeout(timeout); resolveDone() })
      })
      if (!exited) child.kill("SIGKILL")
      // 保留 profile 目录（含 qying.site 登录 Cookie），不删除。
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  const origin = new URL(url).origin
  return {
    close,
    // 等待用户在浏览器完成 OAuth 登录后，返回站点会话 Cookie（数组）。
    // 判定标准：用当前 Cookie 请求 /api/session 能拿到 user.id 才算登录成功。
    // 不能按 Cookie 名字猜：OAuth 授权页会立刻种下 relay_oauth_state、relay_oauth_browser
    // 这类中间态 Cookie（"oauth" 里含 "auth"），会被误判成已登录。
    async session(callbackSignal = signal) {
      const expires = Date.now() + timeoutMs
      const sessionUrl = new URL("/api/session", origin).href
      while (!exited && Date.now() < expires) {
        callbackSignal?.throwIfAborted()
        if (spawnError) throw new Error(`浏览器无法启动：${spawnError}`)
        try {
          const target = await pageTarget(port, origin)
          if (target) {
            const cookies = await getAllCookies(target.webSocketDebuggerUrl, origin)
            if (cookies.length) {
              const cookie = cookies.map(c => `${c.name}=${c.value}`).join("; ")
              try {
                const response = await fetch(sessionUrl, {
                  headers: { cookie, "user-agent": "magpie-penguin-login" },
                  signal: AbortSignal.timeout(8000),
                })
                if (response.ok) {
                  const body = await response.json().catch(() => undefined)
                  if (body?.user?.id) return cookies
                }
              } catch {}
            }
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 750))
      }
      return null
    },
  }
}
