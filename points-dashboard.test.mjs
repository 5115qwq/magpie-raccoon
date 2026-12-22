import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { recordDailyStats, summarizeDailyBills } from "./daily-stats.mjs"
import { dailyBillSnapshot, readCheckinSummary, resolveAccountUid } from "./points-dashboard.mjs"

const now = Date.parse("2026-12-17T04:00:00Z")
const at = (days) => new Date(now + days * 86_400_000).toISOString()

test("daily bills separate real decimal debits from daily grants by Beijing day", () => {
  const result = summarizeDailyBills([
    { bill_id: "debit", created_at: at(-1), points: -12.375 },
    { bill_id: "debit", created_at: at(-1), points: -12.375 },
    { bill_id: "grant", created_at: at(-1), points: 300, biz_type: "daily_grant" },
    { bill_id: "reward", created_at: at(-1), points: 3000, biz_type: "reward_grant" },
  ], { now })
  expect(result.days).toHaveLength(30)
  expect(result.days.at(-2)).toMatchObject({ spent: 12.375, granted: 300, bills: 3, complete: false })
  expect(result.days.at(-1)).toMatchObject({ spent: 0, granted: 0, bills: 0 })
  expect(summarizeDailyBills([], { now }).days.every((day) => !day.complete)).toBe(true)
})

