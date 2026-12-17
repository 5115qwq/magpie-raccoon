import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  claimOnboarding,
  mobileHeaders,
  normalizeOnboardingGrants,
  OnboardingLedger,
  ONBOARDING_TASKS,
  reconcileOnboardingRewards,
} from "./onboarding.mjs"

let directory
let file

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "raccoon-onboarding-"))
  file = join(directory, "nested", "raccoon-onboarding.json")
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

function account(id, extra = {}) {
  return { accountId: id, uid: `uid-${id}`, access: `access-${id}`, ...extra }
}

test("defines independent desktop and mobile grant tasks and protocol headers", () => {
  expect(ONBOARDING_TASKS.map((task) => task.path)).toEqual([
    "/api/web/desktop/v1/login/points/grant",
    "/api/web/mobile/v1/login/points/grant",
  ])
  expect(mobileHeaders()).toEqual({
    "X-Client-Platform": "app-android",
    "X-Client-Version": "v1.0.3",
  })
})

test("reconciles two same-valued reward bills independently instead of suppressing one grant", () => {
  const results = [
    { key: "desktop_login_grant", granted: true, points: 3000 },
    { key: "mobile_login_grant", granted: true, points: 3000 },
  ]
  const bothBilled = reconcileOnboardingRewards(results, [{ points: 3000 }, { points: 3000 }])
  expect(bothBilled).toEqual({
    pointsInBills: 6000,
    directPoints: 0,
    totalPoints: 6000,
    billedTasks: [],
    estimatedDirectPoints: 6000,
    ambiguous: true,
    maximumPoints: 12000,
  })
  const oneBilled = reconcileOnboardingRewards(results, [{ points: 3000 }])
  expect(oneBilled).toMatchObject({ pointsInBills: 3000, directPoints: 0, totalPoints: 3000, ambiguous: true })
  expect(oneBilled.billedTasks).toEqual([])
  expect(reconcileOnboardingRewards(results, [])).toMatchObject({
    pointsInBills: 0,
    directPoints: 6000,
    totalPoints: 6000,
  })
})

test("keeps distinct response amounts and actual bill decimals without double-counting", () => {
  const results = [
    { key: "desktop_login_grant", granted: true, points: 1234.5 },
    { key: "mobile_login_grant", granted: true, points: 2000.25 },
  ]
  expect(reconcileOnboardingRewards(results, [
    { bill_id: "desktop", points: 1234.5 },
    { bill_id: "mobile", points: "2000.25" },
  ])).toMatchObject({ pointsInBills: 3234.75, directPoints: 0, totalPoints: 3234.75 })
  expect(reconcileOnboardingRewards(results, [{ event_name: "mobile login", points: 2000.25 }])).toMatchObject({
    pointsInBills: 2000.25,
    directPoints: 0,
    totalPoints: 2000.25,
    billedTasks: ["mobile_login_grant"],
    ambiguous: true,
  })
})

test("does not consume an unrelated equal-valued activity bill as onboarding", () => {
  const result = reconcileOnboardingRewards([
    { key: "desktop_login_grant", granted: true, points: 3000 },
  ], [
    { event_name: "其他活动", points: 3000 },
    { event_name: "desktop login", points: 3000 },
  ])
  expect(result).toMatchObject({ totalPoints: 6000, billedTasks: ["desktop_login_grant"], ambiguous: false })
})

test("uses an actual new bill when the granted response omitted its amount", () => {
  const results = [
    { key: "desktop_login_grant", granted: true, points: 0, amountUnknown: true },
    { key: "mobile_login_grant", granted: false, points: 0 },
  ]
  expect(reconcileOnboardingRewards(results, [{ bill_id: "actual", points: 4321.5 }])).toEqual({
    pointsInBills: 4321.5,
    directPoints: 0,
    totalPoints: 4321.5,
    billedTasks: [],
    estimatedDirectPoints: 0,
    ambiguous: true,
    maximumPoints: 4321.5,
  })
  expect(reconcileOnboardingRewards(results, [])).toMatchObject({ directPoints: 0, totalPoints: 0 })
  expect(reconcileOnboardingRewards(results, [{ points: 0 }, { points: -2 }])).toMatchObject({ totalPoints: 0 })
})

