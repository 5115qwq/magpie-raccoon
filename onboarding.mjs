import { createHash } from "node:crypto"
import { pointNumber } from "./points-usage.mjs"
import { readJsonFileWithRetry, updateJsonFile } from "./json-file.mjs"

export const ONBOARDING_TASKS = [
  {
    key: "desktop_login_grant",
    path: "/api/web/desktop/v1/login/points/grant",
    label: "桌面端首次登录奖励",
  },
  {
    key: "mobile_login_grant",
    path: "/api/web/mobile/v1/login/points/grant",
    label: "手机端首次登录奖励",
  },
]

export function normalizeOnboardingGrants(value, legacySettled = false) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {}
  const grants = {}
  for (const { key } of ONBOARDING_TASKS) {
    const at = pointNumber(source[key])
    if (at !== undefined && at > 0) grants[key] = Math.floor(at)
  }
  if (legacySettled && !grants.desktop_login_grant) grants.desktop_login_grant = 1
  return grants
}

function stableIdentity(account) {
  const explicit = String(account?.uid ?? "").trim()
  if (explicit) return explicit
  const parts = String(account?.access ?? "").trim().replace(/^Bearer\s+/i, "").split(".")
  if (parts.length < 2) return ""
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    for (const key of ["sid", "iss"]) {
      const value = String(claims?.[key] ?? "").trim().replace(/^0x/i, "")
      if (/^[0-9a-f]+$/i.test(value)) return BigInt(`0x${value}`).toString(10)
    }
    for (const key of ["sub", "id", "user_id"]) {
      const value = String(claims?.[key] ?? "").trim()
      if (value) return value
    }
  } catch {}
  return ""
}

function tokenKey(account) {
  const access = String(account?.access ?? "").trim().replace(/^Bearer\s+/i, "")
  return access ? `token-sha256:${createHash("sha256").update(access).digest("hex")}` : ""
}

export class OnboardingLedger {
  constructor(file) {
    this.file = file
    this.memory = new Map()
  }

  accountKey(account) {
    const identity = stableIdentity(account)
    return identity ? `uid:${identity}` : tokenKey(account)
  }

  aliases(account, all = {}) {
    const key = this.accountKey(account)
    if (!key) return []
    const aliases = [key]
    const access = String(account?.access ?? "").trim().replace(/^Bearer\s+/i, "")
    if (access) {
      const digest = createHash("sha256").update(access).digest("hex")
      for (const alias of [`token-sha256:${digest}`, `jwt-sha256:${digest}`]) {
        if (alias !== key && (all[alias] || this.memory.has(alias))) aliases.push(alias)
      }
    }
    // Only a now-known UID can own an old accountId/name record. A display
    // name alone must never merge two accounts that happen to share one.
    if (stableIdentity(account)) {
      for (const alias of [account?.accountId, account?.name]) {
        const value = String(alias ?? "").trim()
        const legacyKey = value ? `id:${value}` : ""
        const legacy = all[legacyKey] || this.memory.get(legacyKey)
        // Only old records without a UID are name-keyed. Once a record has a
        // stable UID, changing the seat name or token cannot transfer it to
        // another account that happens to reuse that name.
        if (legacyKey && legacyKey !== key && legacy && (!legacy.uid || String(legacy.uid) === stableIdentity(account))) aliases.push(legacyKey)
      }
    }
    return aliases
  }

