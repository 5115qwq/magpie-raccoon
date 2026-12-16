import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  apiPathFamily,
  fetchWithHostFailover,
  isVolcWafBlock,
  resetHostFailoverCache,
} from "./host-failover.mjs"

const WWW = "https://www.xiaohuanxiong.com"
const BARE = "https://xiaohuanxiong.com"
let savedEnv

beforeEach(() => {
  savedEnv = {
    main: process.env.RACCOON_MAIN_SITE_URL,
    fallback: process.env.RACCOON_FALLBACK_SITE_URL,
  }
  delete process.env.RACCOON_MAIN_SITE_URL
  delete process.env.RACCOON_FALLBACK_SITE_URL
  resetHostFailoverCache()
})

afterEach(() => {
  for (const [key, value] of [["RACCOON_MAIN_SITE_URL", savedEnv.main], ["RACCOON_FALLBACK_SITE_URL", savedEnv.fallback]]) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetHostFailoverCache()
})

function waf(header = "x-tt-system-error") {
  const values = header === "proxy-status"
    ? { "proxy-status": "9999999403061000" }
    : { "x-tt-system-error": "3" }
  return new Response("", { status: 403, headers: values })
}

test("recognizes only the two Volcengine WAF signatures on HTTP 403", () => {
  expect(isVolcWafBlock(waf())).toBe(true)
  expect(isVolcWafBlock(waf("proxy-status"))).toBe(true)
  expect(isVolcWafBlock(Response.json({ code: 403 }, { status: 403 }))).toBe(false)
  expect(isVolcWafBlock(new Response("", { status: 200, headers: { "x-tt-system-error": "3" } }))).toBe(false)
})

test("cancels a WAF body and retries a string-body POST on the bare host", async () => {
  const calls = []
  const controller = new AbortController()
  let cancelled = false
  const rejected = waf()
  rejected.body.cancel = async () => { cancelled = true }
  const init = {
    method: "POST",
    headers: { Authorization: "Bearer token", "Content-Type": "application/json" },
    body: JSON.stringify({ claim_token: "claim" }),
    signal: controller.signal,
  }
  const fetchImpl = async (url, received) => {
    calls.push({ url, received })
    return calls.length === 1 ? rejected : Response.json({ code: 0, data: { points: 300 } })
  }
  const response = await fetchWithHostFailover(`${WWW}/api/web/points/v2/daily-claim?source=desktop`, init, fetchImpl)
  expect(response.status).toBe(200)
  expect(cancelled).toBe(true)
  expect(calls.map((call) => new URL(call.url).origin)).toEqual([WWW, BARE])
  expect(calls.map((call) => new URL(call.url).pathname + new URL(call.url).search)).toEqual([
    "/api/web/points/v2/daily-claim?source=desktop",
    "/api/web/points/v2/daily-claim?source=desktop",
  ])
  expect(calls[1].received).toBe(init)
})

test("does not retry an application 401 or 403", async () => {
  for (const status of [401, 403]) {
    let calls = 0
    const response = await fetchWithHostFailover(`${WWW}/api/web/points/v1/balance`, {}, async () => {
      calls++
      return Response.json({ code: status, message: "application refusal" }, { status })
    })
    expect(response.status).toBe(status)
    expect(calls).toBe(1)
  }
})

test("caches a working origin per API family and keeps other families independent", async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (calls.length === 1) return waf()
    return Response.json({ code: 0, data: {} })
  }
  await fetchWithHostFailover(`${WWW}/api/web/points/v1/balance`, {}, fetchImpl)
  await fetchWithHostFailover(`${WWW}/api/web/points/v2/bills?type=income`, {}, fetchImpl)
  expect(new URL(calls[2]).origin).toBe(BARE)

  await fetchWithHostFailover(`${WWW}/api/web/llm/v2/model_catalog`, {}, fetchImpl)
  expect(new URL(calls[3]).origin).toBe(WWW)
  await fetchWithHostFailover(`${WWW}/api/web/points/v1/balance`, {}, fetchImpl)
  expect(new URL(calls[4]).origin).toBe(BARE)
  expect(calls).toHaveLength(5)
})

test("a bare-host input fails over to www and GET init is preserved", async () => {
  const calls = []
  const headers = new Headers({ Accept: "application/json" })
  const init = { method: "GET", headers }
  const response = await fetchWithHostFailover(`${BARE}/api/web/office/v3/setting_info`, init, async (url, received) => {
    calls.push({ url, received })
    return calls.length === 1 ? waf("proxy-status") : Response.json({ code: 0 })
  })
  expect(response.status).toBe(200)
  expect(calls.map((call) => new URL(call.url).origin)).toEqual([BARE, WWW])
  expect(calls[0].received).toBe(init)
  expect(calls[1].received).toBe(init)
})

test("an explicit main origin has no fallback unless one is explicitly configured", async () => {
  process.env.RACCOON_MAIN_SITE_URL = "https://main.example/base"
  let calls = 0
  await fetchWithHostFailover("https://main.example/api/web/points/v1/balance", {}, async () => {
    calls++
    return waf()
  })
  expect(calls).toBe(1)

  process.env.RACCOON_FALLBACK_SITE_URL = "https://fallback.example/"
  const urls = []
  const response = await fetchWithHostFailover("https://main.example/api/web/points/v1/balance?x=1", {}, async (url) => {
    calls++
    urls.push(url)
    return calls === 2 ? waf() : Response.json({ code: 0 })
  })
  expect(response.status).toBe(200)
  expect(calls).toBe(3)
  expect(urls).toEqual([
    "https://main.example/api/web/points/v1/balance?x=1",
    "https://fallback.example/api/web/points/v1/balance?x=1",
  ])
})

test("custom fallback retries the same path and query", async () => {
  process.env.RACCOON_MAIN_SITE_URL = "https://main.example"
  process.env.RACCOON_FALLBACK_SITE_URL = "https://fallback.example"
  const urls = []
  await fetchWithHostFailover("https://main.example/api/web/auth/v1/entitlement_info?full=1", {}, async (url) => {
    urls.push(url)
    return urls.length === 1 ? waf() : Response.json({ code: 0 })
  })
  expect(urls).toEqual([
    "https://main.example/api/web/auth/v1/entitlement_info?full=1",
    "https://fallback.example/api/web/auth/v1/entitlement_info?full=1",
  ])
})

test("path families group API versions without merging products", () => {
  expect(apiPathFamily("/api/web/points/v1/balance")).toBe("/api/web/points")
  expect(apiPathFamily("/api/web/points/v2/bills")).toBe("/api/web/points")
  expect(apiPathFamily("/api/web/llm/v2/model_catalog")).toBe("/api/web/llm")
})

test("a cached origin expires and is probed again", async () => {
  const now = Date.now
  let clock = 1_000_000
  Date.now = () => clock
  try {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      return Response.json({ code: 0 })
    }
    await fetchWithHostFailover(`${WWW}/api/web/points/v1/balance`, {}, fetchImpl)
    clock += 11 * 60_000
    await fetchWithHostFailover(`${WWW}/api/web/points/v1/balance`, {}, fetchImpl)
    expect(calls.map((url) => new URL(url).origin)).toEqual([WWW, WWW])
  } finally {
    Date.now = now
  }
})
