import { readFileSync } from "node:fs"
import { flushJsonFileWrites, updateJsonFile } from "./json-file.mjs"

const DAY = 86_400_000
const round = (value) => Math.round(value * 10_000) / 10_000
const pointTime = (value) => typeof value === "number" ? value : Date.parse(value)

const historyGapMs = 5 * 60_000
const historyKeepMs = 30 * DAY
const historyMax = 2_000

function normalizedBalancePoints(points, now) {
  return (Array.isArray(points) ? points : [])
    .map((point) => ({ at: pointTime(point?.at), amount: Number(point?.amount) }))
    .filter((point) => Number.isFinite(point.at) && Number.isFinite(point.amount) && point.at <= now)
    .sort((left, right) => left.at - right.at)
}

export function summarizeBalanceUsage(points, { now = Date.now(), windowMs = DAY } = {}) {
  const normalized = normalizedBalancePoints(points, now)
  const cutoff = now - windowMs
  const before = normalized.filter((point) => point.at <= cutoff).at(-1)
  const inside = normalized.filter((point) => point.at > cutoff)
  const selected = before ? [before, ...inside] : inside
  if (!inside.length || !selected.length) return { spent: 0, percent: null, samples: 0, measured: false, full: false }
  let spent = 0
  for (let index = 1; index < selected.length; index++) {
    spent += Math.max(0, selected[index - 1].amount - selected[index].amount)
  }
  const opening = selected[0].amount
  const measured = selected.length > 1
  return {
    spent: round(measured ? spent : 0),
    percent: measured && opening > 0 ? round(spent / opening * 100) : null,
    startBalance: round(opening),
    endBalance: round(selected.at(-1).amount),
    from: new Date(selected[0].at).toISOString(),
    to: new Date(selected.at(-1).at).toISOString(),
    samples: selected.length,
    measured,
    full: Boolean(before),
  }
}

export function recentBalanceUsage(points, now = Date.now()) {
  return {
    day: summarizeBalanceUsage(points, { now, windowMs: DAY }),
    week: summarizeBalanceUsage(points, { now, windowMs: 7 * DAY }),
  }
}

function summarizeAccountsUsage(series, now, windowMs) {
  const windows = series
    .map((account) => summarizeBalanceUsage(account.points, { now, windowMs }))
    .filter((usage) => usage.measured)
  if (!windows.length) return summarizeBalanceUsage([], { now, windowMs })
  const startBalance = windows.reduce((total, usage) => total + usage.startBalance, 0)
  const spent = windows.reduce((total, usage) => total + usage.spent, 0)
  return {
    spent: round(spent),
    percent: startBalance > 0 ? round(spent / startBalance * 100) : null,
    startBalance: round(startBalance),
    endBalance: round(windows.reduce((total, usage) => total + usage.endBalance, 0)),
    from: new Date(Math.max(...windows.map((usage) => pointTime(usage.from)))).toISOString(),
    to: new Date(Math.max(...windows.map((usage) => pointTime(usage.to)))).toISOString(),
    samples: windows.reduce((total, usage) => total + usage.samples, 0),
    measured: true,
    full: windows.every((usage) => usage.full),
    accounts: windows.length,
    totalAccounts: series.length,
  }
}

function recentAccountsUsage(series, now) {
  return {
    day: summarizeAccountsUsage(series, now, DAY),
    week: summarizeAccountsUsage(series, now, 7 * DAY),
  }
}

export function appendBalancePoint(history, account, amount, now = Date.now()) {
  const name = String(account || "").trim()
  const value = Number(amount)
  if (!name || !Number.isFinite(value)) return history
  const key = `raccoon|${name}`
  const rows = (Array.isArray(history?.[key]) ? history[key] : [])
    .map((point) => ({ at: pointTime(point?.at), amount: Number(point?.amount) }))
    .filter((point) => Number.isFinite(point.at) && Number.isFinite(point.amount) && point.at >= now - historyKeepMs && point.at <= now + 60_000)
    .sort((left, right) => left.at - right.at)
  const last = rows.at(-1)
  if (last && Math.floor(last.at / historyGapMs) === Math.floor(now / historyGapMs)) rows[rows.length - 1] = { at: now, amount: value }
  else if (last?.amount === value && rows.length > 1) rows[rows.length - 1] = { at: now, amount: value }
  else rows.push({ at: now, amount: value })
  return { ...(history && typeof history === "object" && !Array.isArray(history) ? history : {}), [key]: rows.slice(-historyMax) }
}

export function recordBalancePoint(file, account, amount, now = Date.now()) {
  return queueBalancePoint(file, account, amount, now).then(() => true, () => false)
}

export function flushBalancePoints() {
  return flushJsonFileWrites()
}

function queueBalancePoint(file, account, amount, now) {
  return updateJsonFile(file, {}, (stored) => {
    const history = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}
    return appendBalancePoint(history, account, amount, now)
  })
}

