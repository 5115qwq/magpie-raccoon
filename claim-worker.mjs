import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { fetchWithHostFailover, isVolcWafBlock } from "./host-failover.mjs"

const CLAIM_PATH = "/api/web/points/v2/daily-claim"
const EXPIRED_CLAIM_CODES = new Set([1000203, 1000207])
const MANUAL_REUSE_CODES = new Set(["CAPTCHA_CLIENT_REJECTED", "CAPTCHA_CLOSED"])
const SDK_STATE_SCRIPT = `(() => {
  const value = window.__raccoonCaptchaState || {}
  return {
    ready: value.ready === true,
    errorSeq: value.errorSeq || 0,
    error: value.error || "",
    closeSeq: value.closeSeq || 0,
    closeReason: value.closeReason || "",
    requestError: value.requestError || "",
    businessSeq: value.businessSeq || 0,
    businessResult: value.businessResult,
  }
})()`

function publicError(payload, fallback, status) {
  const error = new Error(payload?.details || payload?.message || fallback)
  error.code = Number(payload?.code) || undefined
  error.bizCode = payload?.biz_code || undefined
  if (status) error.status = status
  if (status === 401 || payload?.code === 200001 || payload?.code === 200003) {
    error.status = 401
    error.signIn = "expired"
  }
  return error
}

export async function responseJson(response, { timeoutMs = 20_000 } = {}) {
  let text
  let timer
  try {
    const reading = response.text()
    text = await Promise.race([
      reading,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("读取每日积分响应超时")
          error.code = "CLAIM_RESPONSE_TIMEOUT"
          try { void response.body?.cancel?.(error).catch(() => {}) } catch {}
          reject(error)
        }, Math.max(1, Number(timeoutMs) || 20_000))
      }),
    ])
  } catch (error) {
    const wrapped = new Error(`读取每日积分响应超时或失败：${error?.message || error}`)
    wrapped.code = error?.code || "CLAIM_RESPONSE_TIMEOUT"
    throw wrapped
  } finally {
    clearTimeout(timer)
  }
  try {
    return JSON.parse(text)
  } catch {
    return { message: text.slice(0, 300) }
  }
}

