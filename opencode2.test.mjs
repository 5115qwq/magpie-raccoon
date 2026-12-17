import { expect, test } from "bun:test"
import { setup } from "./opencode2.mjs"

test("unload isolates cleanup failures and does not call missing hooks", async () => {
  const calls = []
  const mod = {
    async good() { return { async close() { calls.push("closed") } } },
    async bad() { return { close() { throw new Error("fixture cleanup") } } },
    _internal: { async resetProxyAgents() { calls.push("proxies") } },
  }
  const ctx = {
    integration: {
      connection: { async active() {}, async resolve() {} },
      async transform(editor) { editor({ add() {}, delete() {}, update() {} }) },
    },
    provider: {
      async transform(editor) { editor({ add() {}, delete() {}, update() {} }) },
      async reload() {},
    },
    aisdk: { async hook() {} },
    model: { async reload() {} },
  }
  const dispose = await setup(ctx, mod)
  await dispose()
  expect(calls).toEqual(["closed", "proxies"])
  mod.failing = async () => ({
    async close() { calls.push("failed-closed") },
    async config(config) { config.provider = { broken: { npm: "@ai-sdk/openai-compatible", models: { one: {} } } } },
    provider: { id: "broken", async models() { return { one: { id: "one" } } } },
  })
  const path = []
  const broken = {
    integration: {
      connection: {
        async active() { return { type: "credential", id: "broken" } },
        async resolve() { return { type: "oauth", access: "fixture" } },
      },
      async transform() { throw new Error("fixture transform") },
    },
    provider: {
      async transform(editor) { path.push("provider-transform"); return ctx.provider.transform(editor) },
      async reload() { path.push("provider-reload"); throw new Error("fixture reload") },
    },
    aisdk: { async hook() { path.push("sdk-hook"); throw new Error("fixture sdk hook") } },
    model: ctx.model,
  }
  await setup(broken, { failing: mod.failing })
  expect(path).toContain("provider-transform")
  expect(path).toContain("sdk-hook")
  expect(calls).toEqual(["closed", "proxies", "failed-closed"])
  const waitingPath = []
  let closePage = 0
  const waiting = {
    integration: {
      connection: {
        async active() { return { type: "credential", id: "waiting" } },
        async resolve() { return { type: "oauth", access: "fixture" } },
      },
      async transform(editor) { editor({ add() {}, delete() {}, update() {} }) },
    },
    provider: { async transform(editor) { editor({ add() {}, delete() {}, update() {} }) }, async reload() { waitingPath.push("reloaded") } },
    aisdk: { async hook() {} }, model: { async reload() {} },
  }
  const disposeWaiting = await setup(waiting, {
    async waiting() {
      return {
        async close() { closePage += 1 },
        async config(config) { config.provider = { waiting: { npm: "@ai-sdk/openai-compatible", models: { one: {} } } } },
        auth: { provider: "waiting", loader: () => ({}) },
        provider: { id: "waiting", async models() { return {} } },
      }
    },
  })
  await disposeWaiting()
  expect(closePage).toBe(1)
  expect(waitingPath).toEqual(["reloaded"])
})
