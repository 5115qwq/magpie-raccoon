import { expect, test } from "bun:test"
import {
  componentPoolWindows,
  dedupePointBills,
  observedBalanceWindow,
  parsePointBalance,
  pointsSpentWindow,
  summarizePointConsumption,
} from "./points-usage.mjs"

test("parses every observed balance field without filling in missing values", () => {
  expect(parsePointBalance({
    available_points: "5999.25",
    daily_points: 299.75,
    reward_points: 5699.5,
    monthly_points: null,
    topup_points: "0",
    enterprise_topup_points: "not-a-number",
    total_chargeable_points: 6000,
  })).toEqual({
    available_points: 5999.25,
    daily_points: 299.75,
    reward_points: 5699.5,
    topup_points: 0,
    total_chargeable_points: 6000,
  })
})

test("deduplicates bill ids and stable composite identities", () => {
  const rows = [
    { bill_id: "a", points: -1 },
    { bill_id: "a", points: -1 },
    { group_id: "g", biz_id: "b", biz_type: "consume", created_at: "2026-12-14T01:00:00+08:00", points: -0.25 },
    { group_id: "g", biz_id: "b", biz_type: "consume", created_at: "2026-12-14T01:00:00+08:00", points: -0.25 },
  ]
  expect(dedupePointBills(rows)).toHaveLength(2)
})

test("sums real negative consumption with decimals and ignores grants", () => {
  const now = Date.parse("2026-12-14T12:00:00+08:00")
  const summary = summarizePointConsumption([
    { bill_id: "a", points: -1.25, biz_type: "consume", consume_product_code: "work", created_at: "2026-12-14T10:00:00+08:00" },
    { bill_id: "b", points: "-0.75", biz_type: "consume", consume_product_code: "work", created_at: "2026-12-13T10:00:00+08:00" },
    { bill_id: "c", points: -2.5, biz_type: "agent", consume_product_code: "code", created_at: "2026-12-01T10:00:00+08:00" },
    { bill_id: "d", points: 300, biz_type: "daily_grant", created_at: "2026-12-14T09:00:00+08:00" },
  ], { now })
  expect(summary).toMatchObject({
    amount: 4.5,
    today: 1.25,
    todayComplete: true,
    sevenDays: 2,
    sevenDaysComplete: true,
    rows: 3,
    complete: true,
    byProduct: { work: 2, code: 2.5 },
    byBizType: { consume: 2, agent: 2.5 },
  })
})

test("marks a truncated bill read as a fetched range, never lifetime consumption", () => {
  const summary = summarizePointConsumption([
    { bill_id: "a", points: -1, created_at: "2026-12-14T10:00:00+08:00" },
  ], { now: Date.parse("2026-12-14T12:00:00+08:00"), complete: false })
  expect(summary.complete).toBe(false)
  expect(pointsSpentWindow(summary)).toMatchObject({
    name: "Points spent",
    amount: 1,
    limit: 1,
    display: "1 credits · fetched range",
    unit: "credits",
    aside: true,
    partial: true,
  })
})

test("observed balance changes stay auxiliary and never become an allowance", () => {
  const observed = observedBalanceWindow("Observed change", 5999.25, 8000)
  expect(observed).toMatchObject({
    name: "Observed change",
    observedChange: 2000.75,
    observedBalance: 5999.25,
    display: "2,000.75 credits · observed change",
    unit: "credits",
    aside: true,
    partial: true,
    estimate: "observed-balance-high-water",
  })
  expect(observed.amount).toBeUndefined()
  expect(observed.limit).toBeUndefined()
  expect(observed.balance).toBeUndefined()
  expect(observedBalanceWindow("Observed change", 8300, 8000).observedChange).toBe(0)
})

test("a truncated bill read marks only the time windows it cannot cover", () => {
  const now = Date.parse("2026-12-14T12:00:00+08:00")
  const covered = summarizePointConsumption([
    { bill_id: "new", points: -1, created_at: "2026-12-14T10:00:00+08:00" },
    { bill_id: "old", points: -2, created_at: "2026-12-06T10:00:00+08:00" },
  ], { now, complete: false })
  expect(covered).toMatchObject({ todayComplete: true, sevenDaysComplete: true, complete: false })

  const todayOnly = summarizePointConsumption([
    { bill_id: "new", points: -1, created_at: "2026-12-14T10:00:00+08:00" },
    { bill_id: "old", points: -2, created_at: "2026-12-13T10:00:00+08:00" },
  ], { now, complete: false })
  expect(todayOnly).toMatchObject({ todayComplete: true, sevenDaysComplete: false, complete: false })

  const recentOnly = summarizePointConsumption([
    { bill_id: "new", points: -1, created_at: "2026-12-14T10:00:00+08:00" },
    { bill_id: "next", points: -1, created_at: "2026-12-14T09:00:00+08:00" },
  ], { now: Date.parse("2026-12-14T23:00:00+08:00"), complete: false })
  expect(recentOnly).toMatchObject({ todayComplete: false, sevenDaysComplete: false })
})

test("component balances stay aside and only appear when pools can be split", () => {
  expect(componentPoolWindows({ reward_points: 500 })).toEqual([])
  expect(componentPoolWindows({ daily_points: 100, reward_points: 500.5, topup_points: 20 })).toEqual([
    { name: "Reward credits", balance: 500.5, display: "500.5 credits", unit: "credits", aside: true },
    { name: "Top-up credits", balance: 20, display: "20 credits", unit: "credits", aside: true },
  ])
})

test("there is no synthetic consumption window without negative bill rows", () => {
  expect(pointsSpentWindow(summarizePointConsumption([{ bill_id: "g", points: 300 }]))).toBeNull()
})