test("normalizes persisted timestamps and migrates only the legacy desktop flag", () => {
  expect(normalizeOnboardingGrants({
    desktop_login_grant: 1234.9,
    mobile_login_grant: "5678",
  })).toEqual({ desktop_login_grant: 1234, mobile_login_grant: 5678 })
  expect(normalizeOnboardingGrants({
    desktop_login_grant: 0,
    mobile_login_grant: -1,
    unknown_task: 99,
  })).toEqual({})
  expect(normalizeOnboardingGrants(null, true)).toEqual({ desktop_login_grant: 1 })
  expect(normalizeOnboardingGrants({ mobile_login_grant: 42 }, true)).toEqual({
    desktop_login_grant: 1,
    mobile_login_grant: 42,
  })
})

test("binds ledgers to the strongest stable identity without sharing account state", () => {
  const ledger = new OnboardingLedger(file)
  expect(ledger.accountKey(account("one"))).toBe("uid:uid-one")
  expect(ledger.accountKey({ uid: "uid-one", name: "same-name" })).toBe("uid:uid-one")
  expect(ledger.accountKey({ accountId: "same-name", uid: "uid-two" })).toBe("uid:uid-two")
  expect(ledger.accountKey({ phone: " phone ", name: "other-name" })).toBe("")
  expect(ledger.accountKey({ name: " display-name " })).toBe("")
  expect(ledger.accountKey({ access: "local-access" })).toMatch(/^token-sha256:[0-9a-f]{64}$/)
  expect(ledger.accountKey({ access: "local-access" })).not.toContain("local-access")
  expect(ledger.accountKey({})).toBe("")
  expect(ledger.accountKey(account("one", { access: "renewed-access" }))).toBe("uid:uid-one")
  const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`
  expect(ledger.accountKey({ accountId: "same", access: jwt({ iss: "74350b" }) })).toBe("uid:7615755")
  expect(ledger.accountKey({ accountId: "same", access: jwt({ iss: "74350c" }) })).toBe("uid:7615756")
  expect(ledger.accountKey({ access: jwt({ sub: "stable-user" }) })).toBe(ledger.accountKey({ access: jwt({ sub: "stable-user", exp: 99 }) }))
})

test("claims both grants in order, keeps decimal points, and records granted false as settled", async () => {
  const ledger = new OnboardingLedger(file)
  const calls = []
  const desktop = { "X-Client-Platform": "desktop-windows" }
  const result = await claimOnboarding(account("one"), {
    ledger,
    desktopHeaders: () => desktop,
    request: async (path, headers) => {
      calls.push({ path, headers })
      if (path.includes("desktop")) return { granted: true, popup: { points: 1234.5 } }
      return { granted: false, popup: { points: 9999 } }
    },
  })
  expect(calls).toEqual([
    { path: ONBOARDING_TASKS[0].path, headers: desktop },
    { path: ONBOARDING_TASKS[1].path, headers: mobileHeaders() },
  ])
  expect(result).toMatchObject({ points: 1234.5, amountUnknown: false, failures: 0, settled: true })
  expect(result.results).toEqual([
    expect.objectContaining({ key: "desktop_login_grant", settled: true, granted: true, points: 1234.5 }),
    expect.objectContaining({ key: "mobile_login_grant", settled: true, granted: false, points: 0 }),
  ])
  const persisted = JSON.parse(readFileSync(file, "utf8"))["uid:uid-one"]
  expect(persisted.desktop_login_grant).toBeGreaterThan(0)
  expect(persisted.mobile_login_grant).toBeGreaterThan(0)
  expect(ledger.read(account("one"))).toEqual(normalizeOnboardingGrants(persisted))
  expect(ledger.read(account("one")).uid).toBeUndefined()
  let requests = 0
  const repeated = await claimOnboarding(account("one", { access: "rotated-access" }), {
    ledger,
    desktopHeaders: () => desktop,
    request: async () => { requests++ },
  })
  expect(repeated).toMatchObject({ points: 0, failures: 0, settled: true, results: [] })
  expect(requests).toBe(0)
})

test("does not invent points when a granted response has no usable amount", async () => {
  const replies = [undefined, {}, { points: 0 }, { points: "not-a-number" }]
  for (const [index, popup] of replies.entries()) {
    const ledger = new OnboardingLedger(join(directory, `unknown-${index}.json`))
    const result = await claimOnboarding(account("one"), {
      ledger,
      desktopHeaders: () => ({}),
      request: async (path) => path.includes("desktop")
        ? { granted: true, popup }
        : { granted: false },
    })
    expect(result).toMatchObject({ points: 0, amountUnknown: true, failures: 0, settled: true })
    expect(result.results[0]).toMatchObject({ granted: true, settled: true, points: 0, amountUnknown: true })
  }
})

test("keeps a failed task retryable without blocking the other grant or daily check-in", async () => {
  const ledger = new OnboardingLedger(file)
  let desktopCalls = 0
  let mobileCalls = 0
  const options = {
    ledger,
    desktopHeaders: () => ({}),
    request: async (path) => {
      if (path.includes("desktop")) {
        desktopCalls++
        if (desktopCalls === 1) throw Object.assign(new Error("upstream timeout"), { status: 503 })
        return { granted: true, popup: { points: 3000 } }
      }
      mobileCalls++
      return { granted: false }
    },
  }
  const first = await claimOnboarding(account("one"), options)
  expect(first).toMatchObject({ points: 0, failures: 1, settled: false })
  expect(first.results[0]).toMatchObject({ settled: false, granted: false, error: "upstream timeout" })
  expect(first.results[1]).toMatchObject({ settled: true, granted: false })
  const second = await claimOnboarding(account("one"), options)
  expect(second).toMatchObject({ points: 3000, failures: 0, settled: true })
  expect(second.results.map((result) => result.key)).toEqual(["desktop_login_grant"])
  expect(desktopCalls).toBe(2)
  expect(mobileCalls).toBe(1)
})

test("does not persist malformed or unconfirmed replies as settled", async () => {
  const ledger = new OnboardingLedger(file)
  const result = await claimOnboarding(account("one"), {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => ({ granted: "true" }),
  })
  expect(result).toMatchObject({ failures: 2, settled: false })
  expect(result.results.every((entry) => !entry.settled)).toBe(true)
  expect(existsSync(file)).toBe(false)
})

test("propagates expired sign-in immediately without settling either task", async () => {
  const ledger = new OnboardingLedger(file)
  let calls = 0
  await expect(claimOnboarding(account("one"), {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => {
      calls++
      throw Object.assign(new Error("expired"), { status: 401, signIn: "expired" })
    },
  })).rejects.toMatchObject({ status: 401, signIn: "expired" })
  expect(calls).toBe(1)
  expect(ledger.read(account("one"))).toEqual({})
})

test("recovers the legacy desktop settlement and still attempts the mobile grant", async () => {
  const ledger = new OnboardingLedger(file)
  const paths = []
  const result = await claimOnboarding(account("one", { onboardingSettled: true }), {
    ledger,
    desktopHeaders: () => ({}),
    request: async (path) => {
      paths.push(path)
      return { granted: true, popup: { points: 2000.25 } }
    },
  })
  expect(paths).toEqual([ONBOARDING_TASKS[1].path])
  expect(result).toMatchObject({ points: 2000.25, settled: true })
  const persisted = JSON.parse(readFileSync(file, "utf8"))["uid:uid-one"]
  expect(persisted.desktop_login_grant).toBe(1)
  expect(persisted.mobile_login_grant).toBeGreaterThan(0)
  expect(ledger.read(account("one")).desktop_login_grant).toBe(1)
})

test("persists one account without erasing another and reloads after a restart", async () => {
  const ledger = new OnboardingLedger(file)
  const calls = []
  await Promise.all(["one", "two"].map((id) => claimOnboarding(account(id), {
    ledger,
    desktopHeaders: () => ({}),
    request: async (path) => {
      calls.push(`${id}:${path}`)
      await new Promise((resolve) => setTimeout(resolve, id === "one" ? 15 : 0))
      return { granted: false }
    },
  })))
  expect(calls.length).toBe(4)
  const persisted = JSON.parse(readFileSync(file, "utf8"))
  for (const id of ["one", "two"]) {
    expect(persisted[`uid:uid-${id}`].desktop_login_grant).toBeGreaterThan(0)
    expect(persisted[`uid:uid-${id}`].mobile_login_grant).toBeGreaterThan(0)
  }
  const restarted = new OnboardingLedger(file)
  expect(restarted.read(account("one", { access: "new-access" }))).toEqual(normalizeOnboardingGrants(persisted["uid:uid-one"]))
  expect(restarted.read(account("two", { access: "new-access" }))).toEqual(normalizeOnboardingGrants(persisted["uid:uid-two"]))
})

test("merges each task with records written by another ledger", async () => {
  const first = new OnboardingLedger(file)
  const second = new OnboardingLedger(file)
  await first.mark(account("one"), "desktop_login_grant")
  await second.mark(account("one"), "mobile_login_grant")
  await second.mark(account("two"), "desktop_login_grant")
  const all = JSON.parse(readFileSync(file, "utf8"))
  expect(Object.keys(normalizeOnboardingGrants(all["uid:uid-one"])).sort()).toEqual(["desktop_login_grant", "mobile_login_grant"])
  expect(Object.keys(normalizeOnboardingGrants(all["uid:uid-two"]))).toEqual(["desktop_login_grant"])
  await expect(first.mark(account("one"), "not-a-task")).rejects.toThrow("未知小浣熊首登任务")
})

test("does not restore stale memory over a task written by another ledger", async () => {
  const first = new OnboardingLedger(file)
  const second = new OnboardingLedger(file)
  const seat = account("one")
  expect(second.read(seat)).toEqual({})
  await first.mark(seat, "desktop_login_grant")
  await second.mark(seat, "mobile_login_grant")
  await first.mark(seat, "desktop_login_grant")
  const restarted = new OnboardingLedger(file)
  expect(Object.keys(restarted.read(seat)).sort()).toEqual(["desktop_login_grant", "mobile_login_grant"])
})

test("retains other accounts if a concurrent memory snapshot already has local state", async () => {
  const ledger = new OnboardingLedger(file)
  mkdirSync(join(directory, "nested"), { recursive: true })
  writeFileSync(file, JSON.stringify({ "id:other": { mobile_login_grant: 123 } }))
  await ledger.mark(account("one"), "desktop_login_grant")
  const all = JSON.parse(readFileSync(file, "utf8"))
  expect(all["id:other"]).toEqual({ mobile_login_grant: 123 })
  expect(all["uid:uid-one"].desktop_login_grant).toBeGreaterThan(0)
})

test("migrates legacy account and token aliases only to a proven UID", async () => {
  const legacyKey = ledgerKey => ledgerKey
  const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`
  const access = jwt({ iss: "74350b" })
  mkdirSync(join(directory, "nested"), { recursive: true })
  writeFileSync(file, JSON.stringify({
    "id:same-name": { desktop_login_grant: 100 },
    "jwt-sha256:unrelated": { mobile_login_grant: 200 },
  }))
  const ledger = new OnboardingLedger(file)
  const first = account("one", { accountId: "same-name", uid: "", access })
  expect(first.uid).toBe("")
  const result = await claimOnboarding(first, {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => ({ granted: false }),
  })
  expect(result.results.map(entry => entry.key)).toEqual(["mobile_login_grant"])
  const beforeRestart = new OnboardingLedger(file)
  expect(beforeRestart.read({ accountId: "same-name", access: jwt({ iss: "74350c" }) })).toEqual({})
  const persisted = JSON.parse(readFileSync(file, "utf8"))
  expect(persisted["uid:7615755"]).toMatchObject({ desktop_login_grant: 100, uid: "7615755" })
  expect(persisted["id:same-name"]).toEqual({ desktop_login_grant: 100, uid: "7615755" })
  expect(legacyKey(persisted["jwt-sha256:unrelated"])).toEqual({ mobile_login_grant: 200 })
  const other = new OnboardingLedger(file)
  expect(other.read({ accountId: "same-name", access: jwt({ iss: "74350c" }) })).toEqual({})
})

