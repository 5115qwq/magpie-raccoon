import { afterEach, expect, test } from "bun:test"
import { createServer, request as httpRequest } from "node:http"
import net from "node:net"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createTlsServer } from "node:tls"
import {
  accountProxy,
  accountSessionId,
  normalizeProxyConfig,
  playwrightProxy,
  proxyFetch,
  publicProxyInfo,
  resetProxyAgents,
  startBrowserProxyRelay,
} from "./account-proxy.mjs"

const SETTINGS = {
  proxy: {
    mode: "http",
    host: "proxy.example",
    port: 3010,
    username: "base_user",
    password: "test-password",
    region: "US_SG",
    stickyMinutes: 5,
    sessionSeed: "0123456789abcdef0123456789abcdef",
  },
}

const servers = []
afterEach(async () => {
  await resetProxyAgents()
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

async function listen(server) {
  servers.push(server)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return server.address().port
}

function proxyConfig(overrides = {}) {
  return { proxy: { ...SETTINGS.proxy, ...overrides } }
}

function authenticatedSocksServer(observed) {
  const sockets = new Set()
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
        observed.username = authentication.subarray(2, 2 + userLength).toString()
        observed.password = authentication.subarray(3 + userLength, 3 + userLength + passwordLength).toString()
        socket.write(Buffer.from([1, 0]))
        socket.once("data", (request) => {
          if (request[0] !== 5 || request[1] !== 1 || ![1, 3].includes(request[3])) {
            socket.destroy()
            return
          }
          const port = request.readUInt16BE(request.length - 2)
          observed.destination = request[3] === 1
            ? [...request.subarray(4, 8)].join(".")
            : request.subarray(5, 5 + request[4]).toString()
          const upstream = net.createConnection({ host: "127.0.0.1", port }, () => {
            socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
            socket.pipe(upstream).pipe(socket)
          })
          upstream.on("error", () => socket.destroy())
        })
      })
    })
  })
  return { server, sockets }
}

test("disabled proxy does not require account identity", () => {
  expect(accountProxy({}, {})).toBeNull()
  expect(normalizeProxyConfig({})).toEqual({ mode: "off" })
})

test("same UID keeps its SID across token renewal and reload", () => {
  const first = accountProxy({ uid: "uid-a", accountId: "same-name", access: "old-token" }, SETTINGS)
  const renewed = accountProxy({ uid: "uid-a", accountId: "same-name", access: "new-token" }, SETTINGS)
  expect(first.sid).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz123456789]{8}$/)
  expect(renewed.sid).toBe(first.sid)
  expect(accountSessionId({ uid: "uid-a" }, SETTINGS)).toBe(first.sid)
})

test("different UIDs with the same display name get different sessions", () => {
  const left = accountProxy({ uid: "uid-a", accountId: "same-name" }, SETTINGS)
  const right = accountProxy({ uid: "uid-b", accountId: "same-name" }, SETTINGS)
  expect(left.sid).not.toBe(right.sid)
  expect(left.username).not.toBe(right.username)
})

test("Cliproxy username and Playwright options carry the same sticky session", () => {
  const proxy = accountProxy({ uid: "uid-a" }, SETTINGS)
  expect(proxy.username).toBe(`base_user-region-US_SG-sid-${proxy.sid}-t-5`)
  expect(proxy.server).toBe("http://proxy.example:3010")
  expect(playwrightProxy(proxy)).toEqual({
    server: "http://proxy.example:3010",
    username: proxy.username,
    password: "test-password",
  })
  expect(proxy.server).not.toContain("base_user")
  expect(proxy.server).not.toContain("test-password")
  expect(publicProxyInfo(proxy)).not.toHaveProperty("username")
  expect(publicProxyInfo(proxy)).not.toHaveProperty("password")
  expect(publicProxyInfo(proxy)).not.toHaveProperty("url")
})