async function settingInfo(access, origin) {
  const input = `${origin}/api/web/office/v3/setting_info`
  const init = {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${access}`,
      "X-Raccoon-Language": "zh",
    },
    signal: AbortSignal.timeout(20_000),
  }
  const response = await fetchWithHostFailover(input, init)
  const payload = await responseJson(response)
  if (!response.ok || payload.code !== 0) {
    const error = publicError(payload, `HTTP ${response.status}`, response.status)
    error.waf = isVolcWafBlock(response)
    throw error
  }
  return payload.data || {}
}

export function resultFromClaim(payload, status) {
  const data = payload?.data || {}
  if (status === 200 && payload?.code === 0 && data.status === "claimed") {
    return {
      outcome: "claimed",
      businessDate: data.business_date,
      grantedPoints: data.granted_points,
      grantedAt: data.granted_at,
      expireAt: data.expire_at,
      availablePoints: data.available_points,
    }
  }
  if (Number(payload?.code) === 1000204) return { outcome: "done", message: "alreadyClaimed" }
  throw publicError(payload, `HTTP ${status}`, status)
}

export function shouldOfferManualClaim(error) {
  return Number(error?.code) === 1000201 || error?.code === "CAPTCHA_CLIENT_REJECTED" ||
    /阿里云验证码未接受滑块验证/.test(String(error?.message || ""))
}

export function markCaptchaRejected(error) {
  if (error && (typeof error === "object" || typeof error === "function")) {
    try {
      error.captchaRejected = true
      return error
    } catch {}
  }
  const wrapped = new Error(String(error?.message || error || "手动验证码失败"))
  for (const key of ["code", "bizCode", "status", "signIn", "captchaAttempts"]) {
    if (error?.[key] !== undefined) wrapped[key] = error[key]
  }
  wrapped.captchaRejected = true
  wrapped.cause = error
  return wrapped
}

function reportDiagnostic(callback, stage, details = {}) {
  if (typeof callback !== "function") return
  try {
    const event = { stage }
    for (const key of ["manual", "attempt", "status", "code", "bizCode", "outcome", "reuseCaptcha", "refreshClaim"]) {
      if (details[key] !== undefined) event[key] = details[key]
    }
    if (details.error) event.detail = String(details.error?.message || details.error || "").slice(0, 300)
    callback(event)
  } catch {}
}

function isDailyClaimResponse(response) {
  return new URL(response.url()).pathname === CLAIM_PATH && response.request().method() === "POST"
}

export class ClaimAttemptQueue {
  constructor(page) {
    this.page = page
    this.responses = []
    this.responseError = null
    this.state = { errorSeq: 0, closeSeq: 0, businessSeq: 0 }
    this.disposed = false
    this.attempt = 0
    this.requests = new WeakMap()
    this.onRequest = (request) => {
      if (!this.disposed && new URL(request.url()).pathname === CLAIM_PATH && request.method() === "POST") {
        this.requests.set(request, this.attempt)
      }
    }
    this.onResponse = (response) => {
      if (!this.disposed && isDailyClaimResponse(response) && this.requests.get(response.request()) === this.attempt) {
        this.responses.push(response)
      }
    }
    this.onRequestFailed = (request) => {
      if (this.disposed || new URL(request.url()).pathname !== CLAIM_PATH || request.method() !== "POST" ||
        this.requests.get(request) !== this.attempt) return
      this.responseError = new Error(`每日积分领取请求失败：${request.failure()?.errorText || "network error"}`)
    }
    page.on("request", this.onRequest)
    page.on("response", this.onResponse)
    page.on("requestfailed", this.onRequestFailed)
  }

  async beginAttempt() {
    this.attempt += 1
    this.responses = []
    this.responseError = null
    this.state = await this.page.evaluate(SDK_STATE_SCRIPT)
  }

  async readState() {
    const state = await this.page.evaluate(SDK_STATE_SCRIPT)
    if (state.ready !== true && state.errorSeq > this.state.errorSeq) {
      const error = new Error(`阿里云验证码初始化失败：${state.error || "未知 SDK 错误"}`)
      error.code = "CAPTCHA_SDK_ERROR"
      throw error
    }
    if (state.requestError) {
      const error = new Error(`阿里云验证码领取请求失败：${state.requestError}`)
      error.code = "CAPTCHA_REQUEST_ERROR"
      throw error
    }
    return state
  }

  async next({ timeout = 20_000, slider = null, clientRejected = null, expectedBusinessRejection = false } = {}) {
    const deadline = Date.now() + timeout
    try {
      while (Date.now() < deadline) {
        if (this.responseError) throw this.responseError
        if (this.responses.length) {
          const response = this.responses.shift()
          return { kind: "response", status: response.status(), payload: await responseJson(response) }
        }
        if (slider && await slider.isVisible().catch(() => false)) return { kind: "slider" }
        const state = await this.readState()
        if (state.closeSeq > this.state.closeSeq) {
          const error = new Error(`阿里云验证码已关闭：${state.closeReason || "未完成验证"}`)
          error.code = "CAPTCHA_CLOSED"
          throw error
        }
        if (state.errorSeq > this.state.errorSeq) {
          const error = new Error(`阿里云验证码失败：${state.error || "未知 SDK 错误"}`)
          error.code = "CAPTCHA_SDK_ERROR"
          throw error
        }
        if (clientRejected && await clientRejected.isVisible().catch(() => false)) return { kind: "clientRejected" }
        await this.page.waitForTimeout(100)
        if (this.responses.length) continue
        if (state.businessSeq > this.state.businessSeq && state.businessResult === false) {
          if (expectedBusinessRejection) {
            this.state = state
            continue
          }
          const error = new Error("阿里云验证码客户端未接受本次验证")
          error.code = "CAPTCHA_CLIENT_REJECTED"
          throw error
        }
      }
      const error = new Error("阿里云验证码未完成：未收到领取响应")
      error.code = "CAPTCHA_NO_RESPONSE"
      throw error
    } finally {
      this.state = await this.page.evaluate(SDK_STATE_SCRIPT).catch(() => this.state)
    }
  }

  async settleBusinessCallback() {
    for (let index = 0; index < 30; index++) {
      const state = await this.readState()
      if (state.businessSeq > this.state.businessSeq) {
        this.state = state
        return state.businessResult === true
      }
      await this.page.waitForTimeout(100)
    }
    return false
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.page.off("request", this.onRequest)
    this.page.off("response", this.onResponse)
    this.page.off("requestfailed", this.onRequestFailed)
  }
}

export async function debugFailure(page, error, attempts = []) {
  const debugDir = process.env.RACCOON_CLAIM_DEBUG_DIR
  if (!debugDir) return
  const retainedAttempts = attempts.length ? attempts : error?.captchaAttempts || []
  mkdirSync(debugDir, { recursive: true })
  await page.screenshot({ path: join(debugDir, "captcha-failure.png"), fullPage: true }).catch(() => {})
  const body = await page.locator("body").innerText().catch(() => "")
  const html = await page.content().catch(() => "")
  writeFileSync(join(debugDir, "captcha-failure.txt"), body)
  writeFileSync(join(debugDir, "captcha-failure.html"), html)
  writeFileSync(join(debugDir, "captcha-failure.json"), JSON.stringify({
    error: { code: error.code, status: error.status, message: error.message },
    attempts: retainedAttempts,
    captcha: await page.evaluate(() => {
      const state = window.__raccoonCaptchaState || {}
      return {
        ready: state.ready === true,
        retryPending: state.retryPending === true,
        ignoreVerifyFailedClose: state.ignoreVerifyFailedClose === true,
        closeReason: state.closeReason || "",
        businessResult: state.businessResult,
        instanceGeneration: state.instanceGeneration || 0,
        sliderVisible: !!document.querySelector("#aliyunCaptcha-sliding-slider")?.getClientRects().length,
      }
    }).catch(() => null),
  }, null, 2))
}

async function dragSlider(page, events) {
  const slider = page.locator("#aliyunCaptcha-sliding-slider")
  const track = page.locator("#aliyunCaptcha-sliding-text-box")
  const refresh = page.locator("#aliyunCaptcha-sliding-refresh")
  const attempts = []
  let lastRejection
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await slider.waitFor({ state: "visible", timeout: 15_000 }).catch((error) => {
        if (lastRejection) throw lastRejection
        throw error
      })
      await page.waitForTimeout(350 + Math.floor(Math.random() * 250))
      const sliderBox = await slider.boundingBox()
      const trackBox = await track.boundingBox()
      if (!sliderBox || !trackBox) throw new Error("滑块几何信息不可用")
      const startX = sliderBox.x + sliderBox.width / 2
      const startY = sliderBox.y + sliderBox.height / 2
      const endX = trackBox.x + trackBox.width + 8
      let pressed = false
      let outcome
      try {
        await page.mouse.move(startX, startY)
        await page.waitForTimeout(180 + Math.floor(Math.random() * 180))
        await page.evaluate(() => { window.__raccoonCaptchaState.sliderPending = true })
        await events.beginAttempt()
        const pending = events.next({ timeout: 20_000, clientRejected: refresh })
        await page.mouse.down()
        pressed = true
        for (let index = 1; index <= 64; index++) {
          const progress = index / 64
          const eased = 1 - Math.pow(1 - progress, 2.2)
          await page.mouse.move(
            startX + (endX - startX) * eased,
            startY + Math.sin(progress * Math.PI * 3) * 0.65,
          )
          await page.waitForTimeout(12 + Math.floor(Math.random() * 18))
        }
        await page.mouse.move(endX, startY)
        await page.waitForTimeout(160 + Math.floor(Math.random() * 220))
        await page.mouse.up()
        pressed = false
        outcome = await pending
      } finally {
        if (pressed) await page.mouse.up().catch(() => {})
      }
      if (outcome.kind === "clientRejected") {
        attempts.push({ attempt, clientRejected: true })
        if (attempt < 3) {
          await page.waitForTimeout(650)
          await refresh.waitFor({ state: "visible", timeout: 15_000 })
          await refresh.click()
          continue
        }
        throw new Error("阿里云验证码未接受滑块验证")
      }
      if (outcome.kind !== "response") continue
      attempts.push({ attempt, status: outcome.status, code: Number(outcome.payload?.code) || undefined })
      if (Number(outcome.payload?.code) === 1000201 && attempt < 3) {
        lastRejection = publicError(outcome.payload, `HTTP ${outcome.status}`, outcome.status)
        await page.waitForTimeout(650)
        if (await refresh.isVisible().catch(() => false)) {
          await refresh.click({ timeout: 5_000 }).catch(() => {})
        } else {
          try {
            await page.waitForFunction(() => window.__raccoonCaptchaState?.ready && !window.__raccoonCaptchaState?.retryPending, null, { timeout: 8_000 })
          } catch {
            await page.evaluate(async () => {
              const state = window.__raccoonCaptchaState
              try { await window.__raccoonCaptchaInstance?.reInitCaptcha?.() } catch {}
              if (state) {
                state.retryPending = false
                state.ignoreVerifyFailedClose = true
              }
            }).catch(() => {})
          }
          const retryButton = page.locator("#raccoon-protocol-captcha-button")
          if (await retryButton.count()) await retryButton.click({ timeout: 5_000 }).catch(() => {})
        }
        continue
      }
      const result = resultFromClaim(outcome.payload, outcome.status)
      await events.settleBusinessCallback()
      return result
    } catch (error) {
      error.captchaAttempts ||= attempts
      await debugFailure(page, error)
      throw error
    }
  }
  throw new Error("滑块验证重试次数已用尽")
}

// ── 官网自带「领取积分」按钮 + 官方阿里云验证码组件流程 ────────────────────────
// 自己注入 AliyunCaptcha.js 自建控件，在风控较严的账号上会被阿里云反复判「验证失败，请刷新」；
// 直接点官网页面自己的「领取积分」按钮（由页面自己调 prepare + 跑官方组件 + 提交 daily-claim），
// 我们只负责把滑块拖到最右。官方 UI 不可用时返回 null，交回旧流程。

async function officialSliderRect(page) {
  return page.evaluate(() => {
    const s = document.getElementById("aliyunCaptcha-sliding-slider")
    const w = document.getElementById("aliyunCaptcha-sliding-wrapper")
    if (!s || !w) return null
    const sr = s.getBoundingClientRect()
    const wr = w.getBoundingClientRect()
    if (sr.width <= 0 || sr.height <= 0 || wr.width <= 0) return null
    if (getComputedStyle(s).display === "none") return null
    return { sx: sr.x, sy: sr.y, sw: sr.width, sh: sr.height, wx: wr.x, wy: wr.y, ww: wr.width, wh: wr.height }
  }).catch(() => null)
}

async function officialPopupText(page) {
  return page.evaluate(() => String((document.getElementById("aliyunCaptcha-window-popup") || {}).innerText || "")).catch(() => "")
}

/** 拖到最右：位移 = 容器宽 − 滑块宽，余弦缓入缓出 + 纵向微抖 + 末端停顿 */
async function dragOfficialSlider(page, rect) {
  const sx = rect.sx + rect.sw * (0.5 + Math.random() * 0.08)
  const sy = rect.sy + rect.sh * (0.5 + Math.random() * 0.08)
  const total = rect.wx + rect.ww - rect.sw - rect.sx
  await page.mouse.move(sx, sy)
  await page.waitForTimeout(90 + Math.floor(Math.random() * 80))
  await page.mouse.down()
  await page.waitForTimeout(50 + Math.floor(Math.random() * 40))
  const steps = 34 + Math.floor(Math.random() * 10)
  const duration = 620 + Math.floor(Math.random() * 260)
  for (let i = 1; i <= steps; i += 1) {
    const u = i / steps
    const e = 0.5 - 0.5 * Math.cos(Math.PI * u)
    const x = sx + total * e + (Math.random() * 1.6 - 0.8)
    const y = sy + Math.sin(u * Math.PI * 3) * 1.1 + (Math.random() * 1.4 - 0.7)
    await page.mouse.move(x, y)
    await page.waitForTimeout(Math.max(1, Math.round((duration / steps) * (0.55 + Math.random() * 1.0))))
  }
  for (let i = 0; i < 2 + Math.floor(Math.random() * 3); i += 1) {
    await page.mouse.move(sx + total + (Math.random() * 0.6 - 0.3), sy + (Math.random() * 0.6 - 0.3))
    await page.waitForTimeout(20 + Math.floor(Math.random() * 30))
  }
  await page.waitForTimeout(150 + Math.floor(Math.random() * 130))
  await page.mouse.up()
}

export async function runOfficialUiClaim(page, token, { timeoutMs = 45_000, onDiagnostic } = {}) {
  const debug = typeof process !== "undefined" && process.env?.RACCOON_OFFICIAL_DEBUG ? (...args) => console.error("[official]", ...args) : () => {}
  const seen = []
  const onResponse = (response) => {
    let pathname = ""
    try {
      pathname = new URL(response.url()).pathname
    } catch {
      return
    }
    if (pathname !== CLAIM_PATH && pathname !== `${CLAIM_PATH}/prepare`) return
    const kind = pathname.endsWith("/prepare") ? "prepare" : "claim"
    const entry = { kind, status: 0, code: null, payload: null }
    seen.push(entry)
    Promise.resolve()
      .then(() => response.json())
      .then((payload) => {
        entry.status = response.status()
        entry.payload = payload
        entry.code = Number(payload?.code)
        debug("response", kind, entry.status, entry.code)
        reportDiagnostic(onDiagnostic, kind === "prepare" ? "official-prepare" : "claim-response", { manual: false, attempt: 1, status: entry.status, code: entry.code })
      })
      .catch(() => {})
  }
  page.on("response", onResponse)
  try {
    // 等官网页面自己的「领取积分」按钮渲染出来
    const button = page.getByText("领取积分", { exact: true })
    let found = false
    for (let i = 0; i < 40; i += 1) {
      if ((await button.count().catch(() => 0)) > 0) {
        found = true
        break
      }
      await page.waitForTimeout(300)
    }
    if (!found) return null
    debug("button found, clicking")
    await button.first().click({ timeout: 5_000, force: true })
    try { await page.bringToFront?.() } catch {}
    const deadline = Date.now() + timeoutMs
    let drags = 0
    let refreshUsed = 0
    let lastDragAt = 0
    const claims = () => seen.filter((e) => e.kind === "claim" && e.code !== null)
    const settled = () => claims().some((e) => e.code === 0 || e.code === 1000204 || e.code === 1000205)
    while (Date.now() < deadline) {
      await page.waitForTimeout(350)
      if (settled()) break
      const rect = await officialSliderRect(page)
      if (rect) debug("slider rect", JSON.stringify(rect))
      if (rect && Date.now() - lastDragAt > 2_500 && drags <= 2 + refreshUsed) {
        await page.waitForTimeout(650)
        await dragOfficialSlider(page, (await officialSliderRect(page)) || rect)
        drags += 1
        lastDragAt = Date.now()
        debug("dragged", drags)
        for (let i = 0; i < 18; i += 1) {
          await page.waitForTimeout(500)
          if (settled()) break
          if ((await officialPopupText(page)).includes("验证失败")) break
        }
        if (settled()) break
        if ((await officialPopupText(page)).includes("验证失败") && refreshUsed < 2) {
          const refresh = page.locator("#aliyunCaptcha-sliding-refresh")
          if (await refresh.isVisible().catch(() => false)) {
            await refresh.click({ timeout: 2_000 }).catch(() => {})
            refreshUsed += 1
            await page.waitForTimeout(900)
          }
        }
        continue
      }
    }
    const done = claims()
    if (!done.length) return null
    const last = done[done.length - 1]
    if (last.code === 0 || last.code === 1000204) return resultFromClaim(last.payload, last.status)
    if (last.code === 1000205) return { outcome: "captcha", message: "每日积分领取处理中，请稍后再查看" }
    throw publicError(last.payload, `HTTP ${last.status}`, last.status)
  } finally {
    try {
      page.off("response", onResponse)
    } catch {}
  }
}

async function importPlaywright(modulePath) {
  const value = String(modulePath || "playwright-core")
  const specifier = isAbsolute(value) ? pathToFileURL(value).href : value
  return import(specifier)
}

export function claimUserAgent(userAgent) {
  return String(userAgent || "").replace(/HeadlessChrome\//g, "Chrome/")
}

export function claimBrowserLaunchOptions({ channel = "", executablePath = "", headless = true, manual = false } = {}) {
  return {
    ...(channel ? { channel } : {}),
    ...(executablePath ? { executablePath } : {}),
    headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      // 反节流：后台 / 被遮挡的窗口会把
      // 定时器与输入事件节流到 ~4s 一笔，滑块拖动会纹丝不动（实测 44 笔 1.47s 成功 vs 43 笔 174s 不动）。
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-features=CalculateNativeWinOcclusion",
      ...(manual ? ["--window-size=480,760"] : []),
    ],
  }
}

export async function dismissUpdateDialog(page, timeout = 5_000) {
  const dialog = page.getByRole("dialog", { name: "最新更新", exact: true })
  const acknowledge = dialog.getByRole("button", { name: "我知道了", exact: true })
  try {
    await acknowledge.waitFor({ state: "visible", timeout })
  } catch (error) {
    if (error?.name === "TimeoutError") return false
    throw error
  }
  await acknowledge.click()
  await dialog.waitFor({ state: "hidden", timeout })
  await page.waitForFunction(() => document.body.style.pointerEvents !== "none", null, { timeout })
  return true
}

export async function dismissBlockingNotices(page, settleMs = 1_500) {
  let dismissed = await dismissUpdateDialog(page)
  const deadline = Date.now() + settleMs
  while (Date.now() < deadline) {
    const buttons = page.getByRole("button", { name: "我知道了", exact: true })
    const count = await buttons.count()
    let clicked = false
    for (let index = 0; index < count; index++) {
      const button = buttons.nth(index)
      if (!await button.isVisible()) continue
      await button.click()
      await button.waitFor({ state: "hidden", timeout: 5_000 })
      dismissed = true
      clicked = true
      break
    }
    if (!clicked) await page.waitForTimeout(150)
  }
  return dismissed
}

export function additionalTermsDocument(documentLike) {
  const dialogs = Array.from(documentLike?.querySelectorAll?.('[role="dialog"]') || [])
  return dialogs.some((dialog) => {
    const text = String(dialog.textContent || "")
    return /附加.{0,12}(服务)?条款|附加服务协议|additional\s+(service\s+)?terms/i.test(text) &&
      /同意|接受|确认|agree|accept/i.test(text)
  })
}

async function needsManualTerms(page) {
  return page.evaluate(`(${additionalTermsDocument})(document)`).catch(() => false)
}

async function prepareClaim(page, access) {
  const response = await page.evaluate(async (token) => {
    try {
      const response = await fetch("/api/web/points/v2/daily-claim/prepare", {
        method: "POST",
        credentials: "include",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-Raccoon-Language": "zh",
          "x-client-platform": "web",
        },
        body: "{}",
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        payload = { message: text.slice(0, 300) }
      }
      return { status: response.status, payload }
    } catch (error) {
      const wrapped = new Error(`每日积分领取准备请求超时或失败：${error?.message || error}`)
      wrapped.code = "CLAIM_PREPARE_TIMEOUT"
      throw wrapped
    }
  }, access)
  const { status, payload } = response
  if (Number(payload?.code) === 1000204) return { outcome: "done", message: "alreadyClaimed" }
  if (status !== 200 || Number(payload?.code) !== 0 || !payload?.data?.claim_token) {
    throw publicError(payload, `HTTP ${status}`, status)
  }
  return payload.data
}

async function initializeCaptcha(page, access, claimToken) {
  if (!await page.evaluate(() => typeof window.initAliyunCaptcha === "function")) {
    await page.addScriptTag({ url: "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js" })
  }
  await page.waitForFunction(() => typeof window.initAliyunCaptcha === "function", null, { timeout: 30_000 })
  await page.evaluate(async ({ token, preparedToken, sceneId }) => {
    try { window.__raccoonCaptchaInstance?.destroyCaptcha?.() } catch {}
    const previousState = window.__raccoonCaptchaState
    if (previousState?.retryTimer) clearTimeout(previousState.retryTimer)
    if (previousState) previousState.retryPending = false
    document.querySelectorAll("#aliyunCaptcha-window-popup, #aliyunCaptcha-mask").forEach((element) => element.remove())
    document.getElementById("raccoon-protocol-captcha")?.remove()
    window.__raccoonCaptchaState = {
      ready: false, errorSeq: 0, error: "", closeSeq: 0, closeReason: "",
      requestError: "", businessSeq: 0, businessResult: undefined,
      retryPending: false, ignoreVerifyFailedClose: false, instanceGeneration: 0, sliderPending: false,
    }
    const state = window.__raccoonCaptchaState
    const element = document.createElement("div")
    element.id = "raccoon-protocol-captcha"
    const button = document.createElement("button")
    button.id = "raccoon-protocol-captcha-button"
    button.textContent = "安全验证"
    button.style.cssText = "position:fixed;left:12px;top:12px;z-index:10000"
    element.append(button)
    document.body.append(element)
    window.AliyunCaptchaConfig = { region: "cn", prefix: "hk1r5l" }
    await window.initAliyunCaptcha({
      SceneId: sceneId,
      mode: "popup",
      element: "#raccoon-protocol-captcha",
      button: "#raccoon-protocol-captcha-button",
      language: "cn",
      slideStyle: { width: 320, height: 40 },
      rem: Math.min(1, (window.innerWidth - 32) / 320),
      getInstance(value) {
        window.__raccoonCaptchaInstance = value
        state.ready = !!value
        if (value) state.instanceGeneration += 1
        if (value && state.retryPending) {
          state.retryPending = false
          if (state.retryTimer) clearTimeout(state.retryTimer)
          state.retryTimer = 0
          state.ignoreVerifyFailedClose = true
        }
      },
      async captchaVerifyCallback(param) {
        try {
          const response = await fetch("/api/web/points/v2/daily-claim", {
            method: "POST",
            credentials: "include",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "X-Raccoon-Language": "zh",
              "x-client-platform": "web",
            },
            body: JSON.stringify({ claim_token: preparedToken, captcha_param: param }),
            signal: AbortSignal.timeout(20_000),
          })
          const payload = await response.json()
          const code = Number(payload?.code)
          if (code === 1000201 && state.sliderPending) {
            state.sliderPending = false
            state.retryPending = true
            if (state.retryTimer) clearTimeout(state.retryTimer)
            state.retryTimer = setTimeout(async () => {
              state.retryTimer = 0
              if (state.retryPending) {
                try { await window.__raccoonCaptchaInstance?.reInitCaptcha?.() } catch {}
                if (state.retryPending) {
                  state.retryPending = false
                  state.ignoreVerifyFailedClose = true
                }
              }
            }, 500)
          }
          return {
            captchaResult: code === 0 || code === 1000206,
            bizResult: code === 0,
          }
        } catch (error) {
          state.requestError = String(error?.message || error || "request failed").slice(0, 200)
          return { captchaResult: false, bizResult: false }
        }
      },
      onBizResultCallback(value) {
        state.businessSeq += 1
        state.businessResult = value === true
      },
      onError(value) {
        state.errorSeq += 1
        state.error = String(value?.message || value || "Captcha SDK error").slice(0, 200)
      },
      onClose(value) {
        if (value === "verifyFailed" && (state.retryPending || state.ignoreVerifyFailedClose)) {
          state.ignoreVerifyFailedClose = false
          return
        }
        state.closeSeq += 1
        state.closeReason = String(value || "userDismiss").slice(0, 80)
      },
    })
  }, { token: access, preparedToken: claimToken, sceneId: "1pkmy0x3" })
  await page.waitForFunction(() => {
    const state = window.__raccoonCaptchaState
    return state?.ready === true || state?.errorSeq > 0
  }, null, { timeout: 15_000 })
  const initializationError = await page.evaluate(() => {
    const state = window.__raccoonCaptchaState
    return state?.ready === true ? "" : state?.error || "Captcha SDK did not provide an instance"
  })
  if (initializationError) {
    const error = new Error(`阿里云验证码初始化失败：${initializationError}`)
    error.code = "CAPTCHA_SDK_ERROR"
    throw error
  }
}

export async function runPreparedClaim(page, access, prepared, {
  initialize = initializeCaptcha,
  wait = (milliseconds) => page.waitForTimeout(milliseconds),
  random = Math.random,
  createAttemptQueue = (value) => new ClaimAttemptQueue(value),
  slide = dragSlider,
  manual = false,
  manualTimeoutMs = 10 * 60_000,
  reuseCaptcha = false,
  attempt = 1,
  onDiagnostic,
} = {}) {
  const events = createAttemptQueue(page)
  try {
    let initializationError
    try {
      if (!reuseCaptcha) await initialize(page, access, prepared.claim_token)
      else reportDiagnostic(onDiagnostic, "captcha-reused", { manual, attempt })
    } catch (error) {
      initializationError = error
    }
    if (manual) {
      await page.evaluate(() => {
        document.title = "小浣熊手动安全验证"
        const button = document.getElementById("raccoon-protocol-captcha-button")
        if (button) {
          button.textContent = "点击进行安全验证"
          button.style.top = "76px"
          button.style.padding = "10px 16px"
        }
        let notice = document.getElementById("raccoon-manual-claim-notice")
        if (!notice) {
          notice = document.createElement("div")
          notice.id = "raccoon-manual-claim-notice"
          notice.style.cssText = "position:fixed;left:12px;right:12px;top:12px;z-index:10001;padding:12px 14px;background:#172033;color:#fff;border-radius:8px;font:14px/1.5 sans-serif;box-shadow:0 4px 18px #0004"
          document.body.append(notice)
        }
        notice.textContent = "请手动完成安全验证；成功后此窗口会自动关闭。"
        let retry = document.getElementById("raccoon-manual-retry-button")
        if (!retry) {
          retry = document.createElement("button")
          retry.id = "raccoon-manual-retry-button"
          retry.textContent = "重试验证"
          retry.style.cssText = "position:fixed;left:12px;top:126px;z-index:10001;padding:10px 16px"
          retry.onclick = () => { window.__raccoonManualRetrySeq = (window.__raccoonManualRetrySeq || 0) + 1 }
          document.body.append(retry)
        }
        retry.hidden = true
      })
    }
    if (initializationError) throw initializationError
    if (!reuseCaptcha) await wait(2_000 + Math.floor(random() * 500))
    await events.beginAttempt()
    await page.locator("#raccoon-protocol-captcha-button").click()
    const timeout = manual ? Math.min(30 * 60_000, Math.max(1, Number(manualTimeoutMs) || 10 * 60_000)) : 25_000
    let first
    try {
      first = await events.next({
        timeout,
        ...(manual ? {} : { slider: page.locator("#aliyunCaptcha-sliding-slider") }),
      })
    } catch (error) {
      reportDiagnostic(onDiagnostic, "captcha-error", { manual, attempt, code: error?.code, error })
      if (manual && MANUAL_REUSE_CODES.has(error?.code)) {
        return {
          outcome: "captcha",
          manualRetry: true,
          reuseCaptcha: true,
          code: error.code,
          message: error.message || "本次验证未通过，请重试",
        }
      }
      if (manual && ["CAPTCHA_SDK_ERROR", "CAPTCHA_REQUEST_ERROR"].includes(error?.code)) {
        return { outcome: "captcha", manualRetry: true, code: error.code, message: error.message }
      }
      throw error
    }
    if (first.kind === "response") {
      const code = Number(first.payload?.code)
      reportDiagnostic(onDiagnostic, "claim-response", { manual, attempt, status: first.status, code })
      if (code === 0 || code === 1000204) {
        const result = resultFromClaim(first.payload, first.status)
        await events.settleBusinessCallback()
        await page.evaluate(() => {
          const state = window.__raccoonCaptchaState
          if (state?.retryTimer) clearTimeout(state.retryTimer)
          if (state) {
            state.retryTimer = 0
            state.retryPending = false
          }
        })
        return result
      }
      if (manual && !EXPIRED_CLAIM_CODES.has(code)) {
        const error = publicError(first.payload, `HTTP ${first.status}`, first.status)
        await events.settleBusinessCallback()
        return {
          outcome: "captcha",
          manualRetry: true,
          reuseCaptcha: code === 1000201,
          refreshClaim: code === 1000202 || code === 1000206,
          code: error.code,
          message: error.message,
        }
      }
      if (!manual && Number(first.payload?.code) === 1000201) {
        let rejection = publicError(first.payload, `HTTP ${first.status}`, first.status)
        const deadline = Date.now() + 20_000
        let secondaryRejections = 0
        while (true) {
          reportDiagnostic(onDiagnostic, "secondary-challenge-wait", { manual, attempt, code: 1000201 })
          let secondary
          try {
            secondary = await events.next({
              timeout: Math.max(1, deadline - Date.now()),
              slider: page.locator("#aliyunCaptcha-sliding-slider"),
              expectedBusinessRejection: true,
            })
          } catch (error) {
            if (error?.code === "CAPTCHA_NO_RESPONSE") throw rejection
            throw error
          }
          if (secondary.kind === "slider") break
          if (secondary.kind !== "response") throw rejection
          const secondaryCode = Number(secondary.payload?.code)
          reportDiagnostic(onDiagnostic, "claim-response", { manual, attempt, status: secondary.status, code: secondaryCode })
          if (secondaryCode === 0 || secondaryCode === 1000204) {
            const result = resultFromClaim(secondary.payload, secondary.status)
            await events.settleBusinessCallback()
            return result
          }
          rejection = publicError(secondary.payload, `HTTP ${secondary.status}`, secondary.status)
          secondaryRejections += 1
          if (secondaryCode !== 1000201 || secondaryRejections >= 2 || Date.now() >= deadline) throw rejection
        }
      } else if (manual || Number(first.payload?.code) !== 1000201) {
        throw publicError(first.payload, `HTTP ${first.status}`, first.status)
      }
    }
    if (manual) throw new Error("手动验证码未返回领取结果")
    return await slide(page, events)
  } finally {
    events.dispose()
  }
}

async function waitForManualRetry(page, timeoutMs, { preserveCaptcha = false, message = "", code } = {}) {
  const previous = await page.evaluate(async ({ preserveCaptcha, message, code }) => {
    try { await window.__raccoonCaptchaInstance?.hide?.() } catch {}
    if (!preserveCaptcha) {
      try { window.__raccoonCaptchaInstance?.destroyCaptcha?.() } catch {}
    }
    document.querySelectorAll("#aliyunCaptcha-window-popup, #aliyunCaptcha-mask").forEach((element) => element.remove())
    const notice = document.getElementById("raccoon-manual-claim-notice")
    if (notice) notice.textContent = `${message || "本次验证未通过"}${code ? `（${code}）` : ""}。点击「重试验证」继续；成功后窗口自动关闭。`
    const retry = document.getElementById("raccoon-manual-retry-button")
    if (retry) { retry.hidden = false; retry.disabled = false }
    return window.__raccoonManualRetrySeq || 0
  }, { preserveCaptcha, message: String(message || "").slice(0, 240), code: String(code || "").slice(0, 60) })
  try {
    await page.waitForFunction((seen) => (window.__raccoonManualRetrySeq || 0) > seen, previous, { timeout: timeoutMs })
  } catch (error) {
    const timeout = new Error("手动验证码等待重试超时")
    timeout.code = "CAPTCHA_NO_RESPONSE"
    timeout.cause = error
    throw timeout
  } finally {
    await page.evaluate(() => {
      const retry = document.getElementById("raccoon-manual-retry-button")
      if (retry) retry.hidden = true
    }).catch(() => {})
  }
}

async function runManualClaim(page, access, prepared, manualTimeoutMs, onDiagnostic) {
  const timeout = Math.min(30 * 60_000, Math.max(1, Number(manualTimeoutMs) || 10 * 60_000))
  const deadline = Date.now() + timeout
  const remaining = () => Math.max(1, deadline - Date.now())
  let expiredRetries = 0
  let reuseCaptcha = false
  let needsPrepare = false
  let attempt = 0
  while (true) {
    attempt += 1
    try {
      if (needsPrepare) {
        prepared = await prepareClaim(page, access)
        if (prepared.outcome === "done") return prepared
        needsPrepare = false
      }
      const result = await runPreparedClaim(page, access, prepared, {
        manual: true,
        manualTimeoutMs: remaining(),
        reuseCaptcha,
        attempt,
        onDiagnostic,
      })
      if (!result?.manualRetry) return result
      expiredRetries = 0
      reportDiagnostic(onDiagnostic, "manual-retry", {
        manual: true,
        attempt,
        code: result.code,
        reuseCaptcha: result.reuseCaptcha === true,
        refreshClaim: result.refreshClaim === true,
      })
      await waitForManualRetry(page, remaining(), {
        preserveCaptcha: result.reuseCaptcha === true,
        message: result.message,
        code: result.code,
      })
      needsPrepare = result.refreshClaim === true
      reuseCaptcha = result.reuseCaptcha === true && !result.refreshClaim
    } catch (error) {
      if (EXPIRED_CLAIM_CODES.has(Number(error.code))) {
        if (expiredRetries >= 1 || Date.now() >= deadline) throw error
        expiredRetries += 1
        needsPrepare = true
        reuseCaptcha = false
        continue
      }
      if (error?.signIn === "expired" || page.isClosed() || Date.now() >= deadline) throw error
      reportDiagnostic(onDiagnostic, "manual-exception", { manual: true, attempt, code: error?.code, error })
      await waitForManualRetry(page, remaining(), { message: error?.message || "验证流程未完成", code: error?.code })
      needsPrepare = true
      reuseCaptcha = false
    }
  }
}

// Windows may have Chrome installed without Edge. Choose an installed
// channel so chromium.launch({channel:"msedge"}) cannot fail before the
// claim starts on Chrome-only machines.
export function defaultBrowserChannel(platform = process.platform, env = process.env) {
  if (env.RACCOON_BROWSER_CHANNEL) return env.RACCOON_BROWSER_CHANNEL
  if (platform !== "win32") return "chrome"
  const chromeCandidates = [
    env.PROGRAMFILES && join(env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    env["PROGRAMFILES(X86)"] && join(env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean)
  return chromeCandidates.some((p) => existsSync(p)) ? "chrome" : "msedge"
}

async function acceptAgreementPage(page, { onDiagnostic, manual = false } = {}) {
  if (!/\/agreement/.test(page.url())) return false
  const cb = page.locator("#agreement-consent")
  if (await cb.count().catch(() => 0)) await cb.click({ force: true, timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(900)
  let submit = page.locator('button[type="submit"]').first()
  if (!(await submit.count().catch(() => 0))) submit = page.getByRole("button", { name: "\u767b\u5f55" }).first()
  if (await submit.count().catch(() => 0)) await submit.click({ force: true, timeout: 5000 }).catch(() => {})
  await page.waitForFunction(() => !/\/agreement/.test(location.pathname), null, { timeout: 20000 }).catch(() => {})
  await page.waitForLoadState("load").catch(() => {})
  await page.waitForTimeout(4000)
  reportDiagnostic(onDiagnostic, "agreement-accepted", { manual })
  return true
}

const CDP_PORT = Number(process.env.RACCOON_CDP_PORT || 9333)
function cdpProfileDir() {
  if (process.env.RACCOON_CDP_PROFILE) return process.env.RACCOON_CDP_PROFILE
  const home = process.env.USERPROFILE || homedir()
  return join(home, "AppData", "Local", "ChromeForTesting", "profile")
}
function cdpExecutable(channel, executablePath) {
  if (executablePath && existsSync(executablePath)) return executablePath
  const home = process.env.USERPROFILE || homedir()
  const chrome = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    join(home, "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
    join(home, "AppData", "Local", "ChromeForTesting", "chrome-win64", "chrome.exe"),
  ].find((x) => existsSync(x))
  if (chrome) return chrome
  const edge = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].find((x) => existsSync(x))
  return edge || "msedge.exe"
}
async function cdpAlive(base) {
  try {
    const r = await fetch(base + "/json/version", { signal: AbortSignal.timeout(1500) })
    return r.ok
  } catch { return false }
}
async function openRealBrowser(chromium, { channel = "", executablePath = "" } = {}) {
  const base = "http://127.0.0.1:" + CDP_PORT
  if (!(await cdpAlive(base))) {
    const exe = cdpExecutable(channel, executablePath)
    const child = spawn(exe, [
      "--remote-debugging-port=" + CDP_PORT,
      "--user-data-dir=" + cdpProfileDir(),
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      "--disable-blink-features=AutomationControlled",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-features=CalculateNativeWinOcclusion,msEdgeFirstRunExperience",
      "about:blank",
    ], { detached: true, stdio: "ignore" })
    child.unref()
    let ok = false
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 500))
      if (await cdpAlive(base)) { ok = true; break }
    }
    if (!ok) throw new Error("real browser CDP did not come up on " + base)
  }
  const browser = await chromium.connectOverCDP(base)
  const context = browser.contexts()[0]
  if (!context) throw new Error("CDP browser has no default context")
  return { browser, context }
}
async function closeRealBrowser(browser) {
  if (!browser) return
  try {
    const session = await browser.newBrowserCDPSession()
    await session.send("Browser.close").catch(() => {})
  } catch {}
  await Promise.race([
    browser.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 1500)),
  ])
}

async function claimDailyPointsOnce({
  access,
  refresh = "",
  headless = process.env.RACCOON_HEADLESS !== "0",
  channel = defaultBrowserChannel(),
  origin = process.env.RACCOON_CLAIM_ORIGIN || process.env.RACCOON_ORIGIN || "https://xiaohuanxiong.com",
  playwrightModule = process.env.RACCOON_PLAYWRIGHT_MODULE || "playwright-core",
  executablePath = process.env.RACCOON_BROWSER_EXECUTABLE_PATH || "",
  manual = false,
  manualTimeoutMs = 10 * 60_000,
  onDiagnostic,
} = {}) {
  const token = String(access || "").trim().replace(/^Bearer\s+/i, "")
  if (!token) throw new Error("缺少小浣熊 access token")
  const site = String(origin).replace(/\/+$/, "")
  let before
  try {
    before = await settingInfo(token, site)
  } catch (error) {
    if (!error?.waf) throw error
  }
  if (before) {
    const qualification = before.daily_point_claim
    if (qualification?.enabled === true && qualification.status === "claimed") {
      return { outcome: "done", availablePoints: before.available_points }
    }
    if (qualification?.enabled !== true || qualification.status !== "claimable") {
      return { outcome: "inactive", availablePoints: before.available_points }
    }
  }

  const { chromium } = await importPlaywright(playwrightModule)
  let browser
  let cdpContext = null
  try {
    const opened = await openRealBrowser(chromium, { channel, executablePath })
    browser = opened.browser
    cdpContext = opened.context
  } catch (error) {
    throw error
  }
  let browserPageReady = false
  try {
    const probe = await browser.newPage()
    const browserUserAgent = await probe.evaluate(() => navigator.userAgent)
    await probe.close()
    const userAgent = claimUserAgent(browserUserAgent)
    const context = cdpContext || await browser.newContext({
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: manual ? { width: 420, height: 640 } : { width: 1280, height: 720 },
      ...(userAgent ? { userAgent } : {}),
    })
    if (cdpContext) await context.clearCookies().catch(() => {})
    const cookies = [
      {
        name: "raccoon_token",
        value: token,
        domain: ".xiaohuanxiong.com",
        path: "/",
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "xhx_token",
        value: token,
        domain: ".xiaohuanxiong.com",
        path: "/",
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "office_identity",
        value: "personal",
        domain: ".xiaohuanxiong.com",
        path: "/",
        secure: true,
        sameSite: "Lax",
      },
    ]
    const refreshToken = String(refresh || "").trim().replace(/^Bearer\s+/i, "")
    if (refreshToken) cookies.push({ ...cookies[0], name: "raccoon_refresh_token", value: refreshToken })
    await context.addCookies(cookies)
    const page = await context.newPage()
    browserPageReady = true
    try {
      await page.goto(`${site}/work/home`, { waitUntil: "domcontentloaded", timeout: 45_000 })
      await acceptAgreementPage(page, { onDiagnostic, manual })
      await dismissBlockingNotices(page)
      if (await needsManualTerms(page)) {
        return {
          outcome: "captcha",
          manualAction: "terms",
          message: "小浣熊要求先处理附加服务条款；插件不会代为同意。请在网页中自行阅读和处理，然后重新签到。",
        }
      }
      if (!manual) {
        // 先走官网自带「领取积分」按钮 + 官方验证码组件（自建控件会被判「验证失败，请刷新」）
        try {
          const official = await runOfficialUiClaim(page, token, { onDiagnostic })
          if (official) return official
        } catch (error) {
          reportDiagnostic(onDiagnostic, "official-ui-error", { manual: false, code: error?.code, error })
          throw error
        }
      }
      let prepared = await prepareClaim(page, token)
      if (prepared.outcome === "done") return prepared
      if (manual) return await runManualClaim(page, token, prepared, manualTimeoutMs, onDiagnostic)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await runPreparedClaim(page, token, prepared, { manual, manualTimeoutMs, onDiagnostic })
        } catch (error) {
          reportDiagnostic(onDiagnostic, "claim-stage-error", { manual, attempt, code: error?.code, error })
          await debugFailure(page, error, [])
          if (attempt === 0 && EXPIRED_CLAIM_CODES.has(Number(error.code))) {
            prepared = await prepareClaim(page, token)
            if (prepared.outcome === "done") return prepared
            continue
          }
          throw error
        }
      }
      throw new Error("每日积分领取状态机未返回结果")
    } catch (error) {
      await debugFailure(page, error, [])
      throw error
    }
  } catch (error) {
    if (manual && !browserPageReady && error && (typeof error === "object" || typeof error === "function")) {
      try { error.manualBrowserStartup = true } catch {}
    }
    throw error
  } finally {
    await closeRealBrowser(browser)
  }
}

async function claimManualPoints(options) {
  const manualOptions = { ...options, manual: true, manualFallback: false, headless: false }
  try {
    return await claimDailyPointsOnce(manualOptions)
  } catch (error) {
    if (error?.manualBrowserStartup !== true) throw error
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    return claimDailyPointsOnce(manualOptions)
  }
}

export async function claimDailyPoints(options = {}) {
  const manualFallback = options.manualFallback ?? process.env.RACCOON_MANUAL_CLAIM === "1"
  if (options.manualOnly) {
    try {
      const result = await claimManualPoints(options)
      reportDiagnostic(options.onDiagnostic, "manual-result", { manual: true, outcome: result?.outcome })
      return result
    } catch (error) {
      reportDiagnostic(options.onDiagnostic, "manual-error", { manual: true, code: error?.code, bizCode: error?.bizCode, status: error?.status, error })
      if (shouldOfferManualClaim(error)) throw markCaptchaRejected(error)
      throw error
    }
  }
  try {
    const result = await claimDailyPointsOnce({ ...options, manual: false })
    reportDiagnostic(options.onDiagnostic, "automatic-result", { manual: false, outcome: result?.outcome })
    return result
  } catch (error) {
    reportDiagnostic(options.onDiagnostic, "automatic-error", { manual: false, code: error?.code, bizCode: error?.bizCode, status: error?.status, error })
    if (!manualFallback || !shouldOfferManualClaim(error)) throw error
    try {
      const result = await claimManualPoints(options)
      reportDiagnostic(options.onDiagnostic, "manual-result", { manual: true, outcome: result?.outcome })
      return result
    } catch (manualError) {
      reportDiagnostic(options.onDiagnostic, "manual-error", { manual: true, code: manualError?.code, bizCode: manualError?.bizCode, status: manualError?.status, error: manualError })
      if (shouldOfferManualClaim(manualError)) throw markCaptchaRejected(manualError)
      throw manualError
    }
  }
}

async function main() {
  const result = await claimDailyPoints({
    access: process.env.RACCOON_ACCESS_TOKEN,
    refresh: process.env.RACCOON_REFRESH_TOKEN,
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stdout.write(
      `${JSON.stringify({ outcome: "failed", code: error.code, bizCode: error.bizCode, error: error.message })}\n`,
    )
    process.exitCode = 1
  })
}
