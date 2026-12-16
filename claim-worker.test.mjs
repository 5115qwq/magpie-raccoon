import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { additionalTermsDocument, claimBrowserLaunchOptions, claimUserAgent, ClaimAttemptQueue, debugFailure, defaultBrowserChannel, dismissBlockingNotices, dismissUpdateDialog, markCaptchaRejected, resultFromClaim, runPreparedClaim, shouldOfferManualClaim } from "./claim-worker.mjs"

test("defaultBrowserChannel uses installed Chrome instead of assuming Edge", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-channel-"))
  try {
    const chrome = join(dir, "Google", "Chrome", "Application", "chrome.exe")
    mkdirSync(join(dir, "Google", "Chrome", "Application"), { recursive: true })
    writeFileSync(chrome, "")
    expect(defaultBrowserChannel("win32", { PROGRAMFILES: dir })).toBe("chrome")
    expect(defaultBrowserChannel("win32", { RACCOON_BROWSER_CHANNEL: "custom" })).toBe("custom")
    expect(defaultBrowserChannel("win32", {
      PROGRAMFILES: join(dir, "missing"),
      "PROGRAMFILES(X86)": join(dir, "missing-x86"),
      LOCALAPPDATA: join(dir, "missing-local"),
    })).toBe("msedge")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the headless claim browser keeps the installed browser's normal user agent", () => {
  expect(claimUserAgent("Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0"))
    .toBe("Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0")
  expect(claimUserAgent("Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36"))
    .toBe("Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36")
})

test("the claim browser receives the account proxy without embedding credentials in its server", () => {
  const options = claimBrowserLaunchOptions({
    headless: true,
    proxy: {
      server: "http://127.0.0.1:3010",
      username: "fixture-cliproxy-user",
      password: "fixture-cliproxy-password",
    },
  })
  expect(options.proxy).toEqual({
    server: "http://127.0.0.1:3010",
    username: "fixture-cliproxy-user",
    password: "fixture-cliproxy-password",
  })
  expect(options.proxy.server).not.toContain("{{SECRET_37k6knib}}")
  expect(options.proxy.server).not.toContain("fixture-password")
  expect(claimBrowserLaunchOptions({ headless: true }).proxy).toBeUndefined()
})

function queuePage() {
  const page = new EventEmitter()
  page.evaluate = async () => ({ ready: true, errorSeq: 0, closeSeq: 0, businessSeq: 0 })
  page.waitForTimeout = async () => {}
  return page
}

function claimRequest() {
  return { url: () => "https://fixture.invalid/api/web/points/v2/daily-claim", method: () => "POST" }
}

test("a late response or request failure cannot leak into the next slider attempt", async () => {
  const page = queuePage()
  const queue = new ClaimAttemptQueue(page)
  await queue.beginAttempt()
  const stale = claimRequest()
  page.emit("request", stale)
  await queue.beginAttempt()
  page.emit("response", { url: stale.url, request: () => stale })
  page.emit("requestfailed", stale)
  expect(queue.responses).toHaveLength(0)
  expect(queue.responseError).toBeNull()
  const current = claimRequest()
  page.emit("request", current)
  page.emit("response", {
    url: current.url,
    request: () => current,
    status: () => 200,
    text: async () => JSON.stringify({ code: 0, data: { status: "claimed", granted_points: 300 } }),
  })
  expect(await queue.next()).toMatchObject({ kind: "response", status: 200 })
  expect(queue.responses).toHaveLength(0)
  queue.dispose()
  expect(page.listenerCount("request")).toBe(0)
  expect(page.listenerCount("response")).toBe(0)
  expect(page.listenerCount("requestfailed")).toBe(0)
})

test("disposing a pending queue detaches every listener", async () => {
  const page = queuePage()
  const queue = new ClaimAttemptQueue(page)
  await queue.beginAttempt()
  queue.dispose()
  expect(page.eventNames()).toHaveLength(0)
})