test("SOCKS5 uses the same account SID", () => {
  const httpProxy = accountProxy({ uid: "uid-a" }, SETTINGS)
  const socksProxy = accountProxy({ uid: "uid-a" }, proxyConfig({ mode: "socks5" }))
  expect(socksProxy.sid).toBe(httpProxy.sid)
  expect(socksProxy.server).toBe("socks5://proxy.example:3010")
  expect(socksProxy.url.startsWith("socks5://base_user-region-")).toBe(true)
})

test("configuration rejects invalid ports and sticky durations", () => {
  expect(() => normalizeProxyConfig(proxyConfig({ port: 0 }))).toThrow("端口")
  expect(() => normalizeProxyConfig(proxyConfig({ port: 65536 }))).toThrow("端口")
  expect(() => normalizeProxyConfig(proxyConfig({ stickyMinutes: 0 }))).toThrow("1–120")
  expect(() => normalizeProxyConfig(proxyConfig({ stickyMinutes: 121 }))).toThrow("1–120")
  expect(() => normalizeProxyConfig(proxyConfig({ mode: "direct" }))).toThrow("off、http 或 socks5")
})

test("HTTP proxy is explicit and failures never fall back to direct", async () => {
  const proxy = accountProxy({ uid: "uid-a" }, SETTINGS)
  let calls = 0
  await proxyFetch("https://vendor.example/api", {}, proxy, async (_input, init) => {
    calls++
    expect(init.proxy).toBe(proxy.url)
    return Response.json({ ok: true })
  })
  expect(calls).toBe(1)
  await expect(proxyFetch("https://vendor.example/api", {}, proxy, async () => {
    throw new Error(`connect failed for ${proxy.url}`)
  })).rejects.toThrow("代理请求失败")
  try {
    await proxyFetch("https://vendor.example/api", {}, proxy, async () => {
      throw new Error(`connect failed for ${proxy.url}`)
    })
  } catch (error) {
    expect(error.message).not.toContain(proxy.username)
    expect(error.message).not.toContain(proxy.password)
    expect(error.cause).toBeUndefined()
  }
})

const proxyAgentAvailable = await import("proxy-agent").then(() => true).catch(() => false)
const withProxyAgent = proxyAgentAvailable ? test : test.skip

withProxyAgent("SOCKS5 API requests share the account's authenticated loopback relay", async () => {
  const target = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ path: new URL(request.url, "http://fixture.local").pathname }))
  })
  const targetPort = await listen(target)
  const observed = {}
  const socks = authenticatedSocksServer(observed)
  const socksPort = await listen(socks.server)
  const proxy = accountProxy({ uid: "api-relay-account" }, proxyConfig({
    mode: "socks5",
    host: "127.0.0.1",
    port: socksPort,
  }))
  try {
    for (const path of ["/through-socks", "/through-socks-again"]) {
      const response = await proxyFetch(`http://127.0.0.1:${targetPort}${path}`, {}, proxy)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ path })
    }
    expect(observed.username).toBe(proxy.username)
  } finally {
    for (const socket of socks.sockets) socket.destroy()
  }
})

withProxyAgent("API redirects replay a request body and caller cancellation aborts the socket", async () => {
  let targetPort = 0
  const target = createServer(async (request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(307, { location: `http://127.0.0.1:${targetPort}/settled` })
      response.end()
      return
    }
    if (request.url === "/cancel") {
      request.once("aborted", () => response.destroy())
      request.once("close", () => response.destroy())
      return
    }
    let body = ""
    for await (const chunk of request) body += chunk
    response.end(JSON.stringify({ path: request.url, body }))
  })
  targetPort = await listen(target)
  const observed = {}
  const socks = authenticatedSocksServer(observed)
  const socksPort = await listen(socks.server)
  const proxy = accountProxy({ uid: "redirect-account" }, proxyConfig({ mode: "socks5", host: "127.0.0.1", port: socksPort }))
  try {
    const response = await proxyFetch(`http://127.0.0.1:${targetPort}/redirect`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "decimal-payload",
    }, proxy)
    const settled = await response.json()
    expect(new URL(settled.path, `http://127.0.0.1:${targetPort}`).pathname).toBe("/settled")
    expect(settled.body).toBe("decimal-payload")
    const controller = new AbortController()
    controller.abort()
    const request = proxyFetch(`http://127.0.0.1:${targetPort}/cancel`, { signal: controller.signal }, proxy)
    await expect(request).rejects.toThrow()
  } finally {
    for (const socket of socks.sockets) socket.destroy()
  }
})

