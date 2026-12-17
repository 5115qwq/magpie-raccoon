import { expect, test } from "bun:test"
import { BillCreditMatcher, billTurnKey, reconcileBillCredits } from "./points-credit.mjs"

const debit = (bill_id, key, points, extra = {}) => ({ bill_id, biz_id: key, points, client_type: "desktop", ...extra })

test("only a desktop debit with a complete session and turn can settle a request", () => {
  expect(billTurnKey(debit("b1", " session : turn ", -1.25))).toBe("session:turn")
  expect(billTurnKey(debit("b2", "session", -1))).toBe("")
  expect(billTurnKey(debit("b3", ":turn", -1))).toBe("")
  expect(billTurnKey(debit("b4", "session:turn", 1))).toBe("")
  expect(billTurnKey(debit("b5", "session:turn", -1, { client_type: "web" }))).toBe("")
})

test("partial debits sum by stable bill id; missing ids never guess duplicates", () => {
  const pending = [{ id: 1, key: "s:t", at: 100 }]
  expect(reconcileBillCredits(pending, [debit("a", "s:t", -0.25), debit("a", "s:t", -0.25), debit("b", "s:t", "-0.5")], { now: 100 }).credits.get(1)).toBe(0.75)
  const ambiguous = reconcileBillCredits(pending, [debit("a", "s:t", -1), debit("", "s:t", -2)], { now: 100 })
  expect(ambiguous.credits.size).toBe(0)
  expect(ambiguous.pending).toHaveLength(1)
})

test("matcher isolates accounts, shares a read, and returns decimals and zero", async () => {
  const reads = []
  const matcher = new BillCreditMatcher(async (credential) => {
    reads.push(credential.access)
    return { items: [debit(`${credential.access}-1`, "s:t", credential.access === "a" ? -0.125 : -2.5)] }
  }, { timeoutMs: 100, intervalMs: 0 })
  const a = { access: "a" }, b = { access: "b" }
  const keyA = matcher.track("s:t", a, "a")
  const keyB = matcher.track("s:t", b, "b")
  expect(await Promise.all([matcher.settle(keyA), matcher.settle(keyB)])).toEqual([0.125, 2.5])
  expect(reads.sort()).toEqual(["a", "b"])
  const free = new BillCreditMatcher(async () => ({ items: [] }), { timeoutMs: 0 })
  const key = free.track("s:t", a, "a")
  expect(key).toBeNull()
})

test("late bills are retried within the bound and WAF reads back off per account", async () => {
  let now = 0, calls = 0
  const matcher = new BillCreditMatcher(async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error("WAF"), { waf: true })
    return { items: [debit("b1", "s:t", -3.25)] }
  }, { timeoutMs: 20, intervalMs: 5, now: () => now, wait: async (ms) => { now += ms } })
  const credential = { access: "a" }
  const key = matcher.track("s:t", credential, "a")
  expect(await matcher.settle(key)).toBeNull()
  expect(calls).toBe(1)
  now += 60_000
  const retry = matcher.track("s:t", credential, "a")
  expect(await matcher.settle(retry)).toBe(3.25)
  expect(calls).toBe(2)
})

test("a timed-out request is settled and removed from future reads", async () => {
  let now = 0
  let reads = 0
  const matcher = new BillCreditMatcher(async () => {
    reads++
    return []
  }, { timeoutMs: 5, intervalMs: 0, now: () => now, wait: async (ms) => { now += ms } })
  const first = matcher.track("s:expired", { access: "fixture" }, "account")
  expect(await matcher.settle(first)).toBeNull()
  expect(first.state).toBe("done")
  expect(matcher.pending.size).toBe(0)
  expect(matcher.active.size).toBe(0)
  now += 60_001
  const second = matcher.track("s:next", { access: "fixture" }, "account")
  expect(second).not.toBe(first)
  expect(await matcher.settle(second)).toBeNull()
  expect(reads).toBe(2)
})

test("a slow bill read cannot hold a response past its timeout", async () => {
  let now = 0
  let release
  const matcher = new BillCreditMatcher(async () => {
    await new Promise((resolve) => { release = resolve })
    return { items: [debit("late", "s:slow", -1)] }
  }, { timeoutMs: 5, intervalMs: 0, now: () => now, wait: async (ms) => { now += ms } })
  const request = matcher.track("s:slow", { access: "fixture" }, "account")
  expect(await matcher.settle(request)).toBeNull()
  expect(now).toBe(5)
  expect(matcher.pending.size).toBe(0)
  release()
  await matcher.flight
})

test("two plugin calls in one vendor turn never book the turn twice", async () => {
  let reads = 0
  const matcher = new BillCreditMatcher(async () => {
    reads++
    return { items: [debit("b1", "s:t", -4)] }
  }, { timeoutMs: 10, intervalMs: 0 })
  const credential = { access: "a" }
  const first = matcher.track("s:t", credential, "a")
  const second = matcher.track("s:t", credential, "a")
  expect(second).toBeNull()
  expect(await matcher.settle(first)).toBe(4)
  expect(reads).toBe(1)
})

test("a request tracked during an in-flight read survives its reconciliation", async () => {
  let release
  let calls = 0
  const matcher = new BillCreditMatcher(async () => {
    calls++
    if (calls === 1) await new Promise((resolve) => { release = resolve })
    return { items: [debit("first", "s:one", -1.25), debit("second", "s:two", -2.5)] }
  }, { timeoutMs: 100, intervalMs: 0 })
  const credential = { access: "a" }
  const first = matcher.track("s:one", credential, "a")
  const settling = matcher.settle(first)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const second = matcher.track("s:two", credential, "a")
  release()
  expect(await settling).toBe(1.25)
  expect(await matcher.settle(second)).toBe(2.5)
})

test("cancelling one request never drops another or leaves a settled turn active", async () => {
  const matcher = new BillCreditMatcher(async () => ({ items: [debit("zero", "s:zero", "-0"), debit("next", "s:next", -0.75)] }), { timeoutMs: 100, intervalMs: 0 })
  const credential = { access: "a" }
  const cancelled = matcher.track("s:cancelled", credential, "a")
  const zero = matcher.track("s:zero", credential, "a")
  matcher.cancel(cancelled)
  expect(await matcher.settle(cancelled)).toBeNull()
  expect(await matcher.settle(zero)).toBe(0)
  const next = matcher.track("s:next", credential, "a")
  expect(next).not.toBeNull()
  expect(await matcher.settle(next)).toBe(0.75)
})