test("an out-of-band daily-claim request cannot satisfy the active attempt", async () => {
  const page = queuePage()
  const queue = new ClaimAttemptQueue(page)
  await queue.beginAttempt()
  const request = claimRequest()
  page.emit("request", request)
  await queue.beginAttempt()
  const unrelated = claimRequest()
  expect(queue.requests.has(unrelated)).toBe(false)
  expect(queue.responses).toHaveLength(0)
  queue.dispose()
})

test("only the secondary challenge wait tolerates the expected rejection callback", async () => {
  const createPage = () => {
    const page = new EventEmitter()
    page.state = { ready: true, errorSeq: 0, closeSeq: 0, businessSeq: 0 }
    page.evaluate = async () => page.state
    page.waitForTimeout = async () => {}
    return page
  }
  const page = createPage()
  const queue = new ClaimAttemptQueue(page)
  await queue.beginAttempt()
  page.state = { ...page.state, businessSeq: 1, businessResult: false }
  let visibilityChecks = 0
  const slider = { async isVisible() { visibilityChecks += 1; return visibilityChecks >= 2 } }
  expect(await queue.next({ slider, expectedBusinessRejection: true })).toEqual({ kind: "slider" })
  expect(visibilityChecks).toBe(2)
  queue.dispose()

  const strictPage = createPage()
  const strictQueue = new ClaimAttemptQueue(strictPage)
  await strictQueue.beginAttempt()
  strictPage.state = { ...strictPage.state, businessSeq: 1, businessResult: false }
  try {
    await strictQueue.next({ slider: { async isVisible() { return false } } })
    throw new Error("expected rejection")
  } catch (error) {
    expect(error.code).toBe("CAPTCHA_CLIENT_REJECTED")
  } finally {
    strictQueue.dispose()
  }
})

test("maps the verified claim response to a claimed result", () => {
  expect(resultFromClaim({
    code: 0,
    data: {
      status: "claimed",
      granted_points: 300,
      business_date: "2026-12-14",
      expire_at: "2026-12-20T23:59:59+08:00",
      available_points: 6299,
    },
  }, 200)).toMatchObject({ outcome: "claimed", grantedPoints: 300, availablePoints: 6299 })
})

test("maps already_claimed to done without claiming again", () => {
  expect(resultFromClaim({ code: 1000204, message: "already_claimed" }, 400)).toEqual({
    outcome: "done",
    message: "alreadyClaimed",
  })
})

test("keeps vendor claim error codes for retry handling", () => {
  for (const code of [1000205, 1000206]) {
    expect(() => resultFromClaim({ code, message: "processing" }, 409)).toThrow("processing")
    try {
      resultFromClaim({ code, message: "processing" }, 409)
    } catch (error) {
      expect(error.code).toBe(code)
      expect(error.status).toBe(409)
    }
  }
})

test("waits at least two seconds after CAPTCHA initialization before clicking", async () => {
  const calls = []
  const events = {
    async beginAttempt() { calls.push("beginAttempt") },
    async next() {
      calls.push("next")
      return { kind: "response", status: 200, payload: { code: 0, data: { status: "claimed" } } }
    },
    async settleBusinessCallback() { calls.push("settleBusinessCallback") },
    dispose() { calls.push("dispose") },
  }
  const page = {
    locator(selector) {
      return { async click() { calls.push(`click:${selector}`) } }
    },
  }
  const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
    async initialize() { calls.push("initialize") },
    async wait(milliseconds) { calls.push(`wait:${milliseconds}`) },
    random: () => 0,
    createAttemptQueue: () => events,
  })
  expect(result.outcome).toBe("claimed")
  expect(calls).toEqual([
    "initialize",
    "wait:2000",
    "beginAttempt",
    "click:#raccoon-protocol-captcha-button",
    "next",
    "settleBusinessCallback",
    "dispose",
  ])
})

