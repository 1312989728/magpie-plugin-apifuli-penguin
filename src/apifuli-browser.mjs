// 使用独立的临时浏览器会话登录 AI福利站，结束后只清理本次 profile。
// 与 chatflowsai 版本同构；apifuli 的 localStorage 键名一致（auth_token/refresh_token/auth_user/token_expires_at）。
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

const browsers = new Set()
process.once("exit", () => {
  for (const browser of browsers) browser.kill("SIGKILL")
})

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.APIFULI_PROFILE) return env.APIFULI_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "apifuli-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "apifuli-browser")
}

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.APIFULI_BROWSER && existsSync(env.APIFULI_BROWSER)) return env.APIFULI_BROWSER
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
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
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
  } catch {
    return undefined
  }
}

function evaluate(webSocketUrl, expression) {
  return new Promise((resolveValue, reject) => {
    const socket = new WebSocket(webSocketUrl)
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error("AI福利站登录会话读取超时"))
    }, 3000)
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }))
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error("无法读取 AI福利站 登录会话"))
    }
    socket.onmessage = event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (message.error) {
        reject(new Error(message.error.message || "无法读取 AI福利站 登录会话"))
        return
      }
      if (message.result?.exceptionDetails) {
        reject(new Error(message.result.exceptionDetails.exception?.description || "无法读取 AI福利站 登录会话"))
        return
      }
      resolveValue(message.result?.result?.value)
    }
  })
}

export async function openBrowserSession(url, { signal, root = profileRoot(), timeoutMs = 5 * 60 * 1000, headless = false } = {}) {
  signal?.throwIfAborted()
  const browserPath = findBrowser()
  if (!browserPath) throw new Error("未找到 Chrome 或 Edge。请设置 APIFULI_BROWSER，或使用网页令牌登录")

  const port = await freePort()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(root)
  const directory = mkdtempSync(join(absoluteRoot, "login-"))
  if (dirname(directory) !== absoluteRoot || !directory.startsWith(absoluteRoot + sep)) throw new Error("临时浏览器目录不在设置的目录内")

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
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(callbackSignal = signal) {
      const expires = Date.now() + timeoutMs
      while (!exited && Date.now() < expires) {
        callbackSignal?.throwIfAborted()
        if (spawnError) throw new Error(`浏览器无法启动：${spawnError}`)
        try {
          const target = await pageTarget(port, new URL(url).origin)
          if (target) {
            const value = await evaluate(target.webSocketDebuggerUrl,
              '({access_token:localStorage.getItem("auth_token"),refresh_token:localStorage.getItem("refresh_token"),user:localStorage.getItem("auth_user"),expires_at:localStorage.getItem("token_expires_at")})')
            if (typeof value?.access_token === "string" && value.access_token.trim()) {
              let email
              try { email = value.user ? JSON.parse(value.user)?.email : undefined } catch {}
              const expiresAt = Number(value.expires_at)
              return {
                access_token: value.access_token.trim(),
                refresh_token: typeof value.refresh_token === "string" ? value.refresh_token.trim() : "",
                email: typeof email === "string" ? email : undefined,
                expires_at: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
              }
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
