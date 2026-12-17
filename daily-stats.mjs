import { updateJsonFile } from "./json-file.mjs"

const DAY = 86_400_000
const KEEP_MS = 180 * DAY
const MAX_BILLS = 2_000
const round = (value) => Math.round(value * 10_000) / 10_000
const timeOf = (value) => typeof value === "number" ? value : Date.parse(value)
const dayOf = (at) => new Date(timeOf(at) + 8 * 3600_000).toISOString().slice(0, 10)
const idOf = (item) => String(item?.bill_id || item?.biz_id || `${item?.created_at || ""}:${item?.points || 0}:${item?.biz_type || ""}`)

export function summarizeDailyBills(items, { now = Date.now(), days = 30, complete = false, coverage = null } = {}) {
  const seen = new Set()
  const rows = new Map()
  let oldest = Infinity
  for (const item of Array.isArray(items) ? items : []) {
    const at = timeOf(item?.created_at)
    const points = Number(item?.points)
    const key = idOf(item)
    if (!Number.isFinite(at) || at > now || !Number.isFinite(points) || seen.has(key)) continue
    seen.add(key)
    oldest = Math.min(oldest, at)
    const date = dayOf(at)
    const row = rows.get(date) || { date, spent: 0, granted: 0, bills: 0 }
    row.bills += 1
    if (points < 0) row.spent = round(row.spent - points)
    else if (points > 0 && item?.biz_type === "daily_grant") row.granted = round(row.granted + points)
    rows.set(date, row)
  }
  const output = []
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = dayOf(now - offset * DAY)
    const row = rows.get(date) || { date, spent: 0, granted: 0, bills: 0 }
    const start = Date.parse(`${date}T00:00:00+08:00`)
    const covered = Array.isArray(coverage)
      ? coverage.every((account) => account.complete === true && Number(account.oldest) <= start)
      : complete === true || oldest <= start
    output.push({ ...row, complete: covered })
  }
  return { today: dayOf(now), days: output, complete: complete === true }
}

async function writeDailyStats(file, account, { items = [], complete = false, now = Date.now() } = {}) {
  const uid = String(account?.uid || account?.accountId || "").trim()
  if (!uid || !Array.isArray(items)) return false
  try {
    await updateJsonFile(file, {}, (value) => {
      const stored = value && typeof value === "object" && !Array.isArray(value) ? value : {}
      const previous = stored.accounts?.[uid] && typeof stored.accounts[uid] === "object" ? stored.accounts[uid] : {}
      const bills = new Map(Array.isArray(previous.bills) ? previous.bills.map((item) => [item.id, item]) : [])
      let oldest = previous.oldest === null ? Infinity : Number(previous.oldest) || Infinity
      for (const item of items) {
        const points = Number(item?.points)
        const at = timeOf(item?.created_at)
        if (!Number.isFinite(points) || !Number.isFinite(at) || at > now + 60_000 || at < now - KEEP_MS) continue
        if (points >= 0 && item?.biz_type !== "daily_grant") continue
        const id = idOf(item)
        bills.set(id, { id, at: new Date(at).toISOString(), points, bizType: String(item?.biz_type || "").slice(0, 60) })
        oldest = Math.min(oldest, at)
      }
      const rows = [...bills.values()].sort((left, right) => timeOf(right.at) - timeOf(left.at)).slice(0, MAX_BILLS)
      const accounts = stored.accounts && typeof stored.accounts === "object" && !Array.isArray(stored.accounts) ? stored.accounts : {}
      return {
        version: 1,
        updatedAt: new Date(now).toISOString(),
        accounts: { ...accounts, [uid]: { uid, updatedAt: new Date(now).toISOString(), oldest: Number.isFinite(oldest) ? oldest : null, complete: complete === true, bills: rows } },
      }
    })
    return true
  } catch {
    return false
  }
}

export function recordDailyStats(file, account, capture = {}) {
  return writeDailyStats(file, account, capture)
}
