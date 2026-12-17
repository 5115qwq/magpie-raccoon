export function requestPointCredit(bodyText) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.stream !== true) return null
  if (body.stream_options?.include_usage === true) return null
  return JSON.stringify({
    ...body,
    stream_options: { ...(body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options) ? body.stream_options : {}), include_usage: true },
  })
}

const finiteNumber = (value) => {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(number) ? number : null
}

const desktopBill = (item) => /desktop|electron|local.?agent/i.test(`${item?.client_type ?? ""} ${item?.biz_type ?? ""}`)

// The web app's own bill view groups desktop debits by
// biz_id = <session>:<turn>. Only that explicit identity may become a
// request's credit: timestamps, amounts and token counts are never a join key.
export function billTurnKey(item) {
  if (finiteNumber(item?.points) === null || Number(item.points) > 0 || !desktopBill(item)) return ""
  const identity = String(item?.biz_id ?? "")
  const split = identity.indexOf(":")
  if (split < 0) return ""
  const session = identity.slice(0, split).trim()
  const turn = identity.slice(split + 1).trim()
  return session && turn ? `${session}:${turn}` : ""
}

export function reconcileBillCredits(pending, items, { now = Date.now(), maxAgeMs = 30 * 60_000 } = {}) {
  const groups = new Map()
  const ambiguous = new Set()
  for (const item of Array.isArray(items) ? items : []) {
    const key = billTurnKey(item)
    if (!key) continue
    const group = groups.get(key) ?? { credit: 0, ids: new Set() }
    const id = String(item?.bill_id ?? "").trim()
    if (!id) {
      // Without the vendor's stable id there is no safe way to tell a new
      // equal-valued partial debit from a repeated page row.
      ambiguous.add(key)
      continue
    }
    if (!group.ids.has(id)) {
      group.ids.add(id)
      group.credit += -Number(item.points)
    }
    groups.set(key, group)
  }
  const credits = new Map()
  const kept = []
  for (const request of pending) {
    const group = groups.get(request?.key)
    if (group && !ambiguous.has(request?.key)) credits.set(request.id, group.credit)
    else if (now - Number(request?.at) < maxAgeMs) kept.push(request)
  }
  return { credits, pending: kept }
}