test("manual CAPTCHA waits for the user without dragging the slider", async () => {
  const calls = []
  const events = {
    async beginAttempt() { calls.push("beginAttempt") },
    async next(options) {
      calls.push(["next", options])
      return { kind: "response", status: 200, payload: { code: 0, data: { status: "claimed" } } }
    },
    async settleBusinessCallback() { calls.push("settleBusinessCallback") },
    dispose() { calls.push("dispose") },
  }
  const page = {
    async evaluate() { calls.push("manualInstructions") },
    locator(selector) {
      return { async click() { calls.push(`click:${selector}`) } }
    },
  }
  const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
    async initialize() { calls.push("initialize") },
    async wait(milliseconds) { calls.push(`wait:${milliseconds}`) },
    random: () => 0,
    createAttemptQueue: () => events,
    manual: true,
    manualTimeoutMs: 1234,
  })
  expect(result.outcome).toBe("claimed")
  expect(calls).toEqual([
    "initialize",
    "manualInstructions",
    "wait:2000",
    "beginAttempt",
    "click:#raccoon-protocol-captcha-button",
    ["next", { timeout: 1234 }],
    "settleBusinessCallback",
    "dispose",
  ])
})

test("manual CAPTCHA rejection returns a retry instead of closing the browser", async () => {
  const calls = []
  const diagnostics = []
  const events = {
    async beginAttempt() {},
    async next() { return { kind: "response", status: 200, payload: { code: 1000201, message: "验证失败，请重新验证" } } },
    async settleBusinessCallback() { calls.push("settleBusinessCallback") },
    dispose() { calls.push("dispose") },
  }
  const page = {
    async evaluate() {},
    locator() { return { async click() {} } },
  }
  const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
    async initialize() {},
    async wait() {},
    createAttemptQueue: () => events,
    manual: true,
    onDiagnostic: (event) => diagnostics.push(event),
  })
  expect(result).toMatchObject({ outcome: "captcha", manualRetry: true, reuseCaptcha: true, refreshClaim: false, code: 1000201 })
  expect(calls).toEqual(["settleBusinessCallback", "dispose"])
  expect(diagnostics).toContainEqual({ stage: "claim-response", manual: true, attempt: 1, status: 200, code: 1000201 })
})

test("manual popup closure stays retryable with the same CAPTCHA and claim token", async () => {
  const events = {
    async beginAttempt() {},
    async next() { throw Object.assign(new Error("阿里云验证码已关闭：userDismiss"), { code: "CAPTCHA_CLOSED" }) },
    dispose() {},
  }
  const page = {
    async evaluate() {},
    locator() { return { async click() {} } },
  }
  const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
    async initialize() {},
    async wait() {},
    createAttemptQueue: () => events,
    manual: true,
  })
  expect(result).toMatchObject({ outcome: "captcha", manualRetry: true, reuseCaptcha: true, code: "CAPTCHA_CLOSED" })
})

test("manual business failure prepares a fresh token only for the vendor refresh codes", async () => {
  for (const [code, refreshClaim] of [[1000202, true], [1000206, true], [1000205, false]]) {
    const events = {
      async beginAttempt() {},
      async next() { return { kind: "response", status: 409, payload: { code, message: "vendor failure" } } },
      async settleBusinessCallback() {},
      dispose() {},
    }
    const page = {
      async evaluate() {},
      locator() { return { async click() {} } },
    }
    const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
      async initialize() {},
      async wait() {},
      createAttemptQueue: () => events,
      manual: true,
    })
    expect(result).toMatchObject({ outcome: "captcha", manualRetry: true, reuseCaptcha: false, refreshClaim, code })
  }
})

test("a silent CAPTCHA rejection waits for SDK reinitialization before keeping its vendor code", async () => {
  const calls = []
  const events = {
    async beginAttempt() {},
    async next(options) {
      calls.push(options)
      if (calls.length === 1) return { kind: "response", status: 200, payload: { code: 1000201, message: "验证失败，请重新验证" } }
      throw Object.assign(new Error("no secondary challenge"), { code: "CAPTCHA_NO_RESPONSE" })
    },
    dispose() {},
  }
  const page = {
    locator(selector) {
      if (selector === "#raccoon-protocol-captcha-button") return { async click() {} }
      return { selector }
    },
  }
  try {
    await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
      async initialize() {},
      async wait() {},
      createAttemptQueue: () => events,
    })
    throw new Error("expected rejection")
  } catch (error) {
    expect(error.code).toBe(1000201)
    expect(shouldOfferManualClaim(error)).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[1].timeout).toBeGreaterThan(0)
    expect(calls[1].timeout).toBeLessThanOrEqual(20_000)
    expect(calls[1].slider.selector).toBe("#aliyunCaptcha-sliding-slider")
  }
})

