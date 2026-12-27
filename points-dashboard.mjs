import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { summarizeDailyBills } from "./daily-stats.mjs"

const timeOf = (value) => typeof value === "number" ? value : Date.parse(value)
const beijingDay = (at) => new Date(timeOf(at) + 8 * 3600_000).toISOString().slice(0, 10)
const DAY = 86_400_000

export function dailyBillSnapshot(file, { account = "", now = Date.now() } = {}) {
  const local = readLocalDailyStats(file, { account, now })
  return { ...local, dailyBills: summarizeDailyBills(local.bills, { now, complete: local.coversWindow, coverage: local.coverage }) }
}

function identity(account) { return String(account?.uid || account?.accountId || "").trim() }

function maskedName(account) {
  const phone = String(account?.cardName || account?.phone || "")
  if (/^1\d{2}\*{4}\d{4}$/.test(phone)) return phone
  const digest = createHash("sha256").update(identity(account)).digest("hex").slice(0, 6)
  return `小浣熊 · ${digest}`
}

function parsedFile(file, fallback) {
  if (!file) return fallback
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : fallback
  } catch {
    return fallback
  }
}

export function resolveAccountUid(authFile, account = "") {
  const selected = String(account || "").trim()
  if (!selected) return ""
  for (const [key, value] of Object.entries(parsedFile(authFile, {}))) {
    if (key !== "raccoon" && !key.startsWith("raccoon#")) continue
    const names = [identity(value), value?.accountId, value?.name, value?.cardName, value?.phone]
    if (names.some((name) => String(name || "") === selected)) return identity(value) || selected
  }
  return selected
}

export function readCheckinSummary({ authFile = "", checkinFile = "", settingsFile = "", statsFile = "", now = Date.now(), account = "" } = {}) {
  const auth = parsedFile(authFile, {})
  const checkins = parsedFile(checkinFile, {})
  const settings = parsedFile(settingsFile, {})
  const stats = parsedFile(statsFile, {})
  const today = beijingDay(now)
  const selected = identity({ uid: account })
  // 「已签到」只认真实入账：今天（北京时间）该账号的 daily_grant 账单合计 > 0。
  // plugin-checkin.json 只记录插件报的 outcome，不等于积分到账。
  const grantedByAccount = new Map()
  for (const [uid, value] of Object.entries(stats.accounts && typeof stats.accounts === "object" ? stats.accounts : {})) {
    let sum = 0
    for (const item of Array.isArray(value?.bills) ? value.bills : []) {
      if (String(item?.bizType || "") !== "daily_grant") continue
      const points = Number(item?.points)
      if (!(points > 0) || beijingDay(item?.at) !== today) continue
      sum += points
    }
    if (sum > 0) grantedByAccount.set(String(uid), sum)
  }
  const rows = []
  let claimed = 0
  let failed = 0
  let pending = 0
  let other = 0
  let disabled = 0
  let enabledAccounts = 0
  for (const [key, value] of Object.entries(auth)) {
    if (key !== "raccoon" && !key.startsWith("raccoon#")) continue
    const current = identity(value)
    if (selected && current !== selected) continue
    const off = Array.isArray(settings.checkinOff) && settings.checkinOff.includes(`raccoon|${key}`)
    const entry = checkins[`raccoon|${key}`] || {}
    const fresh = String(entry.day || "") === today
    const outcome = fresh ? String(entry.outcome || "") : ""
    const granted = grantedByAccount.get(current) || 0
    const recordedClaim = granted <= 0 && fresh && (outcome === "claimed" || outcome === "done")
    let status = "pending"
    if (granted > 0 || recordedClaim) { claimed += 1; status = "claimed" }
    else {
      pending += 1
      if (outcome === "failed") failed += 1
      else if (outcome === "inactive") other += 1
    }
    if (off) disabled += 1
    else enabledAccounts += 1
    const retryAt = timeOf(entry.until)
    rows.push({
      id: current,
      key,
      name: maskedName(value),
      status,
      current: fresh,
      enabled: !off,
      at: timeOf(entry.at) || null,
      retryAt: fresh && outcome === "failed" && Number.isFinite(retryAt) && retryAt > now ? retryAt : null,
      credit: granted > 0 ? granted : (outcome === "claimed" && Number(entry.credit) > 0 ? Number(entry.credit) : null),
      outcome,
    })
  }
  // host 的 PluginCheckinOn：pluginCheckins[id] 未设时回退到厂商开关、否则默认关（不是 !== false 那种默认开）。
  const globalEnabled = settings.pluginCheckins?.raccoon === true
  return {
    today,
    total: rows.length,
    claimed,
    failed,
    pending,
    other,
    disabled,
    enabledAccounts,
    globalEnabled,
    accounts: rows.sort((left, right) => left.name.localeCompare(right.name)),
  }
}

export function readLocalDailyStats(file, { account = "", now = Date.now(), days = 30 } = {}) {
  const stored = parsedFile(file, {})
  const selected = identity({ uid: account })
  const selectedRow = selected && stored.accounts?.[selected] && typeof stored.accounts[selected] === "object" ? stored.accounts[selected] : null
  const rows = []
  let complete = selectedRow?.complete === true
  let coversWindow = false
  const start = Date.parse(`${beijingDay(now - (days - 1) * DAY)}T00:00:00+08:00`)
  let oldest = Infinity
  let coverageAccounts = 0
  let knownAccounts = 0
  const coverage = []
  for (const [key, value] of Object.entries(stored.accounts && typeof stored.accounts === "object" ? stored.accounts : {})) {
    const current = String(value?.uid || "")
    if (!current) continue
    if (selected && current !== selected) continue
    knownAccounts += 1
    coverage.push({ complete: value?.complete === true, oldest: Number(value?.oldest) || null })
    if (Number.isFinite(Number(value?.oldest))) oldest = Math.min(oldest, Number(value.oldest))
    if (value?.complete === true && Number(value?.oldest) <= start) coverageAccounts += 1
    for (const item of Array.isArray(value?.bills) ? value.bills : []) {
      const id = String(item?.id || "")
      const points = Number(item?.points)
      if (!id || !Number.isFinite(points) || !Number.isFinite(timeOf(item?.at))) continue
      rows.push({ bill_id: `${key}:${id}`, created_at: item.at, points, biz_type: String(item?.bizType || "").slice(0, 60) })
    }
  }
  if (selected) coversWindow = complete && oldest <= start
  else if (knownAccounts) {
    coversWindow = coverageAccounts === knownAccounts
    complete = coversWindow
  }
  return { bills: rows, complete, coversWindow, coverage }
}