withProxyAgent("the browser relay authenticates SOCKS5 HTTP and CONNECT traffic without a direct fallback", async () => {
  const target = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ path: request.url, host: request.headers.host }))
  })
  const targetPort = await listen(target)
  const observed = {}
  const socks = authenticatedSocksServer(observed)
  const socksPort = await listen(socks.server)
  const proxy = accountProxy({ uid: "relay-account" }, proxyConfig({
    mode: "socks5",
    host: "127.0.0.1",
    port: socksPort,
  }))
  const relay = await startBrowserProxyRelay(proxy)
  try {
    assertLoopbackRelay(relay.server)
    const localUrl = new URL(relay.server)
    const httpResult = await new Promise((resolve, reject) => {
      const outgoing = httpRequest({
        host: localUrl.hostname,
        port: Number(localUrl.port),
        method: "GET",
        path: `http://browser.fixture:${targetPort}/through-relay`,
        headers: { host: `browser.fixture:${targetPort}` },
      }, resolve)
      outgoing.once("error", reject)
      outgoing.end()
    })
    expect(observed).toMatchObject({
      username: proxy.username,
      password: proxy.password,
      destination: "browser.fixture",
    })
    expect(httpResult.statusCode).toBe(200)
    let responseText = ""
    for await (const chunk of httpResult) responseText += chunk
    expect(JSON.parse(responseText)).toEqual({ path: "/through-relay", host: `browser.fixture:${targetPort}` })
    const tunnel = await connectThroughRelay(relay.server, `browser.fixture:${targetPort}`)
    tunnel.socket.write("GET /through-connect HTTP/1.1\r\nHost: browser.fixture\r\nConnection: close\r\n\r\n")
    let tunnelText = ""
    for await (const chunk of tunnel.socket) tunnelText += chunk
    expect(tunnelText).toContain("200 OK")
    expect(tunnelText).toContain("/through-connect")
    expect(relay.server).not.toContain(proxy.username)
    expect(relay.server).not.toContain(proxy.password)
  } finally {
    await relay?.close()
    for (const socket of socks.sockets) socket.destroy()
  }
})

withProxyAgent("a failed SOCKS5 CONNECT never opens a direct target connection", async () => {
  let directConnections = 0
  const target = createServer((request, response) => response.end("direct"))
  target.on("connection", () => { directConnections++ })
  const targetPort = await listen(target)
  const socks = net.createServer((socket) => {
    socket.on("error", () => {})
    socket.once("data", () => {
      socket.write(Buffer.from([5, 2]))
      socket.once("data", () => {
        socket.write(Buffer.from([1, 1]))
        socket.end()
      })
    })
  })
  const socksPort = await listen(socks)
  const proxy = accountProxy({ uid: "relay-failure" }, proxyConfig({
    mode: "socks5",
    host: "127.0.0.1",
    port: socksPort,
  }))
  const { spawn } = await import("node:child_process")
  const probe = `import { startBrowserProxyRelay } from ${JSON.stringify(new URL("./account-proxy.mjs", import.meta.url).href)};
    import http from "node:http";
    const proxy = ${JSON.stringify(proxy)};
    const relay = await startBrowserProxyRelay(proxy);
    const url = new URL(relay.server);
    const request = http.request({ host: url.hostname, port: url.port, method: "CONNECT", path: ${JSON.stringify(`blocked.fixture:${targetPort}`)} });
    request.once("connect", (_response, socket) => socket.destroy());
    request.end();
    setTimeout(async () => { await relay.close() }, 100);`
  const child = spawn(process.execPath, ["--input-type=module", "-e", probe], { stdio: "ignore" })
  const exitCode = await new Promise((resolve) => child.once("exit", resolve))
  expect(exitCode).toBe(0)
  expect(directConnections).toBe(0)
})

