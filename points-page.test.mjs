import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startPointsPage, writePointsPanelSnapshot } from "./points-page.mjs"

test("the loopback trend service serves points and refuses foreign origins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-page-"))
  let server
  try {
    const file = join(dir, "balance-history.json")
    const now = Date.now()
    writeFileSync(file, JSON.stringify({ "raccoon|demo": [{ at: new Date(now - 86_400_000).toISOString(), amount: 100 }, { at: new Date(now).toISOString(), amount: 80 }] }))
    server = await startPointsPage({ port: 0, file })
    const base = `http://127.0.0.1:${server.address().port}`
    const root = await fetch(`${base}/`)
    expect(root.status).toBe(200)
    expect(root.headers.get("content-security-policy")).toContain("frame-ancestors * wails:")
    expect(root.headers.get("content-security-policy")).toContain("script-src 'self'")
    expect(root.headers.get("content-security-policy")).toContain("connect-src 'none'")
    expect(await root.text()).toContain('src="chart.js"')
    const chart = await fetch(`${base}/chart.js`)
    expect(chart.headers.get("content-type")).toContain("text/javascript")
    expect(await chart.text()).not.toContain("fetch(")
    const trend = await fetch(`${base}/api/trend`)
    expect((await trend.json()).points.at(-1).amount).toBe(80)
    const script = await fetch(`${base}/trend.js`)
    expect(script.headers.get("content-type")).toContain("text/javascript")
    const body = await script.text()
    expect(body.startsWith("globalThis.__raccoonTrend=")).toBe(true)
    expect(JSON.parse(body.slice("globalThis.__raccoonTrend=".length).trim().replace(/;$/, "")).points.at(-1).amount).toBe(80)
    expect((await fetch(`${base}/api/trend`, { headers: { Origin: "https://example.invalid" } })).status).toBe(403)
    expect((await fetch(`${base}/trend.js`, { headers: { Origin: "https://example.invalid" } })).status).toBe(403)
  } finally {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the usage panel snapshot contains trend points and no account credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-snapshot-"))
  try {
    const file = join(dir, "balance-history.json")
    const output = join(dir, "trend.js")
    const now = Date.now()
    writeFileSync(file, JSON.stringify({ "raccoon|demo": [{ at: new Date(now - 86_400_000).toISOString(), amount: 100 }, { at: new Date(now).toISOString(), amount: 80 }] }))
    expect(writePointsPanelSnapshot(file, output)).toBe(true)
    const snapshot = readFileSync(output, "utf8")
    expect(snapshot.startsWith("globalThis.__raccoonTrend=")).toBe(true)
    expect(JSON.parse(snapshot.slice("globalThis.__raccoonTrend=".length).trim().replace(/;$/, "")).points).toHaveLength(2)
    expect(snapshot).not.toContain("access")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