test("surfaces a write failure, skips repeat claims, and retries persistence next run", async () => {
  let fail = true
  const ledger = new OnboardingLedger(file)
  const original = ledger.persist.bind(ledger)
  ledger.persist = async (...args) => {
    if (fail) throw new Error("simulated ledger failure")
    return original(...args)
  }
  let calls = 0
  const options = {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => { calls++; return { granted: true, popup: { points: 1234.5 } } },
  }
  const first = await claimOnboarding(account("one"), options)
  expect(first).toMatchObject({ persistenceError: true, durableSettled: false, settled: true, points: 2469 })
  expect(first.results.every(result => result.settled && !result.persisted)).toBe(true)
  const second = await claimOnboarding(account("one"), options)
  expect(second).toMatchObject({ persistenceError: true, durableSettled: false, results: [], points: 0 })
  expect(calls).toBe(2)
  fail = false
  const third = await claimOnboarding(account("one"), options)
  expect(third).toMatchObject({ persistenceError: false, durableSettled: true, results: [] })
  expect(calls).toBe(2)
  const restarted = new OnboardingLedger(file)
  expect(Object.keys(restarted.read(account("one"))).sort()).toEqual(["desktop_login_grant", "mobile_login_grant"])
})

test("an account without identity or token never shares anonymous ledger state", async () => {
  const ledger = new OnboardingLedger(file)
  const result = await claimOnboarding({ accountId: "unknown" }, {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => ({ granted: false }),
  })
  expect(result).toMatchObject({ persistenceError: true, durableSettled: false, settled: true })
  expect(existsSync(file)).toBe(false)
  expect(ledger.read({ accountId: "other" })).toEqual({})
})