test("a delayed secondary slider continues in the same CAPTCHA session", async () => {
  const calls = []
  const events = {
    async beginAttempt() {},
    async next(options) {
      calls.push(options)
      if (calls.length === 1) return { kind: "response", status: 200, payload: { code: 1000201, message: "验证失败，请重新验证" } }
      return { kind: "slider" }
    },
    dispose() { calls.push("dispose") },
  }
  const page = {
    locator(selector) {
      if (selector === "#raccoon-protocol-captcha-button") return { async click() {} }
      return { selector }
    },
  }
  const result = await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
    async initialize() {},
    async wait() {},
    createAttemptQueue: () => events,
    async slide(receivedPage, receivedEvents) {
      calls.push("slide")
      expect(receivedPage).toBe(page)
      expect(receivedEvents).toBe(events)
      return { outcome: "claimed" }
    },
  })
  expect(result.outcome).toBe("claimed")
  expect(calls.at(-1)).toBe("dispose")
  expect(calls.at(-2)).toBe("slide")
})

test("secondary silent rejections stop at the bounded retry limit", async () => {
  let calls = 0
  let slid = false
  const events = {
    async beginAttempt() {},
    async next() {
      calls += 1
      return { kind: "response", status: 200, payload: { code: 1000201, message: "验证失败，请重新验证" } }
    },
    dispose() {},
  }
  const page = {
    locator(selector) {
      if (selector === "#raccoon-protocol-captcha-button") return { async click() {} }
      return { selector }
    },
  }
  try {
    await runPreparedClaim(page, "synthetic-access", { claim_token: "synthetic-claim" }, {
      async initialize() {},
      async wait() {},
      createAttemptQueue: () => events,
      async slide() { slid = true },
    })
    throw new Error("expected rejection")
  } catch (error) {
    expect(error.code).toBe(1000201)
    expect(calls).toBe(3)
    expect(slid).toBe(false)
  }
})

test("manual fallback is limited to explicit CAPTCHA rejection", () => {
  expect(shouldOfferManualClaim(Object.assign(new Error("rejected"), { code: 1000201 }))).toBe(true)
  expect(shouldOfferManualClaim(Object.assign(new Error("rejected"), { code: "CAPTCHA_CLIENT_REJECTED" }))).toBe(true)
  expect(shouldOfferManualClaim(new Error("阿里云验证码未接受滑块验证"))).toBe(true)
  for (const error of [
    Object.assign(new Error("no response"), { code: "CAPTCHA_NO_RESPONSE" }),
    Object.assign(new Error("SDK"), { code: "CAPTCHA_SDK_ERROR" }),
    Object.assign(new Error("closed"), { code: "CAPTCHA_CLOSED" }),
    new Error("net::ERR_CONNECTION_TIMED_OUT"),
  ]) {
    expect(shouldOfferManualClaim(error)).toBe(false)
  }
})

test("manual CAPTCHA errors are marked even when the original error is frozen", () => {
  const mutable = Object.assign(new Error("closed"), { code: "CAPTCHA_CLOSED" })
  expect(markCaptchaRejected(mutable)).toBe(mutable)
  expect(mutable.captchaRejected).toBe(true)
  const frozen = Object.freeze(Object.assign(new Error("no response"), { code: "CAPTCHA_NO_RESPONSE", status: 504 }))
  const wrapped = markCaptchaRejected(frozen)
  expect(wrapped).not.toBe(frozen)
  expect(wrapped).toMatchObject({ code: "CAPTCHA_NO_RESPONSE", status: 504, captchaRejected: true, cause: frozen })
})

