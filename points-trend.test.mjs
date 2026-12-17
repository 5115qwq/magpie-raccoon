import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { aggregateBalanceHistory, appendBalancePoint, balanceTrend, createBalanceTrendReader, flushBalancePoints, recentBalanceUsage, recordBalancePoint, summarizeBalanceUsage } from "./points-trend.mjs"

const DAY = 86_400_000
const at = (now, days) => new Date(now + days * DAY).toISOString()

test("balance trend fits daily spend after the latest top-up", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const trend = balanceTrend([
    { at: at(now, -5), amount: 1000 },
    { at: at(now, -4), amount: 800 },
    { at: at(now, -3), amount: 2000 },
    { at: at(now, -2), amount: 1800 },
    { at: at(now, -1), amount: 1600 },
    { at: at(now, 0), amount: 1400 },
  ], now)
  expect(trend.points).toHaveLength(6)
  expect(trend.perDay).toBe(200)
  expect(Date.parse(trend.runsOut)).toBe(now + 7 * DAY)
})

test("aggregate history carries each account forward and selects one exactly", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const history = {
    "raccoon|a": [{ at: at(now, -2), amount: 100 }, { at: at(now, -1), amount: 80 }],
    "raccoon|b": [{ at: at(now, -2), amount: 50 }, { at: at(now, 0), amount: 40 }],
    "other|c": [{ at: at(now, 0), amount: 900 }],
  }
  expect(aggregateBalanceHistory(history, { now }).points.map((point) => point.amount)).toEqual([150, 130, 120])
  expect(aggregateBalanceHistory(history, { now, account: "A" }).points.map((point) => point.amount)).toEqual([100, 80])
  expect(aggregateBalanceHistory(history, { now, account: "A" }).accountNames).toEqual(["a", "b"])
  expect(aggregateBalanceHistory(history, { now }).accountNames).toEqual(["a", "b"])
})

test("aggregate history does not invent growth while accounts are initialized", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const history = {
    "raccoon|a": [{ at: at(now, -2), amount: 100 }, { at: at(now, 0), amount: 80 }],
    "raccoon|b": [{ at: at(now, -1), amount: 50 }, { at: at(now, 0), amount: 40 }],
  }
  expect(aggregateBalanceHistory(history, { now }).points).toEqual([
    { at: now - DAY, amount: 150 },
    { at: now, amount: 120 },
  ])
})

test("recent usage separates observed spend from top-ups in day and week windows", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const points = [
    { at: at(now, -8), amount: 1000 },
    { at: at(now, -7), amount: 900 },
    { at: at(now, -2), amount: 800 },
    { at: at(now, -1), amount: 700 },
    { at: at(now, -0.5), amount: 1000 },
    { at: at(now, 0), amount: 950.125 },
  ]
  const recent = recentBalanceUsage(points, now)
  expect(recent.day).toMatchObject({ spent: 49.875, percent: 7.125, startBalance: 700, endBalance: 950.125, full: true })
  expect(recent.week).toMatchObject({ spent: 249.875, percent: 27.7639, startBalance: 900, endBalance: 950.125, full: true })
})

test("usage windows report partial coverage instead of inventing a baseline", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const usage = summarizeBalanceUsage([
    { at: at(now, -0.5), amount: 100 },
    { at: at(now, 0), amount: 90 },
  ], { now, windowMs: DAY })
  expect(usage).toMatchObject({ spent: 10, percent: 10, samples: 2, full: false })
  expect(usage.from).toBe(at(now, -0.5))
  expect(summarizeBalanceUsage([], { now })).toEqual({ spent: 0, percent: null, samples: 0, measured: false, full: false })
  expect(summarizeBalanceUsage([{ at: at(now, -2), amount: 100 }], { now }).samples).toBe(0)
})

