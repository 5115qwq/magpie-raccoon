// resilience.mjs 的离线测试：不依赖真机 / 网络（node --test）。
import { test } from "node:test"
import assert from "node:assert/strict"

const env = {}
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("RACCOON_")) env[k] = v

function cleanEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
}

function restoreEnv() {
  for (const k of Object.keys(process.env)) if (k.startsWith("RACCOON_")) delete process.env[k]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
}

test("classifyTransient：429 与 5xx busy 瞬态、524 与其他不重试", async () => {
  const { classifyTransient } = await import("./resilience.mjs")
  assert.deepEqual(classifyTransient(429), { transient: true, reason: "rate_limited" })
  assert.equal(classifyTransient(500).transient, true)
  assert.equal(classifyTransient(502).transient, true)
  assert.equal(classifyTransient(503).transient, true)
  assert.equal(classifyTransient(504).transient, true)
  assert.equal(classifyTransient(524).transient, false, "524 防双倍计费不重试")
  assert.equal(classifyTransient(400).transient, false)
  assert.equal(classifyTransient(401).transient, false)
  assert.equal(classifyTransient(200).transient, false)
})

test("retryAfterMsOf：秒数 / HTTP-date / 缺省 / 封顶", async () => {
  cleanEnv()
  const { retryAfterMsOf } = await import("./resilience.mjs")
  const mk = (ra) => new Response("", { status: 429, headers: ra ? { "Retry-After": ra } : {} })
  assert.equal(retryAfterMsOf(mk("5")), 5000)
  assert.equal(retryAfterMsOf(mk("0")), 0)
  assert.equal(retryAfterMsOf(mk("")), 0)
  assert.equal(retryAfterMsOf(new Response("", { status: 429 })), 0)
  const future = new Date(Date.now() + 8000).toUTCString()
  const ms = retryAfterMsOf(mk(future))
  assert.ok(ms >= 5000 && ms <= 8000, `HTTP-date → ~8s，得到 ${ms}`)
  // 封顶：默认 60s
  assert.equal(retryAfterMsOf(mk("9999")), 60000)
})

test("backoffMs：指数退避且封顶", async () => {
  cleanEnv()
  const { backoffMs } = await import("./resilience.mjs")
  const b1 = backoffMs(1)
  assert.ok(b1 >= 1800 && b1 <= 2200, `attempt1 ≈2s（±10%），得到 ${b1}`)
  const b4 = backoffMs(4)
  assert.ok(b4 >= 13500 && b4 <= 15000, `attempt4 封顶 15s，得到 ${b4}`)
})

test("retryMax / chatTimeoutMs 读环境变量", async () => {
  cleanEnv()
  const { retryMax, chatTimeoutMs } = await import("./resilience.mjs")
  assert.equal(retryMax(), 3)
  assert.equal(chatTimeoutMs(), 0)
  process.env.RACCOON_RETRY_MAX = "5"
  process.env.RACCOON_CHAT_TIMEOUT_MS = "120000"
  assert.equal(retryMax(), 5)
  assert.equal(chatTimeoutMs(), 120000)
  restoreEnv()
})

test("breaker：连续失败熔断 → 指数退避 → 成功清零", async () => {
  cleanEnv()
  process.env.RACCOON_RISK_THRESHOLD = "3"
  process.env.RACCOON_RISK_COOLDOWN_MS = "1000"
  const { breakerCheck, breakerRecord, breakerReset } = await import("./resilience.mjs")
  const acct = "test-breaker"
  assert.equal(breakerCheck(acct).allowed, true)
  breakerRecord(acct)
  breakerRecord(acct)
  assert.equal(breakerCheck(acct).allowed, true, "未达阈值不熔断")
  breakerRecord(acct)
  const blocked = breakerCheck(acct)
  assert.equal(blocked.allowed, false, "达阈值熔断")
  assert.ok(blocked.retryAfterMs > 0)
  breakerReset(acct)
  assert.equal(breakerCheck(acct).allowed, true, "reset 后放行")
  // 阈值 0 = 关闭熔断
  process.env.RACCOON_RISK_THRESHOLD = "0"
  for (let i = 0; i < 10; i++) breakerRecord("x")
  assert.equal(breakerCheck("x").allowed, true, "threshold 0 关闭熔断")
  restoreEnv()
})

test("breaker：半开探测失败立即重开", async () => {
  cleanEnv()
  process.env.RACCOON_RISK_THRESHOLD = "2"
  process.env.RACCOON_RISK_COOLDOWN_MS = "50"
  const { breakerCheck, breakerRecord } = await import("./resilience.mjs")
  const acct = "half-open"
  breakerRecord(acct)
  breakerRecord(acct)
  assert.equal(breakerCheck(acct).allowed, false)
  await new Promise((r) => setTimeout(r, 80)) // 冷却结束（半开）
  assert.equal(breakerCheck(acct).allowed, true)
  breakerRecord(acct) // 探测失败：fails 不清零，仍 ≥ 阈值 → 立即重开且退避翻倍
  const again = breakerCheck(acct)
  assert.equal(again.allowed, false, "半开失败立即重开")
  assert.ok(again.retryAfterMs > 0)
  restoreEnv()
})

test("pacingGate：同账号并发被串行化并保持最小间隔", async () => {
  cleanEnv()
  process.env.RACCOON_MIN_REQUEST_INTERVAL_MS = "120"
  process.env.RACCOON_REQUEST_JITTER_MS = "0"
  const { pacingGate } = await import("./resilience.mjs")
  const t0 = Date.now()
  await Promise.all([pacingGate("p"), pacingGate("p"), pacingGate("p")])
  const dt = Date.now() - t0
  assert.ok(dt >= 240, `3 个并发至少间隔 2×120ms，实际 ${dt}ms`)
  // 不同账号互不等待
  const t1 = Date.now()
  await Promise.all([pacingGate("a"), pacingGate("b")])
  const dt2 = Date.now() - t1
  assert.ok(dt2 < 120, `不同账号不等：${dt2}ms`)
  restoreEnv()
})

test("busyResponse / withHeader / clarifyError", async () => {
  cleanEnv()
  const { busyResponse, withHeader, clarifyError } = await import("./resilience.mjs")
  const busy = busyResponse(429, "本地熔断", { "Retry-After": "5" })
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get("Retry-After"), "5")
  const j = await busy.json()
  assert.equal(j.error.message, "本地熔断")
  const r2 = withHeader(new Response("x", { status: 429 }), "Retry-After", "7")
  assert.equal(r2.headers.get("Retry-After"), "7")
  assert.equal(await r2.text(), "x")
  // 空 body 的 502 被补上说明文案
  const c1 = await clarifyError(new Response("", { status: 502 }), 2)
  const b1 = await c1.json()
  assert.match(b1.error.message, /HTTP 502/)
  assert.match(b1.error.message, /已重试 2 次/)
  // 有错误文案的保持原样
  const orig = JSON.stringify({ error: { message: "上游真话" } })
  const c2 = await clarifyError(new Response(orig, { status: 502, headers: { "Content-Type": "application/json" } }), 0)
  assert.equal(await c2.text(), orig)
  // "{}" 视为空
  const c3 = await clarifyError(new Response("{}", { status: 503 }), 0)
  const b3 = await c3.json()
  assert.match(b3.error.message, /HTTP 503/)
})
