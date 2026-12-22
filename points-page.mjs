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
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
}

export async function startPointsPage({ port, file, hostFile = "", host = "127.0.0.1", overview = () => ({}), handoverMs = 120_000, onStatus = () => {}, signal } = {}) {
  const read = createBalanceTrendReader(file, { hostFile })
  const respond = (request, activePort) => {
    const url = new URL(request.url || "/", "http://127.0.0.1")
    const origin = request.headers.get("origin")
    if (request.headers.get("host") !== `${host}:${activePort}` || origin && origin !== "null" || !["GET", "HEAD"].includes(request.method || "")) {
      return new Response(null, { status: 403 })
    }
    if (url.pathname === "/api/trend" || url.pathname === "/trend.json") {
      const account = String(url.searchParams.get("account") || "").slice(0, 256)
      return Response.json({ ...read({ account }), ...overview({ account }) }, { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } })
    }
    if (url.pathname === "/trend.js") {
      const account = String(url.searchParams.get("account") || "").slice(0, 256)
      const trend = JSON.stringify({ ...read({ account }), ...overview({ account }) }).replace(/</g, "\\u003c")
      return new Response(request.method === "HEAD" ? null : `globalThis.__raccoonTrend=${trend};\n`, { headers: { ...pageHeaders, "Content-Type": "text/javascript; charset=utf-8" } })
    }
    if (url.pathname === "/chart.js") {
      return new Response(request.method === "HEAD" ? null : readFileSync(new URL("./ui/chart.js", import.meta.url)), { headers: { ...pageHeaders, "Content-Type": "text/javascript; charset=utf-8" } })
    }
    if (url.pathname === "/chart.css") {
      return new Response(request.method === "HEAD" ? null : readFileSync(new URL("./ui/chart.css", import.meta.url)), { headers: { ...pageHeaders, "Content-Type": "text/css; charset=utf-8" } })
    }
    if (url.pathname !== "/") {
      return new Response(null, { status: 404 })
    }
    return new Response(request.method === "HEAD" ? null : readFileSync(new URL("./ui/chart.html", import.meta.url)), { headers: pageHeaders })
  }
  const addressInUse = (error) => error?.code === "EADDRINUSE"
  const deadline = Date.now() + Math.max(0, handoverMs)
  let waiting = false
  let stopped = signal?.aborted === true
  let cancelWait
  let closeActive
  let stopServer
  const stopError = () => Object.assign(new Error("积分趋势服务已关闭"), { code: "ABORT_ERR" })
  const onAbort = () => {
    stopped = true
    cancelWait?.()
    void stopServer?.()
  }
  const wait = (milliseconds) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cancelWait = null; resolve() }, milliseconds)
    cancelWait = () => { clearTimeout(timer); reject(stopError()) }
  })
  if (!stopped) signal?.addEventListener("abort", onAbort, { once: true })
  const waitForHandover = () => {
    if (!waiting) onStatus({ state: "waiting", port })
    waiting = true
  }
  const ready = (server) => {
    if (waiting) onStatus({ state: "ready", port: server.address().port })
    return server
  }
  while (process.versions?.bun) {
    if (stopped) throw stopError()
    try {
      const native = Bun.serve({ hostname: host, port, fetch: (request) => respond(request, native.port) })
      if (stopped) { native.stop(true); throw stopError() }
      stopServer = () => {
        closeActive ??= Promise.resolve().then(() => native.stop(true))
        return closeActive
      }
      const adapter = {
        address: () => ({ address: host, family: "IPv4", port: native.port }),
        async close(callback) {
          signal?.removeEventListener("abort", onAbort)
          try {
            await stopServer()
          } finally { callback?.() }
        },
        on() { return adapter },
      }
      return ready(adapter)
    } catch (error) {
      if (!addressInUse(error) || Date.now() >= deadline) throw error
      waitForHandover()
      await wait(250)
    }
  }
  if (stopped) throw stopError()
  const server = createServer(async (request, response) => {
    try {
      const origin = `http://${request.headers.host || `${host}:${server.address()?.port}`}`
      const outgoing = await respond(new Request(new URL(request.url || "/", origin), { method: request.method, headers: request.headers }), server.address()?.port)
      response.writeHead(outgoing.status, Object.fromEntries(outgoing.headers))
      response.end(request.method === "HEAD" ? undefined : Buffer.from(await outgoing.arrayBuffer()))
    } catch {
      response.writeHead(500).end()
    }
  })
  stopServer = () => {
    server.close()
    server.closeAllConnections?.()
  }
  await new Promise((resolve, reject) => {
    let retryTimer
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(retryTimer)
      server.off("error", fail)
      server.off("listening", listening)
      signal?.removeEventListener("abort", abort)
      callback(value)
    }
    const fail = (error) => {
      if (stopped) { finish(reject, stopError()); return }
      if (!addressInUse(error)) {
        finish(reject, error)
        return
      }
      if (Date.now() >= deadline) {
        finish(reject, error)
        return
      }
      waitForHandover()
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => server.listen(port, host), 250)
    }
    const abort = () => {
      clearTimeout(retryTimer)
      stopServer()
      finish(reject, stopError())
    }
    signal?.addEventListener("abort", abort, { once: true })
    const listening = () => {
      if (stopped) { server.close(); finish(reject, stopError()); return }
      finish(resolve)
    }
    server.on("error", fail)
    server.once("listening", listening)
    if (stopped) abort()
    if (settled) return
    server.listen(port, host)
  })
  server.on("error", () => {})
  return ready({
    on: server.on.bind(server),
    address: server.address.bind(server),
    async close(callback) {
      signal?.removeEventListener("abort", onAbort)
      try {
        closeActive ??= new Promise((resolve) => {
          const timer = setTimeout(resolve, 2_000)
          timer.unref?.()
          if (!server.listening) { clearTimeout(timer); resolve(); return }
          server.close(() => { clearTimeout(timer); resolve() })
          server.closeAllConnections?.()
        })
        await closeActive
      } finally { callback?.() }
    },
  })
}

export function writePointsPanelSnapshot(historyFile, output = fileURLToPath(new URL("./ui/trend.js", import.meta.url)), hostFile = "", overview = () => ({})) {
  try {
    const trend = { ...createBalanceTrendReader(historyFile, { hostFile })(), ...overview() }
    mkdirSync(dirname(output), { recursive: true })
    const temporary = join(dirname(output), `.trend-${process.pid}.js.tmp`)
    writeFileSync(temporary, `globalThis.__raccoonTrend=${JSON.stringify(trend).replace(/</g, "\\u003c")};\n`)
    renameSync(temporary, output)
    return true
  } catch {
    return false
  }
}