  read(account) {
    const key = this.accountKey(account)
    if (!key) return normalizeOnboardingGrants(null, account?.onboardingSettled === true)
    const file = typeof this.file === "function" ? this.file() : this.file
    let value = null
    let all = {}
    try {
      const parsed = readJsonFileWithRetry(file, {})
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) all = parsed
    } catch (error) {
      if (error?.code !== "ENOENT") return normalizeOnboardingGrants(null, account?.onboardingSettled === true)
    }
    for (const alias of this.aliases(account, all)) {
      const candidate = normalizeOnboardingGrants(all[alias] || this.memory.get(alias))
      if (Object.keys(candidate).length) {
        value = { ...candidate, ...value }
      }
    }
    const cached = this.memory.get(key)
    const grants = Object.keys(value ?? {}).length
      ? normalizeOnboardingGrants({ ...cached, ...value }, account?.onboardingSettled === true)
      : normalizeOnboardingGrants(cached, account?.onboardingSettled === true)
    this.memory.set(key, grants)
    return grants
  }

  async persist(account, latest) {
    return this.write(account, latest)
  }

  mergedRecord(all, account, latest, taskKey = "") {
    const key = this.accountKey(account)
    const aliases = new Set(this.aliases(account, all))
    const merged = {}
    for (const alias of aliases) Object.assign(merged, normalizeOnboardingGrants(all[alias] || this.memory.get(alias)))
    const settled = normalizeOnboardingGrants(taskKey ? { ...merged, [taskKey]: latest[taskKey] } : { ...merged, ...latest })
    const updated = { ...all, [key]: settled }
    const identity = stableIdentity(account)
    if (identity) updated[key].uid = identity
    for (const alias of aliases) {
      // A same-token hash alias is proof of identity. A bare display-name
      // record is not: keep it for its original seat rather than destroy
      // it while inheriting a legacy desktop settlement. Bind an old
      // unowned record once claimed, so a same-name seat cannot inherit
      // it later. Keep that proof only on disk, never as a grant marker.
      if (alias === key) continue
      if (!alias.startsWith("id:")) delete updated[alias]
      else if (identity) updated[alias] = { ...normalizeOnboardingGrants(all[alias]), uid: identity }
    }
    return updated
  }

  remember(account, next) {
    const key = this.accountKey(account)
    if (key) {
      const grants = normalizeOnboardingGrants(next[key])
      this.memory.set(key, grants)
      // Keep a renewed token's legacy alias pointing at the same in-memory
      // settlement until the next durable write migrates it too.
      for (const alias of this.aliases(account)) if (this.memory.has(alias)) this.memory.set(alias, grants)
    }
    return { ...normalizeOnboardingGrants(next[key]) }
  }

  async write(account, latest, taskKey = "") {
    const key = this.accountKey(account)
    if (!key) {
      return { ...latest, persistenceError: "账号没有稳定身份，首登结算仅在本次生效" }
    }
    try {
      const file = typeof this.file === "function" ? this.file() : this.file
      const next = await updateJsonFile(file, {}, (stored) => {
        const all = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}
        return this.mergedRecord(all, account, latest, taskKey)
      })
      return this.remember(account, next)
    } catch (error) {
      const grants = normalizeOnboardingGrants(latest)
      this.memory.set(key, grants)
      return { ...grants, persistenceError: String(error?.message || error || "首登结算保存失败").slice(0, 300) }
    }
  }

  async store(account, latest, taskKey = "") {
    try {
      return await this.persist(account, latest, taskKey)
    } catch (error) {
      const key = this.accountKey(account)
      const grants = normalizeOnboardingGrants(latest)
      if (key) this.memory.set(key, grants)
      return { ...grants, persistenceError: String(error?.message || error || "首登结算保存失败").slice(0, 300) }
    }
  }

  async mark(account, taskKey) {
    if (!ONBOARDING_TASKS.some((task) => task.key === taskKey)) throw new Error("未知小浣熊首登任务")
    return this.store(account, { ...this.read(account), [taskKey]: Date.now() }, taskKey)
  }

  async flush(account) {
    const current = this.read(account)
    return Object.keys(current).length ? this.store(account, current) : {}
  }

  clear() {
    this.memory.clear()
  }
}

export function mobileHeaders() {
  return {
    "X-Client-Platform": "app-android",
    "X-Client-Version": "v1.0.3",
  }
}

