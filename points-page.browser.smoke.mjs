import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { defaultBrowserChannel } from "./claim-worker.mjs"
import { startPointsPage, writePointsPanelSnapshot } from "./points-page.mjs"

const directory = fileURLToPath(new URL("./ui/", import.meta.url))
const temp = mkdtempSync(join(tmpdir(), "raccoon-page-browser-"))
const historyFile = join(temp, "raccoon-points-history.json")
const statsFile = join(temp, "raccoon-daily-stats.json")
const { recordDailyStats } = await import("./daily-stats.mjs")
const { dailyBillSnapshot, readCheckinSummary, resolveAccountUid } = await import("./points-dashboard.mjs")
const now = Date.now()
writeFileSync(historyFile, JSON.stringify({
  "raccoon|demo": Array.from({ length: 4 }, (_, index) => ({ at: new Date(now - (3 - index) * 86_400_000).toISOString(), amount: 1000 - index * 100 })),
  "raccoon|other": Array.from({ length: 4 }, (_, index) => ({ at: new Date(now - (3 - index) * 86_400_000).toISOString(), amount: 500 - index * 50 })),
}))
await recordDailyStats(statsFile, { uid: "demo" }, { now, complete: true, items: [
  { bill_id: "day-1", created_at: new Date(now - 86_400_000).toISOString(), points: -12.5 },
  { bill_id: "today-1", created_at: new Date(now - 3600_000).toISOString(), points: -25.25 },
  { bill_id: "today-grant", created_at: new Date(now - 3600_000).toISOString(), points: 300, biz_type: "daily_grant" },
] })
const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
const authFile = join(temp, "plugin-auth.json"), checkinFile = join(temp, "plugin-checkin.json"), settingsFile = join(temp, "settings.json")
writeFileSync(authFile, JSON.stringify({ raccoon: { uid: "demo", access: "fixture-secret", cardName: "138****8000" }, "raccoon#other": { uid: "other", access: "fixture-secret2" } }))
writeFileSync(checkinFile, JSON.stringify({ "raccoon|raccoon": { day: today, outcome: "claimed", at: new Date(now).toISOString() }, "raccoon|raccoon#other": { day: today, outcome: "failed", until: new Date(now + 1800_000).toISOString() } }))
writeFileSync(settingsFile, JSON.stringify({ pluginCheckins: { raccoon: true }, checkinOff: [] }))
const overview = ({ account = "", now: readNow = Date.now() } = {}) => ({ now: new Date(readNow).toISOString(), ...dailyBillSnapshot(statsFile, { account: resolveAccountUid(authFile, account), now: readNow }), checkin: readCheckinSummary({ authFile, checkinFile, settingsFile, account: resolveAccountUid(authFile, account), now: readNow }), autoClaim: true })
let service
let host
let browser
const errors = []
const policy = "sandbox allow-scripts; default-src 'none'; script-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'none'; frame-src 'none'; frame-ancestors 'self'"
const contentTypes = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" }
function inlinePage(html, servicePort) {
  const scripts = []
  const hashes = []
  let output = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*"([^"]+)"([^>]*)>\s*<\/script\s*>/g, (tag, before, ref, after) => {
    if (ref.includes("/") && ref !== "_magpie/bridge.js") return tag
    const source = ref === "_magpie/bridge.js"
      ? `globalThis.__magpieInlined=1;globalThis.__testOptions={port:${servicePort},custom:"kept"};globalThis.magpie={ready:Promise.resolve(),service:"http://127.0.0.1:${servicePort}/",visible:true,options:{get:async()=>globalThis.__testOptions,set:async(next)=>{globalThis.__testOptions=next}},onVisibility(){}};`
      : readFileSync(join(directory, ref), "utf8")
    const content = sourceBufferToHtmlScript(source)
    hashes.push(`'sha256-${createHash("sha256").update(content).digest("base64")}'`)
    const script = `<script>${content}</script>`
    if (/\bdefer\b/.test(before + after)) { scripts.push(script); return "" }
    return script
  })
  output = output.replace(/<link\b[^>]*\brel="stylesheet"[^>]*>/g, (tag) => {
    const ref = tag.match(/\bhref="([^"]+)"/)?.[1]
    return ref ? `<style>${readFileSync(join(directory, ref), "utf8")}</style>` : tag
  })
  return { document: output.replace("</body>", `${scripts.join("\n")}\n</body>`), hashes }
}
function sourceBufferToHtmlScript(source) {
  return `${source.replaceAll("\r\n", "\n").replaceAll("\r", "\n")}\n`
}
try {
  service = await startPointsPage({ port: 0, file: historyFile, overview })
  const servicePort = service.address().port
  writePointsPanelSnapshot(historyFile, join(directory, "trend.js"), "", overview)
  host = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1")
    if (url.pathname === "/_magpie/bridge.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Security-Policy": policy })
      response.end(`globalThis.__testOptions={port:${servicePort},custom:"kept"};globalThis.magpie={ready:Promise.resolve(),service:"http://127.0.0.1:${servicePort}/",visible:true,options:{get:async()=>globalThis.__testOptions,set:async(next)=>{globalThis.__testOptions=next}},onVisibility(){}};`)
      return
    }
    if (url.pathname === "/favicon.ico") { response.writeHead(204).end(); return }
    if (url.pathname === "/trend.js" && url.search) {
      const snapshot = await fetch(`http://127.0.0.1:${servicePort}/trend.js${url.search}`)
      response.writeHead(snapshot.status, { "Content-Type": "text/javascript; charset=utf-8", "Content-Security-Policy": policy })
      response.end(await snapshot.text())
      return
    }
    const file = join(directory, url.pathname.replace(/^\//, ""))
    try {
      const inlined = file.endsWith(".html") ? inlinePage(readFileSync(file, "utf8"), servicePort) : null
      const body = inlined?.document ?? readFileSync(file)
      const csp = inlined ? `${policy.replace("script-src 'self' data:;", "")}; script-src 'self' data: ${inlined.hashes.join(" ")}` : policy
      response.writeHead(200, { "Content-Type": contentTypes[file.slice(file.lastIndexOf("."))] || "application/octet-stream", "Content-Security-Policy": csp, "Cache-Control": "no-store" })
      response.end(body)
    } catch (error) { console.error(error); response.writeHead(500).end() }
  })
  await new Promise((resolve, reject) => { host.once("error", reject); host.listen(0, "127.0.0.1", resolve) })
  browser = await chromium.launch({ headless: true, channel: defaultBrowserChannel() })
  const page = await browser.newPage()
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("response", (response) => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`) })
  page.on("console", (message) => { if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) errors.push(message.text()) })
  const base = `http://127.0.0.1:${host.address().port}`
  const initial = inlinePage(readFileSync(join(directory, "points.html"), "utf8"), servicePort)
  const expected = initial.document.match(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/g) || []
  for (const tag of expected) {
    const source = tag.replace(/^<script\b[^>]*>/, "").replace(/<\/script\s*>$/, "")
    const hash = `'sha256-${createHash("sha256").update(source).digest("base64")}'`
    if (!initial.hashes.includes(hash)) throw new Error("the host fixture did not hash the exact inline script")
  }
  await page.goto(`${base}/points.html`)
  const trend = page.locator("#trend-wrap")
  await trend.locator('svg[aria-label="积分余额趋势"] path.actual').waitFor()
  assert.equal(await trend.locator(".metric-value").first().textContent(), "1,050 积分")
  assert.match(await trend.locator(".metrics").textContent(), /今日签到1 \/ 2/)
  assert.match(await trend.locator(".metrics").textContent(), /今日真实消耗25.25 积分/)
  assert.match(await trend.locator(".metrics").textContent(), /近 7 天消耗37.75 积分/)
  assert.equal(await trend.locator("svg.daily-chart rect.spend-bar").count(), 30)
  assert.equal(await trend.locator("svg.daily-chart circle.grant-dot").count(), 1)
  assert.match(await trend.locator(".balance-estimates").textContent(), /占期初 12.5% · 2\/2 个账号/)
  assert.match(await trend.locator(".balance-estimates").textContent(), /占期初 30% · 2\/2 个账号/)
  assert.equal(await trend.locator("table.checkins tbody tr").count(), 2)
  assert.match(await trend.locator("table.checkins").textContent(), /138\*\*\*\*8000/)
  assert.doesNotMatch(await trend.locator("table.checkins").textContent(), /synthetic/)
  await trend.getByRole("combobox", { name: "账号筛选" }).selectOption("demo")
  await trend.locator(".metrics").filter({ hasText: "1 / 1" }).waitFor()
  assert.equal(await trend.locator(".metric-value").first().textContent(), "700 积分")
  assert.equal(await trend.locator("table.checkins tbody tr").count(), 1)
  await trend.getByRole("combobox", { name: "账号筛选" }).selectOption("")
  await trend.locator(".metrics").filter({ hasText: "1 / 2" }).waitFor()
  const path = await trend.locator("path.actual").getAttribute("d")
  assert.ok(path && !/NaN|Infinity/.test(path))
  await page.locator("summary").click()
  await page.locator("#proxy-mode").selectOption("http")
  await page.locator("#proxy-host").fill("proxy.fixture")
  await page.locator("#proxy-port").fill("3010")
  await page.locator("#proxy-username").fill("fixture-user")
  await page.locator("#proxy-password").fill("fixture-cliproxy-password")
  await page.locator("#proxy-region").fill("US_SG")
  await page.locator("#proxy-minutes").fill("120")
  await page.locator("#proxy-save").click()
  await page.waitForFunction(() => document.querySelector("#save-status")?.classList.contains("ok") || document.querySelector("#save-status")?.classList.contains("error"))
  assert.equal(await page.locator("#save-status").getAttribute("class"), "ok")
  const saved = await page.evaluate(() => globalThis.__testOptions)
  assert.equal(saved.custom, "kept")
  assert.equal(saved.port, servicePort)
  assert.equal(saved.proxy.mode, "http")
  assert.equal(saved.proxy.region, "US_SG")
  assert.equal(saved.proxy.stickyMinutes, 120)
  assert.match(saved.proxy.sessionSeed, /^[0-9a-f]{32}$/)
  assert.equal(await page.locator("#proxy-password").inputValue(), "")
  assert.equal(await page.locator("body").textContent().then((text) => text.includes(saved.proxy.password)), false)
  assert.equal(await page.locator("body").textContent().then((text) => text.includes(saved.proxy.sessionSeed)), false)
  assert.equal(await page.locator("iframe").count(), 0)
  await page.locator("#proxy-save").click()
  await page.waitForFunction(() => document.querySelector("#save-status")?.classList.contains("ok"))
  const savedAgain = await page.evaluate(() => globalThis.__testOptions)
  assert.equal(savedAgain.proxy.password, saved.proxy.password)
  assert.equal(savedAgain.proxy.sessionSeed, saved.proxy.sessionSeed)
  await page.goto(`${base}/points.html`)
  await trend.locator('svg[aria-label="积分余额趋势"] path.actual').waitFor()
  assert.equal(await trend.locator(".metric-value").first().textContent(), "1,050 积分")
  await page.goto(`${base}/panel.html`)
  await page.locator('svg[aria-label="积分余额趋势"] path.actual').waitFor()
  assert.equal(await page.locator("#app > .checkin-summary + .row strong").textContent(), "1,050 积分")
  assert.match(await page.locator("#app").textContent(), /约每天 150 积分/)
  assert.match(await page.locator("#app").textContent(), /今日签到1 \/ 2 已到账/)
  assert.match(await page.locator('[data-window="day"]').textContent(), /150 积分 · 占期初 12.5%/)
  assert.match(await page.locator('[data-window="week"]').textContent(), /450 积分 · 占期初 30%/)
  assert.equal(await page.locator('[data-window="day"] + .coverage').count(), 0)
  assert.match(await page.locator('[data-window="week"] + .coverage').textContent(), /当前实际覆盖 72 小时/)
  assert.ok(await page.evaluate(() => document.documentElement.getBoundingClientRect().height > 100))
  if (process.env.RACCOON_PAGE_SCREENSHOT) {
    await page.goto(`${base}/points.html`)
    await trend.locator("svg.daily-chart").waitFor()
    await page.waitForTimeout(1200)
    await page.screenshot({ path: process.env.RACCOON_PAGE_SCREENSHOT, fullPage: true })
  }
  assert.deepEqual(errors, [])
  console.log("points page CSP smoke: 3/3 passed (inline dashboard, Cliproxy settings and usage panel)")
} catch (error) {
  console.error(JSON.stringify({ browserErrors: errors }))
  throw error
} finally {
  await browser?.close()
  if (host) await new Promise((resolve) => host.close(resolve))
  if (service) await service.close()
  writeFileSync(join(directory, "trend.js"), "globalThis.__raccoonTrend={accounts:0,accountNames:[],points:[]};\n")
  rmSync(temp, { recursive: true, force: true })
}
