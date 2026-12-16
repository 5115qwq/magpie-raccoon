import { afterEach, beforeEach, expect, test } from "bun:test"
import { RaccoonAuthPlugin, _internal } from "./index.mjs"

let server = null
let savedEnv = null
const TOUCHED = [
  "RACCOON_MAIN_SITE_URL",
  "RACCOON_MIN_REQUEST_INTERVAL_MS",
  "RACCOON_REQUEST_JITTER_MS",
  "RACCOON_RISK_THRESHOLD",
  "RACCOON_RISK_COOLDOWN_MS",
  "RACCOON_RISK_COOLDOWN_MAX_MS",
  "RACCOON_RETRY_MAX",
  "RACCOON_RETRY_BASE_MS",
  "RACCOON_RETRY_CAP_MS",
  "RACCOON_NET_RETRY_MAX",
  "RACCOON_NONSTREAM_TIMEOUT_MS",
  "RACCOON_CHAT_TIMEOUT_MS",
  "RACCOON_STREAM_IDLE_MS",
  "RACCOON_STREAM_TOTAL_MS",
  "RACCOON_BILL_CREDIT",
  "RACCOON_BILL_CREDIT_TIMEOUT_MS",
]

function saveEnv() {
  savedEnv = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]))
}
function restoreEnv() {
  for (const k of TOUCHED) {
    if (savedEnv?.[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
}
function resetResilience() {
  const shared = globalThis.__magpieRaccoonResilience
  if (shared) {
    shared.paceTails?.clear()
    shared.paceLastOut?.clear()
    shared.riskBuckets?.clear()
  }
}

beforeEach(() => {
  saveEnv()
  resetResilience()
  // These integration cases opt back into the local throttle explicitly.
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "0"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  process.env.RACCOON_RISK_THRESHOLD = "0"
  process.env.RACCOON_RETRY_MAX = "0"
  process.env.RACCOON_NET_RETRY_MAX = "0"
  process.env.RACCOON_NONSTREAM_TIMEOUT_MS = "0"
  process.env.RACCOON_STREAM_IDLE_MS = "0"
  process.env.RACCOON_STREAM_TOTAL_MS = "0"
  // The integration cases only test the gateway path; the real
  // bill-credit lookup has its own suite and would wait up to 8s per response.
  process.env.RACCOON_BILL_CREDIT = "0"
})

afterEach(() => {
  server?.stop(true)
  server = null
  restoreEnv()
  resetResilience()
})

function fakeJwt() {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const p = Buffer.from(JSON.stringify({ iss: "74350b", name: "Mason", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")
  return `${h}.${p}.sig`
}
function authFor(uid) {
  return { type: "oauth", access: fakeJwt(), expires: Date.now() + 3600_000, uid }
}
function startServer(chatHandler) {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname.endsWith("/chat/completions")) return chatHandler(req, u)
      return Response.json({ code: 0, data: {} })
    },
  })
  process.env.RACCOON_MAIN_SITE_URL = `http://127.0.0.1:${server.port}`
}
async function sendChat(uid, body = { model: "sn-kimi-k3-1-pro", messages: [{ role: "user", content: "hi" }], stream: false }) {
  const hooks = await RaccoonAuthPlugin({ client: {} })
  const loaded = await hooks.auth.loader(async () => authFor(uid))
  return loaded.fetch(`${loaded.baseURL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

test("loader: 502 ×2 then 200 recovers through the local retry chain", async () => {
  let calls = 0
  startServer(async () => {
    calls++
    if (calls < 3) return new Response("", { status: 502 })
    return Response.json({ id: "ok", model: "sn-kimi-k3-1-pro", choices: [{ message: { content: "好" } }] })
  })
  process.env.RACCOON_RETRY_MAX = "3"
  process.env.RACCOON_RETRY_BASE_MS = "5"
  process.env.RACCOON_RETRY_CAP_MS = "10"
  process.env.RACCOON_RISK_THRESHOLD = "0"
  const res = await sendChat("merge-retry-1")
  expect(res.status).toBe(200)
  expect(calls).toBe(3)
  expect(await res.text()).toContain("好")
})

test("loader: stream 502 is never retried and gets a readable error", async () => {
  let calls = 0
  startServer(() => {
    calls++
    return new Response("", { status: 502 })
  })
  process.env.RACCOON_RETRY_MAX = "3"
  process.env.RACCOON_RETRY_BASE_MS = "5"
  process.env.RACCOON_RETRY_CAP_MS = "10"
  const res = await sendChat("merge-stream-no-retry", { model: "sn-kimi-k3-1-pro", stream: true, messages: [{ role: "user", content: "hi" }] })
  expect(res.status).toBe(502)
  expect(calls).toBe(1)
  expect((await res.text())).toContain("HTTP 502")
})

test("loader: a non-stream timeout is a 504 and is never resent", async () => {
  let calls = 0
  startServer(async () => {
    calls++
    await Bun.sleep(200)
    return Response.json({ id: "late", choices: [] })
  })
  process.env.RACCOON_NONSTREAM_TIMEOUT_MS = "30"
  const res = await sendChat("merge-timeout")
  expect(res.status).toBe(504)
  expect(calls).toBe(1)
  expect(await res.text()).toContain("未在时限内返回")
})

test("loader: breaker opens after consecutive exhausted 502s and rejects locally", async () => {
  let calls = 0
  startServer(() => {
    calls++
    return new Response("", { status: 502 })
  })
  process.env.RACCOON_RETRY_MAX = "1"
  process.env.RACCOON_RETRY_BASE_MS = "5"
  process.env.RACCOON_RETRY_CAP_MS = "10"
  process.env.RACCOON_RISK_THRESHOLD = "2"
  process.env.RACCOON_RISK_COOLDOWN_MS = "60000"
  const uid = "merge-breaker"
  const r1 = await sendChat(uid)
  expect(r1.status).toBe(502)
  const r2 = await sendChat(uid)
  expect(r2.status).toBe(502)
  const r3 = await sendChat(uid)
  expect(r3.status).toBe(429)
  expect(r3.headers.get("X-Magpie-Rate-Limit-Local")).toBe("breaker")
  expect(await r3.text()).toContain("熔断")
  expect(calls).toBe(4)
})

test("loader: pacing serializes sequential requests for one account", async () => {
  let starts = []
  startServer(() => {
    starts.push(Date.now())
    return Response.json({ choices: [] })
  })
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "40"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  await sendChat("merge-pace")
  await sendChat("merge-pace")
  expect(starts.length).toBe(2)
  expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(35)
})

test("loader: empty-body 429 gets Retry-After but a vendor 429 body stays verbatim", async () => {
  startServer(() => new Response("", { status: 429 }))
  process.env.RACCOON_RETRY_MAX = "0"
  process.env.RACCOON_RETRY_BASE_MS = "1000"
  const r = await sendChat("merge-429-empty")
  expect(r.status).toBe(429)
  expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)

  server.stop(true)
  server = null
  const vendor = JSON.stringify({ code: 200108, message: "请求过于频繁，请稍后再试" })
  startServer(() => new Response(vendor, { status: 429, headers: { "content-type": "application/json" } }))
  const r2 = await sendChat("merge-429-vendor")
  expect(r2.status).toBe(429)
  expect(r2.headers.get("retry-after")).toBeNull()
  expect(await r2.text()).toBe(vendor)
})

test("normalizeEnvelope turns HTTP-200 business codes into real errors", async () => {
  const expired = await _internal.normalizeEnvelope(Response.json({ code: 200001, message: "expired" }))
  expect(expired.status).toBe(401)
  expect(expired.headers.get("x-magpie-sign-in")).toBe("expired")
  const blocked = await _internal.normalizeEnvelope(Response.json({ code: "200109", message: "restricted" }))
  expect(blocked.status).toBe(429)
  const ok = await _internal.normalizeEnvelope(Response.json({ code: "0", data: { ok: 1 } }))
  expect(ok.status).toBe(200)
})

test("stream watchdog recognizes only real data frames and idle timeout errors the body", async () => {
  expect(_internal.sseFrameAlive("data: {\"choices\":[]}")).toBe(true)
  expect(_internal.sseFrameAlive(": keepalive")).toBe(false)
  expect(_internal.sseFrameAlive("data: [DONE]")).toBe(false)
  const enc = new TextEncoder()
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
      // never close — the watchdog must terminate the reader
    },
  })
  const res = new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = _internal.rewriteSseModel(res, "sn-kimi-k3-1-pro", "kept", undefined, false, 30)
  const reader = out.body.getReader()
  await reader.read() // first data frame is delivered
  let failed = false
  try {
    await reader.read()
  } catch (e) {
    failed = true
    expect(String(e)).toContain("没有输出")
  }
  expect(failed).toBe(true)
})

test("loader: stream:true receiving 200 JSON is folded into SSE for the client", async () => {
  startServer(() => Response.json({
    id: "ok",
    object: "chat.completion",
    model: "sn-kimi-k3-1-pro",
    choices: [{ message: { role: "assistant", content: "好" }, finish_reason: "stop" }],
  }))
  const res = await sendChat("merge-stream-json", { model: "sn-kimi-k3-1-pro", stream: true, messages: [{ role: "user", content: "hi" }] })
  expect(res.status).toBe(200)
  expect(res.headers.get("content-type")).toContain("text/event-stream")
  const text = await res.text()
  expect(text).toContain('"delta"')
  expect(text).toContain('"chat.completion.chunk"')
  expect(text).toContain("data: [DONE]")
  expect(text).toContain("好")
})

test("loader: SSE idle watchdog still terminates through the bill-credit wrapper", async () => {
  process.env.RACCOON_BILL_CREDIT = "1"
  process.env.RACCOON_BILL_CREDIT_TIMEOUT_MS = "100"
  process.env.RACCOON_STREAM_IDLE_MS = "60"
  process.env.RACCOON_STREAM_TOTAL_MS = "0"
  const enc = new TextEncoder()
  startServer(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
      // never close
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } }))
  const res = await sendChat("merge-stream-idle", { model: "sn-kimi-k3-1-pro", stream: true, messages: [{ role: "user", content: "hi" }] })
  expect(res.status).toBe(200)
  let error = null
  try {
    await res.text()
  } catch (e) {
    error = e
  }
  expect(String(error)).toContain("没有输出")
})

test("loader: body dedupe is on by default and can be disabled with body_dedupe=false", async () => {
  const seen = []
  startServer(async (req) => {
    seen.push(await req.json())
    return Response.json({ choices: [] })
  })
  const big = "x".repeat(600)
  let messages = []
  for (let i = 0; i < 3; i++) messages.push({ role: "user", content: big })
  const body = { model: "sn-kimi-k3-1-pro", stream: false, messages }
  await sendChat("merge-dedupe", body)
  expect(seen[0].messages.length).toBe(1)
  const hooks = await RaccoonAuthPlugin({ client: {}, magpie: { option: () => false } })
  const loaded = await hooks.auth.loader(async () => authFor("merge-dedupe-off"))
  await loaded.fetch(`${loaded.baseURL}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  expect(seen[1].messages.length).toBe(3)
})