test("outer failure diagnostics retain the slider attempts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "raccoon-captcha-debug-"))
  const previous = process.env.RACCOON_CLAIM_DEBUG_DIR
  process.env.RACCOON_CLAIM_DEBUG_DIR = directory
  try {
    const error = Object.assign(new Error("synthetic failure"), {
      captchaAttempts: [{ attempt: 1, status: 200, code: 1000201 }],
    })
    const page = {
      screenshot: async () => {},
      locator: () => ({ innerText: async () => "synthetic page" }),
      content: async () => "<html>synthetic</html>",
    }
    await debugFailure(page, error, [])
    const diagnostic = JSON.parse(readFileSync(join(directory, "captcha-failure.json"), "utf8"))
    expect(diagnostic.attempts).toEqual([{ attempt: 1, status: 200, code: 1000201 }])
  } finally {
    if (previous === undefined) delete process.env.RACCOON_CLAIM_DEBUG_DIR
    else process.env.RACCOON_CLAIM_DEBUG_DIR = previous
    rmSync(directory, { recursive: true, force: true })
  }
})

function updateDialogPage({ present = true } = {}) {
  const calls = []
  const timeoutError = Object.assign(new Error("not present"), { name: "TimeoutError" })
  const acknowledge = {
    async waitFor(options) {
      calls.push(["acknowledge.waitFor", options])
      if (!present) throw timeoutError
    },
    async click() {
      calls.push(["acknowledge.click"])
    },
  }
  const dialog = {
    getByRole(role, options) {
      calls.push(["dialog.getByRole", role, options])
      return acknowledge
    },
    async waitFor(options) {
      calls.push(["dialog.waitFor", options])
    },
  }
  const page = {
    getByRole(role, options) {
      calls.push(["page.getByRole", role, options])
      return dialog
    },
    async waitForFunction(fn, arg, options) {
      calls.push(["page.waitForFunction", fn, arg, options])
    },
  }
  return { page, calls }
}

test("dismisses the update dialog before creating CAPTCHA state", async () => {
  const { page, calls } = updateDialogPage()
  expect(await dismissUpdateDialog(page)).toBe(true)
  expect(calls[0]).toEqual(["page.getByRole", "dialog", { name: "最新更新", exact: true }])
  expect(calls[1]).toEqual(["dialog.getByRole", "button", { name: "我知道了", exact: true }])
  expect(calls.map(([name]) => name)).toEqual([
    "page.getByRole",
    "dialog.getByRole",
    "acknowledge.waitFor",
    "acknowledge.click",
    "dialog.waitFor",
    "page.waitForFunction",
  ])
})

test("continues without a claim delay when no update dialog appears", async () => {
  const { page, calls } = updateDialogPage({ present: false })
  expect(await dismissUpdateDialog(page)).toBe(false)
  expect(calls.map(([name]) => name)).not.toContain("acknowledge.click")
})

test("dismisses a delayed feature-tour notice as well as the update dialog", async () => {
  const calls = []
  let updateVisible = true
  let tourVisible = true
  const updateButton = {
    async waitFor() {},
    async click() {
      updateVisible = false
      calls.push("update.click")
    },
  }
  const dialog = {
    getByRole: () => updateButton,
    async waitFor() {},
  }
  const tourButton = {
    async isVisible() { return tourVisible },
    async click() {
      tourVisible = false
      calls.push("tour.click")
    },
    async waitFor() {},
  }
  const page = {
    getByRole(role) {
      if (role === "dialog") return dialog
      return {
        async count() { return tourVisible ? 1 : 0 },
        nth() { return tourButton },
      }
    },
    async waitForFunction() {},
    async waitForTimeout() {},
  }
  expect(await dismissBlockingNotices(page, 5)).toBe(true)
  expect(updateVisible).toBe(false)
  expect(tourVisible).toBe(false)
  expect(calls).toEqual(["update.click", "tour.click"])
})

test("only an additional-terms consent dialog pauses automatic claiming", () => {
  const documentLike = {
    querySelectorAll: () => [{ textContent: "附加服务条款：请阅读后选择是否同意" }],
  }
  expect(additionalTermsDocument(documentLike)).toBe(true)
  documentLike.querySelectorAll = () => [{ textContent: "最新更新：每日积分说明，点击我知道了" }]
  expect(additionalTermsDocument(documentLike)).toBe(false)
})
