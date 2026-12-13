// Smoke test: 加载合一插件，校验两个供应商工厂都能构建、config() 正常、签到守卫生效。
import assert from "node:assert/strict"
import { ApifuliPlugin, PenguinPlugin } from "../src/index.mjs"

const fakeInput = {
  directory: process.env.TEMP || "/tmp",
  client: { auth: { set: async ({ body }) => { globalThis.__lastAuth = body } } },
}

// ---- Penguin Go ----
const penguin = await PenguinPlugin(fakeInput, {})
assert.equal(typeof penguin.config, "function", "penguin config hook")
assert.equal(typeof penguin.auth.loader, "function", "penguin loader")
assert.equal(typeof penguin.auth.usage, "function", "penguin usage")
assert.equal(typeof penguin.auth.checkin, "function", "penguin checkin")
assert.ok(Array.isArray(penguin.auth.methods) && penguin.auth.methods.length >= 2, "penguin methods")
assert.equal(penguin.provider.id, "penguin", "penguin provider id")

const pcfg = {}
await penguin.config(pcfg)
assert.ok(pcfg.provider.penguin, "penguin provider registered")
assert.equal(pcfg.provider.penguin.api, "https://go.penguin.ooo/api/v1")
const pmodels = Object.keys(pcfg.provider.penguin.models)
assert.ok(pmodels.length > 0, "penguin default models present")
for (const id of pmodels) {
  assert.equal(pcfg.provider.penguin.models[id].reasoning, true, `penguin ${id} reasoning`)
  assert.ok(Object.keys(pcfg.provider.penguin.models[id].variants).length >= 5, `penguin ${id} variants`)
}

const pci = await penguin.auth.checkin(async () => ({ key: "sk-test" }))
assert.equal(pci.outcome, "ineligible", "penguin checkin needs cookie")
const pu = await penguin.auth.usage(async () => ({}))
assert.equal(pu.error, "账号未登录", "penguin usage no-login error")

// ---- AI福利站 ----
const apifuli = await ApifuliPlugin(fakeInput, {})
assert.equal(typeof apifuli.config, "function", "apifuli config hook")
assert.equal(typeof apifuli.auth.loader, "function", "apifuli loader")
assert.ok(Array.isArray(apifuli.auth.methods) && apifuli.auth.methods.length >= 4, "apifuli methods")
assert.equal(apifuli.provider.id, "apifuli", "apifuli provider id")

const acfg = {}
await apifuli.config(acfg)
assert.ok(acfg.provider.apifuli, "apifuli provider registered")
assert.equal(acfg.provider.apifuli.api, "https://apifuli.com/v1")
const amodels = Object.keys(acfg.provider.apifuli.models)
assert.ok(amodels.length > 0, "apifuli default models present")
for (const id of amodels) {
  assert.equal(acfg.provider.apifuli.models[id].reasoning, true, `apifuli ${id} reasoning`)
  assert.ok(Object.keys(acfg.provider.apifuli.models[id].variants).length >= 5, `apifuli ${id} variants`)
}

const aci = await apifuli.auth.checkin(async () => ({ key: "sk-test" }))
assert.equal(aci.outcome, "ineligible", "apifuli checkin needs panelToken")
const au = await apifuli.auth.usage(async () => ({}))
assert.equal(au.error, "账号未登录", "apifuli usage no-login error")

// ---- 两个 provider id 不同，才能共存于同一插件 ----
assert.notEqual(penguin.provider.id, apifuli.provider.id, "distinct provider ids")

console.log("SMOKE OK")
console.log("providers:", penguin.provider.id, "+", apifuli.provider.id)
console.log("penguin methods:", penguin.auth.methods.map(m => `${m.type}:${m.label}`).join(" | "))
console.log("apifuli methods:", apifuli.auth.methods.map(m => `${m.type}:${m.label}`).join(" | "))
console.log("penguin models:", pmodels.join(", "))
console.log("apifuli models:", amodels.join(", "))
console.log("penguin checkin(no cookie):", JSON.stringify(pci))
console.log("apifuli checkin(no token):", JSON.stringify(aci))