export class BillCreditMatcher {
  constructor(read, { timeoutMs = 8_000, intervalMs = 500, maxPending = 128, now = () => Date.now(), wait } = {}) {
    this.read = read
    this.timeoutMs = Math.max(0, Number(timeoutMs) || 0)
    this.intervalMs = Math.max(0, Number(intervalMs) || 0)
    this.maxPending = Math.max(1, Math.trunc(Number(maxPending) || 128))
    this.now = now
    this.wait = wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.timeout = wait
      ? (ms) => this.wait(ms).then(() => null)
      : (ms) => {
        let timer
        const pending = new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), ms)
        })
        return { pending, cancel: () => clearTimeout(timer) }
      }
    this.retryWait = (ms) => {
      if (ms > 0) return this.wait(ms)
      // A zero-delay timer must still be referenced: an unref'ed timer is
      // not a reason for a test process or a CLI host to stay alive.
      return new Promise((resolve) => setTimeout(resolve, 0))
    }
    this.pause = (ms) => ms > 0 ? this.retryWait(ms) : Promise.resolve()
    this.deadline = () => this.now() + this.timeoutMs
    this.pending = new Map()
    this.active = new Map()
    this.accountBackoff = new Map()
    this.flight = null
    this.nextId = 0
  }

  track(key, credential, account = credential?.access) {
    if (!key || typeof this.read !== "function" || !credential?.access) return null
    if (this.timeoutMs <= 0) return null
    const activeKey = `${account}\0${key}`
    if (this.active.has(activeKey)) return null
    const id = ++this.nextId
    const request = { id, key, credential, account, at: this.now(), state: "pending", settled: null, hasResult: false }
    request.result = new Promise((resolve) => { request.resolve = resolve })
    while (this.pending.size >= this.maxPending) {
      const oldest = this.pending.keys().next().value
      const previous = this.pending.get(oldest)
      this.pending.delete(oldest)
      if (previous) {
        previous.state = "dropped"
        previous.resolve?.(null)
        if (this.active.get(`${previous.account}\0${previous.key}`) === oldest) this.active.delete(`${previous.account}\0${previous.key}`)
      }
    }
    this.pending.set(id, request)
    this.active.set(activeKey, id)
    return request
  }

  finish(request, credit) {
    if (!request || request.state !== "pending") return
    request.state = "done"
    request.settled = credit
    request.hasResult = true
    this.pending.delete(request.id)
    const activeKey = `${request.account}\0${request.key}`
    if (this.active.get(activeKey) === request.id) this.active.delete(activeKey)
    request.resolve?.(credit)
  }

  cancel(request) {
    this.finish(request, null)
  }

  async settle(request) {
    if (!request) return null
    if (request.state !== "pending" || this.pending.get(request.id) !== request) return request.hasResult ? request.settled : null
    const { id, key, credential, account } = request
    const activeKey = `${account}\0${key}`
    const deadline = this.deadline()
    try {
      for (;;) {
        if (request.state !== "pending") return request.hasResult ? request.settled : null
        if ((this.accountBackoff.get(account) ?? 0) > this.now()) {
          if (this.now() >= deadline) return null
          await this.pause(Math.min(this.intervalMs, Math.max(0, deadline - this.now())))
          continue
        }
        if (!this.flight) {
          const pending = [...this.pending.values()]
          const accounts = new Map()
          for (const item of pending) {
            if ((this.accountBackoff.get(item.account) ?? 0) > this.now()) continue
            if (!accounts.has(item.account)) accounts.set(item.account, [])
            accounts.get(item.account).push(item)
          }
          const flight = Promise.allSettled([...accounts].map(async ([name, requests]) => {
            const result = await this.read(requests[0].credential)
            const rows = Array.isArray(result) ? result : result?.items
            if (!Array.isArray(rows)) throw new Error("v2 积分账单没有 items")
            return reconcileBillCredits(requests, rows, { now: this.now() })
          })).then((reads) => {
              const credits = new Map()
              let index = 0
              for (const [name, requests] of accounts) {
                const result = reads[index++]
                if (result.status === "fulfilled") {
                  this.accountBackoff.delete(name)
                  for (const [id, credit] of result.value.credits) credits.set(id, credit)
                  const settled = new Set(result.value.credits.keys())
                  for (const item of requests) if (settled.has(item.id)) this.finish(item, credits.get(item.id))
                } else {
                  if (result.reason?.waf) {
                    const until = this.now() + 60_000
                    this.accountBackoff.set(name, until)
                    for (const item of requests) if (item.state === "pending") this.finish(item, null)
                  } else {
                    // Ordinary transient reads retry within this request's bound.
                    this.accountBackoff.delete(name)
                  }
                }
              }
              for (const item of pending) {
                if (item.state !== "pending") continue
                if (this.now() - item.at >= 30 * 60_000) this.finish(item, null)
              }
              return credits
            })
            .finally(() => {
              if (this.flight === flight) this.flight = null
            })
          this.flight = flight
        }
        const timeout = this.timeout(Math.max(0, deadline - this.now()))
        const timed = timeout && typeof timeout.cancel === "function" ? timeout : { pending: timeout, cancel: () => {} }
        let credits
        try {
          credits = await Promise.race([this.flight, timed.pending])
        } finally {
          timed.cancel()
        }
        if (request.state !== "pending") return request.hasResult ? request.settled : null
        if (credits === null) return null
        if (this.now() > deadline) return null
        await this.pause(Math.min(this.intervalMs, Math.max(0, deadline - this.now())))
      }
    } finally {
      if (this.active.get(activeKey) === id) this.active.delete(activeKey)
      if (request.state === "pending" && this.pending.get(id) === request) {
        this.finish(request, null)
        this.accountBackoff.set(account, this.now() + 60_000)
      }
    }
  }
}

export function addUsageCredit(payload, credit) {
  const amount = finiteNumber(credit)
  if (amount === null || amount < 0 || !payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const usage = payload.usage
  if (usage && typeof usage === "object" && !Array.isArray(usage) && finiteNumber(usage.credit) !== null) return false
  payload.usage = { ...(usage && typeof usage === "object" && !Array.isArray(usage) ? usage : {}), credit: amount }
  return true
}

export function responseCredit(payload) {
  const amount = finiteNumber(payload?.usage?.credit)
  return amount !== null && amount >= 0 ? amount : null
}

export function responseUsage(payload) {
  const usage = payload?.usage
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null
  const number = (object, key) => Math.max(0, finiteNumber(object?.[key]) ?? 0)
  const cached = number(usage.prompt_tokens_details, "cached_tokens")
  const prompt = number(usage, "prompt_tokens")
  return {
    input: Math.max(0, prompt - cached),
    output: number(usage, "completion_tokens"),
    cacheRead: cached,
    cacheWrite: number(usage.prompt_tokens_details, "cache_write_tokens"),
  }
}

export function mergeUsage(left, right) {
  if (!left) return right
  if (!right) return left
  return {
    input: Math.max(left.input, right.input),
    output: Math.max(left.output, right.output),
    cacheRead: Math.max(left.cacheRead, right.cacheRead),
    cacheWrite: Math.max(left.cacheWrite, right.cacheWrite),
  }
}

// A late bill frame must retain the usage already seen. Magpie's stream
// accumulator keeps positive token counts and replaces a nil credit with the
// real one, so this frame is enough to settle the original request record.
export function creditFrame(model, credit, usage) {
  return {
    id: "raccoon-bill-credit",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: String(model ?? ""),
    choices: [],
    usage: {
      prompt_tokens: (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0),
      completion_tokens: usage?.output ?? 0,
      total_tokens: (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0) + (usage?.output ?? 0),
      prompt_tokens_details: { cached_tokens: usage?.cacheRead ?? 0, cache_write_tokens: usage?.cacheWrite ?? 0 },
      credit,
    },
  }
}