test("usage windows preserve decimals and leave zero-baseline percentages unavailable", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  expect(summarizeBalanceUsage([
    { at: at(now, -1), amount: 10.55555 },
    { at: at(now, 0), amount: 10.12345 },
  ], { now, windowMs: 2 * DAY })).toMatchObject({ spent: 0.4321, percent: 4.0936 })
  expect(summarizeBalanceUsage([
    { at: at(now, -1), amount: 0 },
    { at: at(now, -0.5), amount: 5 },
    { at: at(now, 0), amount: 2.5 },
  ], { now, windowMs: 2 * DAY })).toMatchObject({ spent: 2.5, percent: null, samples: 3 })
})

test("case-insensitive account history produces one recent usage total", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const dir = mkdtempSync(join(tmpdir(), "raccoon-recent-case-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const hostFile = join(dir, "balance-history.json")
    writeFileSync(file, JSON.stringify({ "raccoon|Account": [{ at: at(now, 0), amount: 75 }] }))
    writeFileSync(hostFile, JSON.stringify({ "raccoon|account": [{ at: at(now, -1), amount: 100 }] }))
    const result = createBalanceTrendReader(file, { hostFile })({ now })
    expect(result.accounts).toBe(1)
    expect(result.recent.week).toMatchObject({ spent: 25, percent: 25, startBalance: 100, endBalance: 75 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a late account's first reading does not erase another account's earlier spend", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const history = {
    "raccoon|a": [{ at: at(now, -6), amount: 1000 }, { at: at(now, -5), amount: 400 }],
    "raccoon|b": [{ at: at(now, -5.9), amount: 500 }, { at: at(now, 0), amount: 500 }],
  }
  const trend = aggregateBalanceHistory(history, { now })
  expect(trend.points[0]).toEqual({ at: Date.parse(at(now, -5.9)), amount: 1500 })
  expect(trend.recent.week).toMatchObject({ spent: 600, startBalance: 1500, endBalance: 900, measured: true })
})

test("recent percentages use only accounts with a measured baseline and change", () => {
  const now = Date.parse("2026-12-14T00:00:00Z")
  const history = {
    "raccoon|measured": [{ at: at(now, -2), amount: 1000 }, { at: at(now, -1), amount: 750 }, { at: at(now, 0), amount: 700 }],
    "raccoon|one-reading": [{ at: at(now, 0), amount: 5000 }],
    "raccoon|stale": [{ at: at(now, -10), amount: 9000 }],
  }
  expect(aggregateBalanceHistory(history, { now }).recent.week).toMatchObject({
    spent: 300,
    percent: 30,
    startBalance: 1000,
    endBalance: 700,
    accounts: 1,
    totalAccounts: 3,
    measured: true,
  })
})

test("trend reader merges the host's existing balance history", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-host-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const hostFile = join(dir, "balance-history.json")
    const now = Date.now()
    writeFileSync(file, JSON.stringify({ "raccoon|a": [{ at: at(now, 0), amount: 80 }] }))
    writeFileSync(hostFile, JSON.stringify({ "raccoon|A": [{ at: at(now, -2), amount: 100 }, { at: at(now, -1), amount: 90 }] }))
    const result = createBalanceTrendReader(file, { hostFile })({ now })
    expect(result.points.map((point) => point.amount)).toEqual([100, 90, 80])
    expect(result.perDay).toBe(10)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("merging host and local history replaces a point instead of inventing a dip", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-overlap-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const hostFile = join(dir, "balance-history.json")
    const now = Math.floor(Date.now() / 300_000) * 300_000
    writeFileSync(file, JSON.stringify({ "raccoon|account": [{ at: at(now, -2), amount: 100 }, { at: new Date(now).toISOString(), amount: 90 }] }))
    writeFileSync(hostFile, JSON.stringify({ "raccoon|account": [{ at: at(now, -2), amount: 100 }, { at: new Date(now).toISOString(), amount: 95 }] }))
    const result = createBalanceTrendReader(file, { hostFile })({ now })
    expect(result.points).toEqual([{ at: now - 2 * DAY, amount: 100 }, { at: now, amount: 90 }])
    expect(result.recent.day.spent).toBe(10)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("trend reader keeps a valid host history when the plugin history is missing or damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-independent-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const hostFile = join(dir, "balance-history.json")
    const now = Date.now()
    writeFileSync(hostFile, JSON.stringify({ "raccoon|host": [{ at: at(now, -1), amount: 100 }, { at: at(now, 0), amount: 80 }] }))
    const read = createBalanceTrendReader(file, { hostFile })
    expect(read({ now }).points.map((point) => point.amount)).toEqual([100, 80])
    const valid = JSON.stringify({ "raccoon|plugin": [{ at: at(now, 0), amount: 50 }] })
    const damaged = "{".padEnd(valid.length, "x")
    const sameTime = new Date("2026-01-01T00:00:00Z")
    writeFileSync(file, damaged)
    utimesSync(file, sameTime, sameTime)
    expect(read({ now }).points.map((point) => point.amount)).toEqual([100, 80])
    writeFileSync(file, valid)
    utimesSync(file, sameTime, sameTime)
    expect(read({ now }).accountNames).toEqual(["host", "plugin"])
    writeFileSync(hostFile, "{damaged")
    expect(read({ now }).accountNames).toEqual(["plugin"])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("high-frequency readings collapse into fixed five-minute buckets", () => {
  const now = Math.floor(Date.now() / 300_000) * 300_000
  let history = {}
  for (let minute = 0; minute <= 60; minute++) history = appendBalancePoint(history, "frequent", 1000 - minute, now + minute * 60_000)
  expect(history["raccoon|frequent"]).toHaveLength(13)
  expect(history["raccoon|frequent"].at(-1)).toMatchObject({ at: now + 60 * 60_000, amount: 940 })
})

test("trend reader exposes only local balance points, not credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-"))
  try {
    const file = join(dir, "balance-history.json")
    const now = Date.now()
    writeFileSync(file, JSON.stringify({ "raccoon|a": [{ at: at(now, -2), amount: 100 }, { at: at(now, -1), amount: 90 }] }))
    const read = createBalanceTrendReader(file)
    const result = read({ now })
    expect(result.points.at(-1).amount).toBe(90)
    expect(JSON.stringify(result)).not.toContain("access")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a windowed account keeps its own decimal balance history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-write-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const now = Math.floor(Date.now() / 300_000) * 300_000
    expect(await recordBalancePoint(file, "account-a", 100.25, now)).toBe(true)
    expect(await recordBalancePoint(file, "account-a", 99.75, now + 60_000)).toBe(true)
    expect(await recordBalancePoint(file, "account-a", 90.5, now + 10 * 60_000)).toBe(true)
    expect(await recordBalancePoint(file, "account-b", 50, now + 10 * 60_000)).toBe(true)
    const history = JSON.parse(readFileSync(file, "utf8"))
    expect(history["raccoon|account-a"].map((point) => point.amount)).toEqual([99.75, 90.5])
    expect(aggregateBalanceHistory(history, { now: now + 10 * 60_000 }).points.at(-1).amount).toBe(140.5)
    expect(appendBalancePoint(history, "", 1)).toBe(history)
    expect(appendBalancePoint(history, "account-a", "not-a-number")).toBe(history)
  } finally { await flushBalancePoints(); rmSync(dir, { recursive: true, force: true }) }
})

test("concurrent history samples preserve every account without fake spending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-trend-concurrent-"))
  try {
    const file = join(dir, "raccoon-points-history.json")
    const now = Math.floor(Date.now() / 300_000) * 300_000
    await Promise.all(Array.from({ length: 40 }, (_, index) => recordBalancePoint(file, `account-${index}`, 1000, now)))
    await flushBalancePoints()
    const history = JSON.parse(readFileSync(file, "utf8"))
    expect(Object.keys(history)).toHaveLength(40)
    await Promise.all(Array.from({ length: 40 }, (_, index) => recordBalancePoint(file, `account-${index}`, 999, now + 60_000)))
    const latest = JSON.parse(readFileSync(file, "utf8"))
    const aggregate = aggregateBalanceHistory(latest, { now: now + 60_000 })
    expect(aggregate.points).toEqual([{ at: now + 60_000, amount: 39_960 }])
    expect(aggregate.recent.day.spent).toBe(0)
  } finally { await flushBalancePoints(); rmSync(dir, { recursive: true, force: true }) }
})