withProxyAgent("the browser relay authenticates HTTPS CONNECT and releases its listener", async () => {
  const certificateDirectory = mkdtempSync(join(tmpdir(), "raccoon-relay-tls-"))
  const keyFile = join(certificateDirectory, "key.pem")
  const certificateFile = join(certificateDirectory, "certificate.pem")
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=secure.fixture", "-addext", "subjectAltName=DNS:secure.fixture", "-keyout", keyFile, "-out", certificateFile], { stdio: "ignore" })
  const target = createTlsServer({ key: readFileSync(keyFile), cert: readFileSync(certificateFile) }, (socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\ntls-tunnel"))
  })
  const targetPort = await listen(target)
  const observed = {}
  const socks = authenticatedSocksServer(observed)
  const socksPort = await listen(socks.server)
  const proxy = accountProxy({ uid: "relay-https-account" }, proxyConfig({
    mode: "socks5",
    host: "127.0.0.1",
    port: socksPort,
  }))
  const relay = await startBrowserProxyRelay(proxy)
  const { spawn } = await import("node:child_process")
  const probe = `import tls from "node:tls";
    import { startBrowserProxyRelay } from ${JSON.stringify(new URL("./account-proxy.mjs", import.meta.url).href)};
    const relay = await startBrowserProxyRelay(${JSON.stringify(proxy)});
    const url = new URL(relay.server);
    const tunnel = net.connect({ host: url.hostname, port: url.port });
    await new Promise((resolve, reject) => { tunnel.once("connect", resolve); tunnel.once("error", reject) });
    let header = "";
    tunnel.write("CONNECT secure.fixture:${targetPort} HTTP/1.1" + String.fromCharCode(13, 10, 13, 10));
    await new Promise((resolve, reject) => { const onData = (chunk) => { header += chunk; if (header.includes(String.fromCharCode(13, 10, 13, 10))) { tunnel.off("data", onData); resolve() } }; tunnel.on("data", onData); tunnel.once("error", reject) });
    if (!header.startsWith("HTTP/1.1 200")) throw new Error("CONNECT was refused");
    const socket = tls.connect({ socket: tunnel, servername: "secure.fixture", ca: ${JSON.stringify(readFileSync(certificateFile, "utf8"))} });
    socket.write(Buffer.from("GET /tls HTTP/1.1" + String.fromCharCode(13, 10) + "Host: secure.fixture" + String.fromCharCode(13, 10) + "Connection: close" + String.fromCharCode(13, 10, 13, 10)));
    let body = "";
    for await (const chunk of socket) body += chunk;
    if (!body.includes("tls-tunnel")) throw new Error("TLS tunnel did not carry the response");
    await relay.close();
    const opened = await new Promise((resolve) => { const probe = net.connect({ host: url.hostname, port: url.port }); probe.once("connect", () => { probe.destroy(); resolve(true) }); probe.once("error", () => resolve(false)) });
    if (opened) throw new Error("relay listener remained open");`
  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import net from "node:net";${probe}`], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk })
    const exitCode = await new Promise((resolve) => child.once("exit", resolve))
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(observed.username).toBe(proxy.username)
  } finally {
    await relay.close()
    for (const socket of socks.sockets) socket.destroy()
    rmSync(certificateDirectory, { recursive: true, force: true })
  }
}, 20_000)

function assertLoopbackRelay(server) {
  expect(new URL(server).hostname).toBe("127.0.0.1")
  expect(Number(new URL(server).port)).toBeGreaterThan(0)
}

async function connectThroughRelay(server, target) {
  const endpoint = new URL(server)
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: endpoint.hostname, port: Number(endpoint.port) })
    let header = ""
    const onData = (chunk) => {
      header += chunk.toString("latin1")
      if (!header.includes("\r\n\r\n")) return
      socket.off("data", onData)
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(header)?.[1] || 0)
      const response = { statusCode: status }
      if (status !== 200) {
        socket.destroy()
        reject(new Error(String(status)))
        return
      }
      resolve({ socket, response })
    }
    socket.on("data", onData)
    socket.once("error", reject)
    socket.once("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
  })
}