export function reconcileOnboardingRewards(results, rewardBills) {
  const bills = (Array.isArray(rewardBills) ? rewardBills : []).map((bill, index) => ({
    bill,
    index,
    points: pointNumber(bill?.points),
  })).filter((entry) => entry.points !== undefined && entry.points > 0)
  const billedTasks = []
  let estimatedDirectPoints = 0
  let ambiguous = false
  const grants = (Array.isArray(results) ? results : []).filter((result) => result?.granted === true)
  const pending = new Set(grants.filter((result) => pointNumber(result.points) > 0).map((result) => result.key))
  const used = new Set()
  for (const task of ONBOARDING_TASKS) {
    if (!pending.has(task.key)) continue
    const terms = task.key === "desktop_login_grant"
      ? ["desktop", "电脑", "桌面"]
      : ["mobile", "android", "手机", "移动"]
    const matches = bills.filter((entry) => !used.has(entry.index) && terms.some((term) => JSON.stringify(entry.bill).toLowerCase().includes(term)))
    if (matches.length !== 1) continue
    const result = grants.find((entry) => entry.key === task.key)
    if (!result.amountUnknown && matches[0].points !== pointNumber(result.points)) continue
    billedTasks.push(task.key)
    used.add(matches[0].index)
    pending.delete(task.key)
  }
  // Without a platform/event link, equal amounts cannot prove which response
  // a bill belongs to. Never drop an unrelated activity's bill to make the
  // arithmetic look exact.
  for (const key of pending) {
    const result = grants.find((entry) => entry.key === key)
    estimatedDirectPoints += pointNumber(result.points)
  }
  ambiguous = bills.length > 0 && (pending.size > 0 || grants.some((result) => result.amountUnknown))
  const directPoints = bills.length ? 0 : estimatedDirectPoints
  const pointsInBills = bills.reduce((sum, entry) => sum + entry.points, 0)
  return {
    pointsInBills,
    directPoints,
    totalPoints: pointsInBills + directPoints,
    billedTasks,
    estimatedDirectPoints,
    ambiguous,
    maximumPoints: pointsInBills + directPoints + (bills.length ? estimatedDirectPoints : 0),
  }
}

export async function claimOnboarding(account, { ledger, request, desktopHeaders }) {
  const current = ledger.read(account)
  const flushed = await ledger.flush(account)
  let persistenceFailures = flushed.persistenceError ? 1 : 0
  const results = []
  let points = 0
  let amountUnknown = false
  let failures = 0
  for (const task of ONBOARDING_TASKS) {
    if (current[task.key]) continue
    let settled = false
    let granted = false
    let amount = 0
    let failure = ""
    let persisted = false
    try {
      const data = await request(task.path, task.key === "mobile_login_grant" ? mobileHeaders() : desktopHeaders())
      if (data?.granted !== true && data?.granted !== false) throw new Error(`${task.label}响应缺少 granted`)
      settled = true
      granted = data.granted
      if (granted) {
        const parsed = pointNumber(data?.popup?.points)
        if (parsed !== undefined && parsed > 0) {
          amount = parsed
          points += parsed
        } else {
          amountUnknown = true
        }
      }
    } catch (error) {
      if (error?.status === 401 || error?.signIn === "expired") throw error
      failures += 1
      failure = String(error?.message || error || "请求失败").slice(0, 300)
    }
    if (settled) {
      const marked = await ledger.mark(account, task.key)
      current[task.key] = marked[task.key] || Date.now()
      if (marked.persistenceError) persistenceFailures += 1
      else persisted = true
    }
    results.push({
      ...task,
      settled,
      persisted,
      granted,
      points: amount,
      amountUnknown: granted && amount === 0,
      ...(failure ? { error: failure } : {}),
    })
  }
  const durable = !!ledger.accountKey(account) && !persistenceFailures
  if (durable) ledger.memory.set(ledger.accountKey(account), normalizeOnboardingGrants(current))
  return {
    results,
    points,
    amountUnknown,
    failures,
    persistenceFailures,
    persistenceError: persistenceFailures > 0,
    settled: ONBOARDING_TASKS.every((task) => current[task.key]),
    durableSettled: durable && ONBOARDING_TASKS.every((task) => current[task.key]),
  }
}
