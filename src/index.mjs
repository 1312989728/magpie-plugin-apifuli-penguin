// 合一插件：一个 magpie 插件同时登记两个供应商
//   1) Penguin Go（go.penguin.ooo）—— 浏览器 OAuth / API Key，每日签到
//   2) AI福利站（apifuli.com）—— 账号密码 / 浏览器 / 网页令牌 / API Key，每日签到、分组模型
//
// magpie host 对单个插件模块的约定（实测 host servers() 行为）：
//   - import 该模块 → 遍历所有 function 导出 → 每个都以 (input, options) 调用
//   - 每个工厂返回 { config?(cfg), auth:{provider,...}, provider:{id, models} }
//   - host 用 auth.provider 作为该方法 provider id，用 provider.id/models 注册模型
// 因此模块「只」导出两个工厂函数：PenguinPlugin / ApifuliPlugin，
// host 会分别调用二者，从而在一个插件内注册两个 provider。各自独立、互不干扰。

export { PenguinPlugin } from "./penguin.mjs"
export { ApifuliPlugin } from "./apifuli.mjs"
