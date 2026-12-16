import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import net from "node:net"
import {
  accountProxy,
  accountSessionId,
  normalizeProxyConfig,
  playwrightProxy,
  proxyFetch,
  publicProxyInfo,
  resetProxyAgents,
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
  resetProxyAgents()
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

withProxyAgent("SOCKS5 carries a real local request without direct fallback", async () => {
  const target = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ path: request.url }))
  })
  const targetPort = await listen(target)
  const sockets = new Set()
  const socks = net.createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.once("data", (greeting) => {
      expect(greeting[0]).toBe(5)
      socket.write(Buffer.from([5, 0]))
      socket.once("data", (request) => {
        expect(request[0]).toBe(5)
        expect(request[1]).toBe(1)
        const port = request.readUInt16BE(request.length - 2)
        let host
        if (request[3] === 1) host = [...request.subarray(4, 8)].join(".")
        else if (request[3] === 3) host = request.subarray(5, 5 + request[4]).toString()
        else {
          socket.end()
          return
        }
        const upstream = net.createConnection({ host, port }, () => {
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          socket.pipe(upstream).pipe(socket)
        })
        upstream.once("error", () => socket.destroy())
      })
    })
  })
  const socksPort = await listen(socks)
  try {
    const response = await proxyFetch(`http://127.0.0.1:${targetPort}/through-socks`, {}, `socks5://127.0.0.1:${socksPort}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ path: "/through-socks" })
  } finally {
    for (const socket of sockets) socket.destroy()
  }
})
