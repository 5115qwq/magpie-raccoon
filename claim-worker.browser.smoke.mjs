import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request as httpRequest } from "node:http"
import net from "node:net"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { accountProxy, resetProxyAgents } from "./account-proxy.mjs"
import { claimDailyPoints, defaultBrowserChannel } from "./claim-worker.mjs"
import { fakeCaptchaSdk } from "./claim-worker.fixture.mjs"
const directory = dirname(fileURLToPath(import.meta.url))
const fixtureModule = fileURLToPath(new URL("./claim-worker.fixture.mjs", import.meta.url))
const executablePath = process.env.RACCOON_TEST_BROWSER_EXECUTABLE_PATH
const channel = process.env.RACCOON_TEST_BROWSER_CHANNEL || (executablePath ? "" : defaultBrowserChannel())
process.env.RACCOON_TEST_PLAYWRIGHT_MODULE ||= fileURLToPath(new URL("./node_modules/playwright-core/index.mjs", import.meta.url))
process.env.RACCOON_TEST_FORCE_HEADLESS = "1"

function readBody(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")) } catch (error) { reject(error) }
    })
    request.on("error", reject)
  })
}

function socksFixture(proxy, targetPort, proxyRequests) {
  const sockets = new Set()
  const upstreams = new Set()
  const expected = Buffer.from(`${proxy.username}:${proxy.password}`)
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.on("error", () => {})
    socket.once("data", (greeting) => {
      if (greeting[0] !== 5 || !greeting.includes(2)) {
        socket.destroy()
        return
      }
      socket.write(Buffer.from([5, 2]))
      socket.once("data", (authentication) => {
        const userLength = authentication[1]
        const passwordLength = authentication[2 + userLength]
        const credentials = Buffer.concat([
          authentication.subarray(2, 2 + userLength),
          Buffer.from(":"),
          authentication.subarray(3 + userLength, 3 + userLength + passwordLength),
        ])
        socket.write(Buffer.from([1, credentials.equals(expected) ? 0 : 1]))
        if (!credentials.equals(expected)) {
          socket.end()
          return
        }
        socket.once("data", (request) => {
          if (request[0] !== 5 || request[1] !== 1 || ![1, 3].includes(request[3])) {
            socket.destroy()
            return
          }
          const port = request.readUInt16BE(request.length - 2)
          proxyRequests.push({ authenticated: true, targetPort: port })
          const upstream = net.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
            socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
            socket.pipe(upstream).pipe(socket)
          })
          upstreams.add(upstream)
          upstream.once("close", () => upstreams.delete(upstream))
          upstream.on("error", () => socket.destroy())
        })
      })
    })
  })
  return {
    server,
    close() {
      for (const socket of sockets) socket.destroy()
      for (const socket of upstreams) socket.destroy()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runScenario(name, scenario) {
  if (scenario.manualFallback === undefined) delete process.env.RACCOON_MANUAL_CLAIM
  const claims = []
  const prepares = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1")
    if (url.pathname === "/work/home") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.end("<!doctype html><html><body><main>本地验证码测试</main></body></html>")
      return
    }
    if (url.pathname === "/api/web/office/v3/setting_info") {
      if (scenario.wafSettingInfo) {
        response.writeHead(403, { "proxy-status": "9999999403061000" })
        response.end()
        return
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: 0, data: {
        daily_point_claim: { enabled: true, status: "claimable" },
        available_points: 100,
      } }))
      return
    }
    if (url.pathname === "/api/web/points/v2/daily-claim/prepare") {
      const number = prepares.length + 1
      prepares.push(number)
      const outcome = await scenario.prepare?.({ number, request, response })
      if (outcome === "handled") return
      response.writeHead(outcome?.status || 200, { "content-type": "application/json" })
      response.end(JSON.stringify(outcome?.payload || { code: 0, data: {
        claim_token: `synthetic-claim-${number}`,
        scene_id: "synthetic-scene",
      } }))
      return
    }
    if (url.pathname === "/api/web/points/v2/daily-claim") {
      const body = await readBody(request)
      const number = claims.length + 1
      claims.push({ ...body, captcha_param: "[fixture proof]" })
      const outcome = await scenario.claim?.({ number, body, request, response })
      if (outcome === "handled") return
      response.writeHead(outcome?.status || 200, { "content-type": "application/json" })
      response.end(JSON.stringify(outcome?.payload || {
        code: 0,
        data: { status: "claimed", granted_points: 300, available_points: 400 },
      }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveListen)
  })
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  const proxyRequests = []
  let proxyServer
  let proxy
  let claimOrigin = origin
  if (scenario.proxy === "socks5") {
    proxy = accountProxy({ uid: "fixture-socks-proxy-account" }, { proxy: {
      mode: "socks5",
      host: "127.0.0.1",
      port: 3010,
      username: "fixture-cliproxy-base",
      password: "fixture-cliproxy-password",
      region: "HK",
      stickyMinutes: 120,
      sessionSeed: "fixture-session-seed",
    } })
    proxyServer = socksFixture(proxy, address.port, proxyRequests)
    await new Promise((resolveListen, reject) => {
      proxyServer.server.once("error", reject)
      proxyServer.server.listen(0, "127.0.0.1", resolveListen)
    })
    proxy.server = `socks5://127.0.0.1:${proxyServer.server.address().port}`
    proxy.url = new URL(proxy.url)
    proxy.url.port = String(proxyServer.server.address().port)
    proxy.url.protocol = "socks5:"
    proxy.url = proxy.url.href
    claimOrigin = origin
  } else if (scenario.proxy) {
    proxyServer = createServer((request, response) => {
      const target = new URL(request.url)
      proxyRequests.push({ path: target.pathname, authorization: request.headers["proxy-authorization"] || "" })
      if (!request.headers["proxy-authorization"]) {
        response.writeHead(407, { "Proxy-Authenticate": 'Basic realm="fixture-"' })
        response.end()
        return
      }
      const headers = { ...request.headers }
      delete headers["proxy-authorization"]
      delete headers["proxy-connection"]
      const upstream = httpRequest({
        hostname: "127.0.0.1",
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers,
      }, (incoming) => {
        response.writeHead(incoming.statusCode || 502, incoming.headers)
        incoming.pipe(response)
      })
      upstream.once("error", (error) => response.destroy(error))
      request.pipe(upstream)
    })
    await new Promise((resolveListen, reject) => {
      proxyServer.once("error", reject)
      proxyServer.listen(0, "127.0.0.1", resolveListen)
    })
    proxy = accountProxy({ uid: "fixture-proxy-account" }, { proxy: {
      mode: "http",
      host: "127.0.0.1",
      port: proxyServer.address().port,
      username: "fixture-cliproxy-base",
      password: "fixture-cliproxy-password",
      region: "Rand",
      stickyMinutes: 120,
      sessionSeed: "fixture-session-seed",
    } })
    claimOrigin = `http://raccoon.fixture:${address.port}`
  }
  globalThis.__raccoonClaimFixtureSdk = fakeCaptchaSdk(scenario.sdk)
  globalThis.__raccoonClaimFixtureCookieFailures = scenario.cookieFailures || 0
  let browser = globalThis.__raccoonClaimFixtureBrowser
  globalThis.__raccoonClaimFixtureBrowsers ||= []
  globalThis.__raccoonClaimFixtureLaunchOptions ||= []
  globalThis.__raccoonClaimFixtureContextOptions ||= []
  const browsers = globalThis.__raccoonClaimFixtureBrowsers
  const launchOptions = globalThis.__raccoonClaimFixtureLaunchOptions
  const contextOptions = globalThis.__raccoonClaimFixtureContextOptions
  const idle = []
  let scenarioFailure
  const deadline = setTimeout(() => {
    server.closeAllConnections()
    for (const candidate of browsers) candidate.close().catch(() => {})
  }, 75_000)
  try {
    const pending = claimDailyPoints({
      access: "synthetic-access-token",
      refresh: "synthetic-refresh-token",
      headless: true,
      channel,
      executablePath,
      origin: claimOrigin,
      proxy,
      playwrightModule: fixtureModule,
      manualFallback: scenario.manualFallback,
      manualOnly: scenario.manualOnly,
      manualTimeoutMs: scenario.manualTimeoutMs,
    })
    if (scenario.during) await scenario.during({ claims, prepares, browsers, launchOptions })
    const result = await pending
    browser = globalThis.__raccoonClaimFixtureBrowser || browsers.at(-1)
    await scenario.assert({ result, claims, prepares, browser, browsers, launchOptions, contextOptions, proxy, proxyRequests })
    return { name, ok: true, prepares: prepares.length, claims: claims.length }
  } catch (error) {
    scenarioFailure = error
    browser = browser || globalThis.__raccoonClaimFixtureBrowser || browsers.at(-1)
    if (scenario.rejected) {
      await scenario.rejected({ error, claims, prepares, browser, browsers, launchOptions, contextOptions, proxy, proxyRequests })
      return { name, ok: true, rejected: error.code || error.message, prepares: prepares.length, claims: claims.length }
    }
    throw new Error(`${name}: ${error.stack || error}\nclaims=${claims.length} prepares=${prepares.length} launches=${launchOptions.length}`, { cause: error })
  } finally {
    clearTimeout(deadline)
    browser = browser || globalThis.__raccoonClaimFixtureBrowser || browsers.at(-1)
    assert.ok(browser, `${name}: no browser object was retained; failure=${scenarioFailure?.message || "unknown"}`)
    for (const candidate of browsers) {
      for (const page of candidate.contexts().flatMap((context) => context.pages()) || []) {
        idle.push({
          request: page.listenerCount("request"),
          response: page.listenerCount("response"),
          failed: page.listenerCount("requestfailed"),
        })
      }
    }
    assert.ok(idle.every((counts) => counts.request === 0 && counts.response === 0 && counts.failed === 0), JSON.stringify(idle))
    for (const candidate of browsers) {
      await candidate.close().catch(() => {})
      assert.equal(candidate.listenerCount("disconnected"), 0, `${name}: browser close listeners leaked`)
    }
    server.closeAllConnections()
    await new Promise((resolveClose) => server.close(resolveClose))
    if (proxyServer) await proxyServer.close()
    await resetProxyAgents()
    delete globalThis.__raccoonClaimFixtureSdk
    delete globalThis.__raccoonClaimFixtureCookieFailures
    delete globalThis.__raccoonClaimFixtureBrowser
    delete globalThis.__raccoonClaimFixtureBrowsers
    delete globalThis.__raccoonClaimFixtureLaunchOptions
    delete globalThis.__raccoonClaimFixtureContextOptions
  }
}