test("migrates a same-token legacy hash into the stable UID ledger", async () => {
  const access = "opaque-token"
  const { createHash } = await import("node:crypto")
  const oldKey = `jwt-sha256:${createHash("sha256").update(access).digest("hex")}`
  mkdirSync(join(directory, "nested"), { recursive: true })
  writeFileSync(file, JSON.stringify({ [oldKey]: { desktop_login_grant: 123 } }))
  const ledger = new OnboardingLedger(file)
  const migrated = await claimOnboarding({ access }, {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => ({ granted: false }),
  })
  expect(migrated.results.map(result => result.key)).toEqual(["mobile_login_grant"])
  const withUid = { uid: "stable", access }
  expect(ledger.read(withUid)).toMatchObject({ desktop_login_grant: 123 })
  await ledger.flush(withUid)
  const persisted = JSON.parse(readFileSync(file, "utf8"))
  expect(persisted["uid:stable"]).toMatchObject({ desktop_login_grant: 123, mobile_login_grant: expect.any(Number) })
  expect(persisted[oldKey]).toBeUndefined()
})

test("retains an in-memory same-token settlement when a stable UID arrives", async () => {
  const ledger = new OnboardingLedger(file)
  ledger.persist = async () => { throw new Error("disk unavailable") }
  const access = "opaque-before-uid"
  await ledger.mark({ access }, "desktop_login_grant")
  let calls = 0
  const result = await claimOnboarding({ access, uid: "recovered" }, {
    ledger,
    desktopHeaders: () => ({}),
    request: async () => { calls++; return { granted: false } },
  })
  expect(calls).toBe(1)
  expect(result.results.map(result => result.key)).toEqual(["mobile_login_grant"])
})

test("does not inherit another UID's name-bound ledger", () => {
  mkdirSync(join(directory, "nested"), { recursive: true })
  writeFileSync(file, JSON.stringify({
    "id:shared": { uid: "first", desktop_login_grant: 123 },
  }))
  const ledger = new OnboardingLedger(file)
  expect(ledger.read({ accountId: "shared", uid: "second" })).toEqual({})
  expect(ledger.read({ accountId: "shared", uid: "first" })).toEqual({ desktop_login_grant: 123 })
})