export function fitBalanceReadings(points) {
  let fit = []
  for (let index = 0; index < points.length; index++) {
    let point = points[index]
    if (fit.length && point.amount > fit.at(-1).amount) {
      const baseline = fit.at(-1).amount
      const ceiling = baseline + Math.abs(baseline) * 0.001
      const deadline = point.at + 30 * 60_000
      if (point.amount <= ceiling) {
        for (let next = index + 1; next < points.length; next++) {
          if (points[next].at > deadline || points[next].amount > ceiling) break
          if (points[next].amount <= baseline) {
            index = next
            point = points[next]
            break
          }
        }
      }
      if (point.amount > baseline) fit = []
    }
    fit.push(point)
  }
  return fit
}

export function balanceTrend(points, now = Date.now()) {
  const normalized = normalizedBalancePoints(points, now + 60_000)
  const shown = normalized.filter((point) => point.at >= now - 14 * DAY && point.at <= now + 60_000)
  if (shown.length < 2) return { points: shown }
  const fit = fitBalanceReadings(shown.filter((point) => point.at >= now - 7 * DAY))
  const trend = { points: shown }
  if (fit.length < 3 || fit.at(-1).at - fit[0].at < DAY) return trend
  let sx = 0, sy = 0, sxx = 0, sxy = 0
  for (const point of fit) {
    const x = (point.at - fit[0].at) / DAY
    sx += x
    sy += point.amount
    sxx += x * x
    sxy += x * point.amount
  }
  const denominator = fit.length * sxx - sx * sx
  if (denominator <= 0) return trend
  const slope = (fit.length * sxy - sx * sy) / denominator
  const intercept = (sy - slope * sx) / fit.length
  trend.fitFrom = new Date(fit[0].at).toISOString()
  trend.fitStart = round(intercept)
  trend.fitNow = round(intercept + slope * (now - fit[0].at) / DAY)
  trend.perDay = round(-slope)
  if (slope < 0 && fit.at(-1).amount > 0) {
    const runsOut = Math.max(now, fit[0].at + (-intercept / slope) * DAY)
    if (runsOut - now <= 365 * DAY) trend.runsOut = new Date(runsOut).toISOString()
  }
  return trend
}

export function aggregateBalanceHistory(history, { now = Date.now(), account = "" } = {}) {
  const wanted = account ? `raccoon|${account}`.toLowerCase() : ""
  const series = []
  const accountNames = []
  for (const [key, rows] of Object.entries(history && typeof history === "object" && !Array.isArray(history) ? history : {})) {
    if (!key.toLowerCase().startsWith("raccoon|") || !Array.isArray(rows)) continue
    const points = rows
      .map((point) => ({ at: pointTime(point?.at), amount: Number(point?.amount) }))
      .filter((point) => Number.isFinite(point.at) && Number.isFinite(point.amount) && point.at <= now)
      .sort((left, right) => left.at - right.at)
    if (points.length) {
      accountNames.push(key.slice(key.indexOf("|") + 1))
      if (!wanted || key.toLowerCase() === wanted) series.push({ account: key.slice(key.indexOf("|") + 1), points })
    }
  }
  if (!series.length) return { accounts: 0, accountNames, points: [], recent: recentBalanceUsage([], now) }
  const first = Math.max(...series.map((series) => series.points[0].at))
  const times = [...new Set(series.flatMap((series) => series.points.map((point) => point.at).filter((at) => at >= first)))].sort((a, b) => a - b)
  const points = times.map((at) => ({
    at,
    amount: series.reduce((total, series) => total + series.points.filter((point) => point.at <= at).at(-1).amount, 0),
  }))
  return {
    accounts: series.length,
    accountNames,
    ...balanceTrend(points, now),
    recent: recentAccountsUsage(series, now),
  }
}

export function createBalanceTrendReader(file, { hostFile = "" } = {}) {
  let cached = { source: undefined, hostSource: undefined, history: {} }
  const readSource = (path) => {
    try { return readFileSync(path, "utf8") } catch { return null }
  }
  const parseSource = (source) => {
    try {
      const parsed = JSON.parse(source)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return ({ account = "", now = Date.now() } = {}) => {
    const source = readSource(file)
    const hostSource = hostFile ? readSource(hostFile) : null
    if (source !== cached.source || hostSource !== cached.hostSource) {
      const history = parseSource(source)
      const host = parseSource(hostSource)
      const merged = {}
      for (const source of [host, history]) {
        for (const [key, rows] of Object.entries(source)) {
          if (!key.toLowerCase().startsWith("raccoon|") || !Array.isArray(rows)) continue
          const canonical = Object.keys(merged).find((existing) => existing.toLowerCase() === key.toLowerCase()) ?? key
          const existing = Array.isArray(merged[canonical]) ? merged[canonical] : []
          const unique = new Map()
          for (const point of [...existing, ...rows]) {
            const at = pointTime(point?.at)
            const amount = Number(point?.amount)
            if (!Number.isFinite(at) || !Number.isFinite(amount)) continue
            unique.set(String(at), { at, amount })
          }
          merged[canonical] = [...unique.values()].sort((left, right) => pointTime(left?.at) - pointTime(right?.at))
        }
      }
      cached = { source, hostSource, history: merged }
    }
    return aggregateBalanceHistory(cached.history, { account, now })
  }
}
