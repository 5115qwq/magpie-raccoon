export const POINT_BALANCE_FIELDS = [
  "available_points",
  "daily_points",
  "monthly_points",
  "reward_points",
  "topup_points",
  "enterprise_topup_points",
  "total_chargeable_points",
]

export function pointNumber(value) {
  if (value === null || value === undefined || value === "") return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function sumPoints(values) {
  const total = values.reduce((sum, value) => sum + value, 0)
  return Number(total.toFixed(12))
}

export function formatPoints(value) {
  const number = pointNumber(value) ?? 0
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 12 }).format(number)
}

export function parsePointBalance(raw) {
  const balance = {}
  for (const field of POINT_BALANCE_FIELDS) {
    const value = pointNumber(raw?.[field])
    if (value !== undefined) balance[field] = value
  }
  return balance
}

export function pointBillKey(item) {
  if (item?.bill_id !== null && item?.bill_id !== undefined && String(item.bill_id)) {
    return `bill:${item.bill_id}`
  }
  return [
    "composite",
    item?.group_id ?? "",
    item?.biz_id ?? "",
    item?.biz_type ?? "",
    item?.consume_product_code ?? "",
    item?.created_at ?? "",
    item?.points ?? "",
  ].join(":")
}

export function dedupePointBills(items) {
  const seen = new Set()
  const output = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue
    const key = pointBillKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    output.push(item)
  }
  return output
}

function beijingDay(timestamp) {
  if (!Number.isFinite(timestamp)) return ""
  return new Date(timestamp + 8 * 3600_000).toISOString().slice(0, 10)
}

function billTimestamp(item) {
  if (typeof item?.created_at !== "string" || !item.created_at) return NaN
  return Date.parse(item.created_at)
}

function addGrouped(groups, key, points) {
  const name = String(key || "unknown")
  groups[name] = sumPoints([groups[name] || 0, points])
}

export function summarizePointConsumption(items, { now = Date.now(), complete = true } = {}) {
  const today = beijingDay(now)
  const todayStart = Date.parse(`${today}T00:00:00+08:00`)
  const weekStart = now - 7 * 24 * 3600_000
  const rows = []
  const byProduct = {}
  const byBizType = {}
  let amount = 0
  let todayAmount = 0
  let sevenDaysAmount = 0
  let oldest = 0
  let newest = 0
  let coverageStart = 0

  for (const item of dedupePointBills(items)) {
    const itemTimestamp = billTimestamp(item)
    if (Number.isFinite(itemTimestamp) && (!coverageStart || itemTimestamp < coverageStart)) coverageStart = itemTimestamp
    const signed = pointNumber(item?.points)
    if (signed === undefined || signed >= 0) continue
    const points = -signed
    const timestamp = billTimestamp(item)
    rows.push(item)
    amount = sumPoints([amount, points])
    addGrouped(byProduct, item?.consume_product_code, points)
    addGrouped(byBizType, item?.biz_type, points)
    if (Number.isFinite(timestamp)) {
      if (!oldest || timestamp < oldest) oldest = timestamp
      if (!newest || timestamp > newest) newest = timestamp
      if (beijingDay(timestamp) === today) todayAmount = sumPoints([todayAmount, points])
      if (timestamp >= weekStart && timestamp <= now) sevenDaysAmount = sumPoints([sevenDaysAmount, points])
    }
  }

  return {
    amount,
    today: todayAmount,
    todayComplete: complete === true || !!(coverageStart && coverageStart <= todayStart),
    sevenDays: sevenDaysAmount,
    sevenDaysComplete: complete === true || !!(coverageStart && coverageStart <= weekStart),
    rows: rows.length,
    complete: complete === true,
    byProduct,
    byBizType,
    ...(oldest ? { from: new Date(oldest).toISOString(), to: new Date(newest).toISOString() } : {}),
  }
}

export function creditWindow(name, amount, limit, extra = {}) {
  const labels = {
    Credits: "积分余额",
    "Daily pool": "每日积分池",
    "Monthly credits": "月度积分",
    "Reward credits": "奖励积分",
    "Top-up credits": "充值积分",
    "Enterprise top-up credits": "企业充值积分",
    "Points spent": "已消耗积分",
  }
  return {
    name: labels[name] || name,
    used: limit > 0 ? (100 * amount) / limit : 0,
    display: `${formatPoints(amount)} / ${formatPoints(limit)}`,
    amount,
    limit,
    unit: "credits",
    ...extra,
  }
}

export function balanceWindow(name, balance, extra = {}) {
  const labels = {
    Credits: "积分余额",
    "Daily pool": "每日积分池",
    "Monthly credits": "月度积分",
    "Reward credits": "奖励积分",
    "Top-up credits": "充值积分",
    "Enterprise top-up credits": "企业充值积分",
    "Points spent": "已消耗积分",
  }
  return {
    name: labels[name] || name,
    balance,
    display: `${formatPoints(balance)} credits`,
    unit: "credits",
    ...extra,
  }
}

export function observedBalanceWindow(name, balance, observedTotal, { asOf = "" } = {}) {
  const total = Math.max(pointNumber(observedTotal) ?? 0, pointNumber(balance) ?? 0)
  const amount = Math.max(0, total - (pointNumber(balance) ?? 0))
  return {
    name,
    display: `${formatPoints(amount)} credits · ${asOf ? "last observed change" : "observed change"}`,
    unit: "credits",
    aside: true,
    partial: true,
    estimate: "observed-balance-high-water",
    observedChange: amount,
    observedBalance: pointNumber(balance) ?? 0,
    ...(asOf ? { asOf } : {}),
  }
}

export function componentPoolWindows(balance) {
  const definitions = [
    ["daily_points", "Daily pool"],
    ["monthly_points", "Monthly credits"],
    ["reward_points", "Reward credits"],
    ["topup_points", "Top-up credits"],
    ["enterprise_topup_points", "Enterprise top-up credits"],
  ]
  const populated = definitions.filter(([field]) => (pointNumber(balance?.[field]) ?? 0) > 0)
  if (populated.length < 2) return []
  return populated
    .filter(([field]) => field !== "daily_points")
    .map(([field, name]) => balanceWindow(name, balance[field], { aside: true }))
}

export function pointsSpentWindow(summary) {
  if (!summary || summary.rows < 1 || !(summary.amount > 0)) return null
  return {
    ...creditWindow("Points spent", summary.amount, summary.amount, {
      aside: true,
      partial: summary.complete !== true,
    }),
    display: `${formatPoints(summary.amount)} 积分${summary.complete === true ? "" : " · 已读取范围"}`,
  }
}