const claimed = { code: 0, data: { status: "claimed", granted_points: 300, available_points: 400 } }
const captchaRejected = { code: 1000201, message: "验证失败，请重新验证" }
async function clickManualRetry({ browsers }, launchCount) {
  const deadline = Date.now() + 45_000
  let lastError = ""
  while (Date.now() < deadline) {
    try {
      const page = browsers.length >= launchCount
        ? browsers.at(-1)?.contexts().flatMap((context) => context.pages()).at(-1)
        : undefined
      if (page && !page.isClosed()) {
        const retry = page.locator("#raccoon-manual-retry-button")
        if (await retry.count()) {
          await retry.waitFor({ state: "visible", timeout: 1_000 })
          await retry.click({ timeout: 2_000 })
          return
        }
      }
    } catch (error) {
      lastError = String(error?.message || error || "")
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail(`manual retry button was not clickable${lastError ? `: ${lastError}` : ""}`)
}
const scenarios = {
  "account-socks-proxy": {
    proxy: "socks5",
    sdk: { mode: "silent" },
    async assert({ result, claims, prepares, launchOptions, proxy, proxyRequests }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(launchOptions.length, 1)
      const local = new URL(launchOptions[0].proxy.server)
      assert.equal(local.hostname, "127.0.0.1")
      assert.ok(Number(local.port) > 0)
      assert.equal(launchOptions[0].proxy.username, undefined)
      assert.equal(launchOptions[0].proxy.password, undefined)
      assert.ok(!local.href.includes(proxy.username))
      assert.ok(!local.href.includes(proxy.password))
      assert.ok(proxyRequests.some((request) => request.authenticated && request.targetPort > 0))
    },
  },
  "account-proxy": {
    proxy: true,
    sdk: { mode: "silent" },
    async assert({ result, claims, prepares, launchOptions, proxy, proxyRequests }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.deepEqual(launchOptions[0].proxy, {
        server: proxy.server,
        username: proxy.username,
        password: proxy.password,
      })
      assert.match(proxy.username, /-sid-[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz123456789]{8}-t-120$/)
      assert.ok(!launchOptions[0].proxy.server.includes(proxy.username))
      assert.ok(!launchOptions[0].proxy.server.includes(proxy.password))
      const expectedAuth = `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`
      for (const path of ["/api/web/office/v3/setting_info", "/work/home", "/api/web/points/v2/daily-claim/prepare", "/api/web/points/v2/daily-claim"]) {
        assert.ok(proxyRequests.some((candidate) => candidate.path === path && candidate.authorization === expectedAuth), `missing authenticated proxy request for ${path}`)
      }
    },
  },
  "waf-setting-info": {
    wafSettingInfo: true,
    sdk: { mode: "silent" },
    async assert({ result, claims, prepares }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
    },
  },
  silent: {
    sdk: { mode: "silent" },
    async assert({ result, claims, prepares }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(result.grantedPoints, 300)
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(claims[0].claim_token, "synthetic-claim-1")
    },
  },
  expired: {
    sdk: { mode: "silent" },
    claim({ number }) {
      return { payload: number === 1 ? { code: 1000203, message: "claim token expired" } : claimed }
    },
    async assert({ result, claims, prepares }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 2)
      assert.deepEqual(claims.map((claim) => claim.claim_token), ["synthetic-claim-1", "synthetic-claim-2"])
    },
  },
  "expired-limit": {
    sdk: { mode: "silent" },
    claim() { return { payload: { code: 1000207, message: "claim token expired" } } },
    rejected({ error, claims, prepares, launchOptions }) {
      assert.equal(error.code, 1000207)
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 1)
    },
  },
  slider: {
    sdk: { mode: "slider" },
    async assert({ result, claims }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 1)
    },
  },
  "rejected-then-delayed-slider": {
    sdk: { mode: "rejected-slider" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "slider-retry-after-sdk-reinit": {
    sdk: { mode: "slider-retry" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "slider-client-rejected-then-refresh": {
    sdk: { mode: "slider-client-retry" },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 1)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
    },
  },
  "slider-hidden-after-rejection": {
    sdk: { mode: "slider-hidden-retry" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "slider-hidden-requires-explicit-reinit": {
    sdk: { mode: "slider-hidden-manual-reinit" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "slider-hidden-without-instance-callback": {
    sdk: { mode: "slider-hidden-no-instance" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "slider-server-rejection-refresh": {
    sdk: { mode: "slider-server-refresh" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(claims.length, 2)
      assert.equal(prepares.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "sdk-error": {
    sdk: { mode: "silent", error: true },
    rejected({ error, claims, launchOptions }) {
      assert.equal(error.code, "CAPTCHA_SDK_ERROR")
      assert.equal(claims.length, 0)
      assert.equal(launchOptions.length, 1)
    },
  },
  closed: {
    sdk: { mode: "silent", close: true },
    rejected({ error, claims, launchOptions }) {
      assert.equal(error.code, "CAPTCHA_CLOSED")
      assert.equal(claims.length, 0)
      assert.equal(launchOptions.length, 1)
    },
  },
  network: {
    sdk: { mode: "silent" },
    claim({ request, response }) {
      request.socket.destroy()
      return "handled"
    },
    rejected({ error, claims, launchOptions }) {
      assert.match(error.message, /^(?:每日积分领取请求失败|阿里云验证码领取请求失败)/)
      assert.ok(claims.length <= 2)
      assert.equal(launchOptions.length, 1)
    },
  },
  abort: {
    sdk: { mode: "silent", abort: true },
    rejected({ error, claims, launchOptions }) {
      assert.equal(error.code, "CAPTCHA_REQUEST_ERROR")
      assert.equal(claims.length, 0)
      assert.equal(launchOptions.length, 1)
    },
  },
  "manual-success": {
    manualFallback: true,
    sdk: { mode: "silent" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async assert({ result, claims, prepares, launchOptions, contextOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(result.captchaRejected, undefined)
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 2)
      assert.equal(launchOptions[0].headless, true)
      assert.equal(launchOptions[1].headless, false)
      assert.ok(launchOptions[1].args.includes("--window-size=480,760"))
      assert.deepEqual(contextOptions.at(-1).viewport, { width: 420, height: 640 })
    },
  },
  "manual-retry": {
    manualFallback: true,
    sdk: { mode: "silent" },
    claim({ number }) {
      return { payload: number <= 2 ? captchaRejected : claimed }
    },
    async during(context) { await clickManualRetry(context, 2) },
    async assert({ result, claims, prepares, browsers, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 3)
      assert.equal(browsers.length, 2)
      assert.equal(launchOptions.length, 2)
      assert.equal(launchOptions[1].headless, false)
      assert.equal(claims[1].claim_token, claims[2].claim_token)
    },
  },
  "manual-only-retry": {
    manualOnly: true,
    sdk: { mode: "silent" },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async during(context) { await clickManualRetry(context, 1) },
    async assert({ result, claims, prepares, browsers, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 2)
      assert.equal(browsers.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(launchOptions[0].headless, false)
      assert.equal(claims[0].claim_token, claims[1].claim_token)
    },
  },
  "manual-only-expired-limit": {
    manualOnly: true,
    sdk: { mode: "silent" },
    claim() { return { payload: { code: 1000207, message: "claim token expired" } } },
    rejected({ error, claims, prepares, launchOptions }) {
      assert.equal(error.code, 1000207)
      assert.equal(error.captchaRejected, undefined)
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 1)
    },
  },
  "manual-startup-retry": {
    manualOnly: true,
    cookieFailures: 1,
    sdk: { mode: "silent" },
    async assert({ result, claims, prepares, browsers, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(browsers.length, 2)
      assert.equal(launchOptions.length, 2)
      assert.ok(launchOptions.every((options) => options.headless === false))
    },
  },
  "manual-closed": {
    manualFallback: true,
    sdk: { mode: "silent", manualClose: true },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async during(context) { await clickManualRetry(context, 2) },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 2)
    },
  },
  "manual-sdk-retry": {
    manualFallback: true,
    sdk: { mode: "silent", manualErrorOnce: true },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async during(context) { await clickManualRetry(context, 2) },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 3)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 2)
    },
  },
  "manual-prepare-retry": {
    manualFallback: true,
    sdk: { mode: "silent", manualErrorOnce: true },
    prepare({ number }) {
      if (number === 3) return { status: 500, payload: { code: 1000202, message: "fixture prepare failure" } }
    },
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    async during(context) {
      await clickManualRetry(context, 2)
      await clickManualRetry(context, 2)
    },
    async assert({ result, claims, prepares, launchOptions }) {
      assert.equal(result.outcome, "claimed")
      assert.equal(prepares.length, 4)
      assert.equal(claims.length, 2)
      assert.equal(launchOptions.length, 2)
    },
  },
  "manual-timeout": {
    manualFallback: true,
    sdk: { mode: "silent", manualNoResponse: true },
    manualTimeoutMs: 50,
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    rejected({ error, claims, prepares, launchOptions }) {
      assert.equal(error.code, "CAPTCHA_NO_RESPONSE")
      assert.equal(error.captchaRejected, undefined)
      assert.equal(prepares.length, 2)
      assert.equal(claims.length, 1)
      assert.equal(launchOptions.length, 2)
    },
  },
  "manual-disabled": {
    sdk: { mode: "silent" },
    manualFallback: false,
    claim({ number }) {
      return { payload: number === 1 ? captchaRejected : claimed }
    },
    rejected({ error, claims, prepares, launchOptions }) {
      assert.equal(error.code, 1000201)
      assert.equal(error.captchaRejected, undefined)
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(launchOptions.length, 1)
    },
  },
  "manual-default-off": {
    sdk: { mode: "silent" },
    claim() { return { payload: captchaRejected } },
    rejected({ error, claims, prepares, launchOptions }) {
      assert.equal(error.code, 1000201)
      assert.equal(error.captchaRejected, undefined)
      assert.equal(prepares.length, 1)
      assert.equal(claims.length, 1)
      assert.equal(launchOptions.length, 1)
      assert.equal(launchOptions[0].headless, true)
    },
  },
}

async function main() {
  const name = process.argv[2]
  if (name) {
    const scenario = scenarios[name]
    assert.ok(scenario, `未知场景 ${name}`)
    const result = await runScenario(name, scenario)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  const results = []
  for (const scenarioName of Object.keys(scenarios)) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), scenarioName], {
      cwd: directory,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 90_000)
    const exitCode = await new Promise((resolveExit) => child.once("exit", resolveExit))
    clearTimeout(timer)
    assert.equal(timedOut, false, `${scenarioName} timed out`)
    assert.equal(exitCode, 0, `${scenarioName}: ${stdout}\n${stderr}`)
    results.push(JSON.parse(stdout.trim().split(/\r?\n/).at(-1)))
    process.stdout.write(`${JSON.stringify(results.at(-1))}\n`)
  }
  process.stdout.write(`Browser smoke: ${results.length} passed, 0 failed\n`)
}

await main()
