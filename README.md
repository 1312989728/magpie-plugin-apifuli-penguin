# magpie-plugin-apifuli-penguin

合一 Magpie / OpenCode 插件：**一个插件同时注册两个供应商**，各自独立的登录方式、每日签到与模型列表。

| 供应商 | provider id | 站点 | 登录方式 | 自动签到 |
|---|---|---|---|---|
| Penguin Go | `penguin` | https://go.penguin.ooo | ① 浏览器 OAuth（qying.site，可签到） ② API Key（仅对话） | ✅（需浏览器登录） |
| AI福利站 | `apifuli` | https://apifuli.com | ① 账号密码 ② 浏览器 ③ 网页令牌 ④ API Key | ✅（账号密码/浏览器/网页令牌；纯 API Key 不行） |

## 安装

从 GitHub 安装（推荐，公开仓库）：

```powershell
magpie plugin add github:1312989728/magpie-plugin-apifuli-penguin
```

或从本地目录安装：

```powershell
& "D:\Program Files (x86)\magpie\magpie.exe" plugin add "I:\02AIing\magpie-plugin-apifuli-penguin"
```

装好后 Magpie 的供应商列表里会同时出现 **Penguin Go** 与 **AI福利站** 两个条目，各自登录。

## 登录与签到

- **Penguin Go**：只能走 qying.site OAuth 第三方登录（无账号密码）；会话是 Cookie + CSRF，签到走 `POST /api/me/daily-checkin`。纯 API Key 只能对话、不能签到。
  - 普通账号的 `/api/openai/*` 会返回 `403 vip_required`，插件改用 **MMSP**：`https://go.penguin.ooo/api/v1`，把 OpenAI Chat Completions / Responses 请求翻译成 `POST /api/v1/stream` 的 SSE 协议（见 `src/mmsp.mjs`）。
  - 登录时插件会把 Cookie、csrfToken 一起存进 magpie 的凭据（带 `refresh` 字段才会按 oauth 保存），这样 magpie 的每日签到钩子能直接签到；纯 API Key 登录则只保存 key。
  - 模型以站点实时 `/api/v1/models` 为准（21 个），默认给出 `deepseek-v4-pro / deepseek-flash / gemini-3.8-flash / gemini-3.6-flash / gemini-3.1-pro-preview`。余额为 0 时只有签到送的 Gemini 专用额度可用。
- **AI福利站**：账号密码 / 浏览器 / 网页令牌三种方式均可签到（走 `POST /api/v1/redeem/checkin`，需 panelToken）。纯 API Key 只能对话。
- 两个供应商的模型都带 **思考等级**（low/medium/high/xhigh/max），Codex 里可切换。

## 文件结构

```
src/
  index.mjs            # 入口：导出 PenguinPlugin / ApifuliPlugin 两个工厂（host 分别调用→双 provider）
  penguin.mjs          # Penguin Go 工厂
  penguin-client.mjs   # Penguin Go 面板/网关客户端（Cookie+CSRF、签到、密钥）
  penguin-models.mjs   # Penguin Go 模型占位 + modelEntry
  penguin-browser.mjs  # Penguin Go OAuth 浏览器取 Cookie（CDP）
  apifuli.mjs          # AI福利站 工厂
  apifuli-client.mjs   # AI福利站 面板/网关客户端（登录、分组、签到、续期）
  apifuli-models.mjs   # AI福利站 模型占位 + modelEntry + 工具探测
  apifuli-browser.mjs  # AI福利站 浏览器取 localStorage 令牌（CDP）
  history.mjs          # 长会话历史打包（apifuli）
  turn-limits.mjs      # 每轮/每模型 token 预算学习（apifuli）
  stream-limits.mjs    # 流式响应限额解析（apifuli）
  icon-penguin.png     # Penguin 图标
  icon-apifuli.jpg     # AI福利站 图标
scripts/
  smoke.mjs            # 本地冒烟测试（node scripts/smoke.mjs）
```

## 冒烟测试

```powershell
node scripts/smoke.mjs
# SMOKE OK / providers: penguin + apifuli / ...（两站模型均 reasoning=true，带 5 档 variants）
```

## 说明

- 两个工厂完全独立、互不共享状态；合并后仍可单独删除其中一个供应商（改 `src/index.mjs` 只导出其中一个工厂即可）。
- Penguin Go 走 MMSP（`/api/v1` + `src/mmsp.mjs` 协议翻译），AI福利站走 OpenAI 兼容 `/v1`，各自用自己的 API Key 作 Bearer。
- 浏览器登录用的 profile 持久保存在 `%LOCALAPPDATA%\magpie\penguin-browser\profile`，qying.site 会话会保留，下次重新登录通常无需再输一次。
