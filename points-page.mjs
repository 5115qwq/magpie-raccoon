import { createServer } from "node:http"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createBalanceTrendReader } from "./points-trend.mjs"

const pageHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'self' data:; frame-ancestors * wails:; base-uri 'none'; form-action 'none'",
}

export async function startPointsPage({ port, file, hostFile = "", host = "127.0.0.1" } = {}) {
  const read = createBalanceTrendReader(file, { hostFile })
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1")
    const origin = request.headers.origin
    if (request.headers.host !== `${host}:${server.address()?.port}` || origin && origin !== "null" || !["GET", "HEAD"].includes(request.method || "")) {
      response.writeHead(403).end()
      return
    }
    if (url.pathname === "/api/trend" || url.pathname === "/trend.json") {
      const account = String(url.searchParams.get("account") || "").slice(0, 256)
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      response.end(request.method === "HEAD" ? undefined : JSON.stringify(read({ account })))
      return
    }
    if (url.pathname === "/trend.js") {
      const account = String(url.searchParams.get("account") || "").slice(0, 256)
      const trend = JSON.stringify(read({ account })).replace(/</g, "\\u003c")
      response.writeHead(200, { ...pageHeaders, "Content-Type": "text/javascript; charset=utf-8" })
      response.end(request.method === "HEAD" ? undefined : `globalThis.__raccoonTrend=${trend};\n`)
      return
    }
    if (url.pathname === "/chart.js") {
      response.writeHead(200, { ...pageHeaders, "Content-Type": "text/javascript; charset=utf-8" })
      response.end(request.method === "HEAD" ? undefined : readFileSync(new URL("./ui/chart.js", import.meta.url)))
      return
    }
    if (url.pathname !== "/") {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, pageHeaders)
    response.end(request.method === "HEAD" ? undefined : readFileSync(new URL("./ui/chart.html", import.meta.url)))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })
  return server
}

export function writePointsPanelSnapshot(historyFile, output = fileURLToPath(new URL("./ui/trend.js", import.meta.url)), hostFile = "") {
  try {
    const trend = createBalanceTrendReader(historyFile, { hostFile })()
    mkdirSync(dirname(output), { recursive: true })
    const temporary = join(dirname(output), `.trend-${process.pid}.js.tmp`)
    writeFileSync(temporary, `globalThis.__raccoonTrend=${JSON.stringify(trend).replace(/</g, "\\u003c")};\n`)
    renameSync(temporary, output)
    return true
  } catch {
    return false
  }
}