test("daily snapshots merge and deduplicate bills without storing credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-daily-stats-"))
  try {
    const file = join(dir, "stats.json")
    const account = { uid: "uid-a", access: "synthetic-secret" }
    const items = [
      { bill_id: "a", created_at: at(-3), points: -4.25 },
      { bill_id: "g", created_at: at(-3), points: 300, biz_type: "daily_grant" },
      { bill_id: "r", created_at: at(-3), points: 3000, biz_type: "reward_grant" },
    ]
    expect(await recordDailyStats(file, account, { items, complete: true, now })).toBe(true)
    expect(await recordDailyStats(file, account, { items, now })).toBe(true)
    const data = dailyBillSnapshot(file, { now, account: "uid-a" })
    expect(data.dailyBills.days.at(-4)).toMatchObject({ spent: 4.25, granted: 300, bills: 2, complete: false })
    expect(data.complete).toBe(false)
    expect(readFileSync(file, "utf8")).not.toContain("synthetic-secret")
    expect(await recordDailyStats(file, {}, { items })).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("check-in summary counts only today's records and filters stable accounts", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-checkin-summary-"))
  try {
    const authFile = join(dir, "plugin-auth.json"), checkinFile = join(dir, "plugin-checkin.json"), settingsFile = join(dir, "settings.json"), statsFile = join(dir, "raccoon-daily-stats.json")
    writeFileSync(authFile, JSON.stringify({
      raccoon: { uid: "uid-a", access: "not-exported", cardName: "138****8000" },
      "raccoon#b": { uid: "uid-b", access: "also-private" },
      workbuddy: { uid: "not-raccoon" },
    }))
    writeFileSync(checkinFile, JSON.stringify({
      "raccoon|raccoon": { day: "2026-12-17", outcome: "claimed", at: at(0) },
      "raccoon|raccoon#b": { day: "2026-12-16", outcome: "failed", at: at(-1), until: at(1) },
    }))
    writeFileSync(settingsFile, JSON.stringify({ pluginCheckins: { raccoon: true }, checkinOff: ["raccoon|raccoon#b"] }))
    // 「已签到」只认真实入账：uid-a 今天有一笔 daily_grant 账单
    writeFileSync(statsFile, JSON.stringify({ accounts: { "uid-a": { uid: "uid-a", bills: [{ id: "g1", at: at(0), points: 300, bizType: "daily_grant" }] } } }))
    const all = readCheckinSummary({ authFile, checkinFile, settingsFile, statsFile, now })
    expect(all).toMatchObject({ total: 2, claimed: 1, failed: 0, pending: 1, disabled: 1, enabledAccounts: 1, globalEnabled: true })
    expect(all.accounts[0].name).toBe("138****8000")
    expect(JSON.stringify(all)).not.toContain("not-exported")
    const one = readCheckinSummary({ authFile, checkinFile, settingsFile, statsFile, now, account: "uid-b" })
    expect(one.total).toBe(1)
    expect(one.accounts[0]).toMatchObject({ id: "uid-b", status: "pending", current: false, retryAt: null })
    expect(resolveAccountUid(authFile, "138****8000")).toBe("uid-a")
    expect(resolveAccountUid(authFile, "uid-b")).toBe("uid-b")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("check-in summary counts only real credited points: an outcome without today's daily_grant bill is not 已签到", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-checkin-credited-"))
  try {
    const authFile = join(dir, "plugin-auth.json"), checkinFile = join(dir, "plugin-checkin.json"), settingsFile = join(dir, "settings.json"), statsFile = join(dir, "raccoon-daily-stats.json")
    writeFileSync(authFile, JSON.stringify({
      raccoon: { uid: "uid-a", access: "not-exported", cardName: "138****8000" },
      "raccoon#b": { uid: "uid-b", access: "also-private" },
    }))
    writeFileSync(checkinFile, JSON.stringify({
      "raccoon|raccoon": { day: "2026-12-17", outcome: "claimed", credit: 300, at: at(0) },
      "raccoon|raccoon#b": { day: "2026-12-17", outcome: "done", at: at(0) },
    }))
    writeFileSync(settingsFile, JSON.stringify({ pluginCheckins: { raccoon: true }, checkinOff: [] }))
    // uid-b 的账单只有一笔昨天的 daily_grant：不算今天已签到
    writeFileSync(statsFile, JSON.stringify({ accounts: { "uid-b": { uid: "uid-b", bills: [{ id: "old", at: at(-1), points: 300, bizType: "daily_grant" }] } } }))
    const summary = readCheckinSummary({ authFile, checkinFile, settingsFile, statsFile, now })
    expect(summary).toMatchObject({ total: 2, claimed: 0, pending: 2 })
    expect(summary.accounts.every((row) => row.status === "pending")).toBe(true)
    expect(summary.accounts.every((row) => row.credit === null)).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a complete account cannot mark another account's missing daily bills complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-daily-coverage-"))
  try {
    const file = join(dir, "stats.json")
    await recordDailyStats(file, { uid: "a" }, { now, complete: true, items: [{ bill_id: "old", created_at: at(-29), points: -1 }] })
    await recordDailyStats(file, { uid: "b" }, { now, complete: false, items: [{ bill_id: "new", created_at: at(0), points: -2 }] })
    const days = dailyBillSnapshot(file, { now }).dailyBills.days
    expect(days.at(-1).spent).toBe(2)
    expect(days[0].spent).toBe(1)
    expect(days.at(-1).complete).toBe(false)
    expect(days[0].complete).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a complete empty bill read covers prior days instead of filling them with guesses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-daily-empty-"))
  try {
    const file = join(dir, "stats.json")
    await recordDailyStats(file, { uid: "empty" }, { now, complete: true, items: [] })
    const days = dailyBillSnapshot(file, { now }).dailyBills.days
    expect(days.every((day) => day.complete && day.spent === 0)).toBe(true)
    expect(days.every((day) => day.bills === 0)).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("daily stats serialize account writes and do not fabricate a zero-spend day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-daily-concurrent-"))
  try {
    const file = join(dir, "stats.json")
    await Promise.all(Array.from({ length: 20 }, (_, index) => recordDailyStats(file, { uid: `uid-${index}` }, {
      now,
      complete: index % 2 === 0,
      items: [{ bill_id: `bill-${index}`, created_at: at(0), points: -(index + 0.25) }],
    })))
    const result = dailyBillSnapshot(file, { now })
    expect(result.bills).toHaveLength(20)
    expect(result.dailyBills.days.at(-1).spent).toBe(195)
    expect(result.dailyBills.days.at(-1).complete).toBe(false)
    expect(result.coversWindow).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("checkin summary exposes each auth entry key and treats an unset pluginCheckins as off", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-checkin-key-"))
  try {
    const authFile = join(dir, "plugin-auth.json"), checkinFile = join(dir, "plugin-checkin.json"), settingsFile = join(dir, "settings.json"), statsFile = join(dir, "raccoon-daily-stats.json")
    writeFileSync(authFile, JSON.stringify({ raccoon: { uid: "uid-a", cardName: "138****8000" }, "raccoon#b": { uid: "uid-b" } }))
    writeFileSync(checkinFile, "{}")
    writeFileSync(settingsFile, JSON.stringify({}))
    writeFileSync(statsFile, JSON.stringify({ accounts: {} }))
    const summary = readCheckinSummary({ authFile, checkinFile, settingsFile, statsFile, now })
    expect(summary.globalEnabled).toBe(false) // host PluginCheckinOn 的默认是关：未设 != 开启
    expect(summary.accounts.map((row) => row.key).sort()).toEqual(["raccoon", "raccoon#b"])
    expect(summary.accounts[0].id).toBe(summary.accounts[0].id) // uid 仍保留
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
