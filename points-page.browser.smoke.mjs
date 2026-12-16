import assert from "node:assert/strict"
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
const now = Date.now()
writeFileSync(historyFile, JSON.stringify({
  "raccoon|demo": Array.from({ length: 4 }, (_, index) => ({ at: new Date(now - (3 - index) * 86_400_000).toISOString(), amount: 1000 - index * 100 })),
}))
let service
let host
let browser
const errors = []
const policy = "sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; frame-src 'none'; frame-ancestors 'self'"
const contentTypes = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8" }
try {
  service = await startPointsPage({ port: 0, file: historyFile })
  const servicePort = service.address().port
  writePointsPanelSnapshot(historyFile, join(directory, "trend.js"))
  host = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1")
    if (url.pathname === "/_magpie/bridge.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Security-Policy": policy })
      response.end(`globalThis.magpie={ready:Promise.resolve(),service:"http://127.0.0.1:${servicePort}/",visible:true,options:{get:async()=>({})},onVisibility(){}};`)
      return
    }
    if (url.pathname === "/favicon.ico") { response.writeHead(204).end(); return }
    const file = join(directory, url.pathname.replace(/^\//, ""))
    try {
      const body = readFileSync(file)
      response.writeHead(200, { "Content-Type": contentTypes[file.slice(file.lastIndexOf("."))] || "application/octet-stream", "Content-Security-Policy": policy, "Cache-Control": "no-store" })
      response.end(body)
    } catch { response.writeHead(404).end() }
  })
  await new Promise((resolve, reject) => { host.once("error", reject); host.listen(0, "127.0.0.1", resolve) })
  browser = await chromium.launch({ headless: true, channel: defaultBrowserChannel() })
  const page = await browser.newPage()
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("response", (response) => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`) })
  page.on("console", (message) => { if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) errors.push(message.text()) })
  const base = `http://127.0.0.1:${host.address().port}`
  await page.goto(`${base}/points.html`)
  await page.waitForURL(`http://127.0.0.1:${servicePort}/`)
  await page.locator('svg[aria-label="积分余额趋势"] path.actual').waitFor()
  assert.equal(await page.locator(".balance").textContent(), "700 积分")
  assert.match(await page.locator(".legend").textContent(), /约每天 100 积分/)
  assert.match(await page.locator('[data-chart-window="day"]').textContent(), /消耗 100 积分 · 占期初 12.5%/)
  assert.match(await page.locator('[data-chart-window="week"]').textContent(), /消耗 300 积分 · 占期初 30%/)
  const path = await page.locator("path.actual").getAttribute("d")
  assert.ok(path && !/NaN|Infinity/.test(path))
  await page.goto(`${base}/panel.html`)
  await page.locator('svg[aria-label="积分余额趋势"] path.actual').waitFor()
  assert.equal(await page.locator("#app > .row:first-child strong").textContent(), "700 积分")
  assert.match(await page.locator("#app").textContent(), /约每天 100 积分/)
  assert.match(await page.locator('[data-window="day"]').textContent(), /100 积分 · 占期初 12.5%/)
  assert.match(await page.locator('[data-window="week"]').textContent(), /300 积分 · 占期初 30%/)
  assert.equal(await page.locator('[data-window="day"] + .coverage').count(), 0)
  assert.match(await page.locator('[data-window="week"] + .coverage').textContent(), /当前实际覆盖 72 小时/)
  assert.ok(await page.evaluate(() => document.documentElement.getBoundingClientRect().height > 100))
  assert.deepEqual(errors, [])
  console.log("points page CSP smoke: 2/2 passed (chart and usage panel)")
} finally {
  await browser?.close()
  if (host) await new Promise((resolve) => host.close(resolve))
  if (service) await new Promise((resolve) => service.close(resolve))
  writeFileSync(join(directory, "trend.js"), "globalThis.__raccoonTrend={accounts:0,accountNames:[],points:[]};\n")
  rmSync(temp, { recursive: true, force: true })
}
