import { createHash, createHmac } from "node:crypto"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import { Readable } from "node:stream"

const MODES = new Set(["off", "http", "socks5"])
const CLIPROXY_SID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz123456789"
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const SENSITIVE_HEADERS = ["authorization", "cookie", "proxy-authorization"]
const agents = new Map()
const socksRelays = new Map()

function text(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback
}

function environmentConfig(env) {
  const mode = text(env.RACCOON_CLIPROXY_MODE, "off").toLowerCase()
  if (mode === "off" && !env.RACCOON_CLIPROXY_HOST) return null
  return {
    mode,
    host: env.RACCOON_CLIPROXY_HOST,
    port: env.RACCOON_CLIPROXY_PORT,
    username: env.RACCOON_CLIPROXY_USERNAME,
    password: env.RACCOON_CLIPROXY_PASSWORD,
    region: env.RACCOON_CLIPROXY_REGION,
    stickyMinutes: env.RACCOON_CLIPROXY_STICKY_MINUTES,
    sessionSeed: env.RACCOON_CLIPROXY_SESSION_SEED,
  }
}

export function normalizeProxyConfig(options = {}, env = process.env) {
  const source = options?.proxy && typeof options.proxy === "object" && !Array.isArray(options.proxy)
    ? options.proxy
    : environmentConfig(env)
  if (!source) return { mode: "off" }
  const mode = text(source.mode, "off").toLowerCase()
  if (!MODES.has(mode)) throw new Error("代理模式必须是 off、http 或 socks5")
  if (mode === "off") return { mode }

  let host = text(source.host).replace(/^https?:\/\//i, "").replace(/^socks5h?:\/\//i, "")
  if (host.includes("/") || host.includes("@") || /\s/.test(host)) throw new Error("代理主机格式不正确")
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  if (!host || host.length > 253) throw new Error("请填写代理主机")
  const port = Number(source.port ?? 3010)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("代理端口必须是 1–65535 的整数")
  const username = text(source.username)
  if (!username || username.length > 512 || /[\s:@/\\]/.test(username)) throw new Error("请填写有效的 Cliproxy 用户名")
  const password = typeof source.password === "string" ? source.password : ""
  if (!password || password.length > 1024) throw new Error("请填写有效的 Cliproxy 密码")
  const region = text(source.region, "Rand")
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(region)) throw new Error("地区只能包含字母、数字、下划线和连字符")
  const stickyMinutes = Number(source.stickyMinutes ?? 5)
  if (!Number.isInteger(stickyMinutes) || stickyMinutes < 1 || stickyMinutes > 120) {
    throw new Error("Sticky 时长必须是 1–120 分钟的整数")
  }
  const sessionSeed = text(source.sessionSeed)
  if (sessionSeed && (sessionSeed.length < 16 || sessionSeed.length > 128)) {
    throw new Error("会话种子必须是 16–128 个字符")
  }
  return { mode, host, port, username, password, region, stickyMinutes, sessionSeed }
}

function stableAccountKey(account) {
  const uid = text(account?.uid)
  if (uid) return `uid:${uid}`
  const accountId = text(account?.accountId)
  if (accountId) return `account:${accountId}`
  const access = text(account?.access).replace(/^Bearer\s+/i, "")
  if (access) return `token:${createHash("sha256").update(access).digest("hex")}`
  throw new Error("账号缺少稳定标识，无法分配独立代理会话")
}

export function accountSessionId(account, options = {}, env = process.env) {
  const config = normalizeProxyConfig(options, env)
  if (config.mode === "off") return ""
  const key = stableAccountKey(account)
  const seed = config.sessionSeed || `magpie-raccoon:${config.username}@${config.host}:${config.port}`
  const digest = createHmac("sha256", seed).update(key).digest()
  return Array.from(digest.subarray(0, 8), (byte) => CLIPROXY_SID_ALPHABET[byte % CLIPROXY_SID_ALPHABET.length]).join("")
}

export function accountProxy(account, options = {}, env = process.env) {
  const config = normalizeProxyConfig(options, env)
  if (config.mode === "off") return null
  const sid = accountSessionId(account, { proxy: config }, env)
  const username = `${config.username}-region-${config.region}-sid-${sid}-t-${config.stickyMinutes}`
  const protocol = config.mode === "socks5" ? "socks5:" : "http:"
  const host = config.host.includes(":") ? `[${config.host}]` : config.host
  const server = `${protocol}//${host}:${config.port}`
  const url = `${protocol}//${encodeURIComponent(username)}:${encodeURIComponent(config.password)}@${host}:${config.port}`
  return {
    mode: config.mode,
    sid,
    server,
    url,
    username,
    password: config.password,
    region: config.region,
    stickyMinutes: config.stickyMinutes,
  }
}

export function publicProxyInfo(proxy) {
  if (!proxy) return { mode: "off", sid: "" }
  return {
    mode: proxy.mode,
    sid: proxy.sid,
    server: proxy.server,
    region: proxy.region,
    stickyMinutes: proxy.stickyMinutes,
  }
}

export function playwrightProxy(proxy) {
  if (!proxy) return undefined
  return { server: proxy.server, username: proxy.username, password: proxy.password }
}

function browserProxyError(error, proxy) {
  const wrapped = safeProxyError(error, proxy)
  wrapped.message = `签到浏览器代理失败：${wrapped.message}`
  return wrapped
}

export async function startBrowserProxyRelay(proxyValue) {
  const proxy = parsedProxy(proxyValue)
  if (!proxy) return null
  if (proxy.mode !== "socks5") throw new Error("本地签到中继仅用于 SOCKS5 代理")
  let SocksClient
  try {
    ;({ SocksClient } = await import("socks"))
  } catch {
    const error = new Error("签到浏览器缺少 SOCKS5 中继依赖，已停止请求，未回退到直连")
    error.code = "BROWSER_PROXY_RELAY_UNAVAILABLE"
    throw error
  }
  const upstream = new URL(proxy.server)
  const sockets = new Set()
  const tunnels = new Set()
  let closing = false
  let closeResolve
  const closed = new Promise((resolve) => { closeResolve = resolve })
  const track = (socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.on("error", () => {})
    return socket
  }
  const connect = async (host, port) => {
    if (closing) throw new Error("签到浏览器代理中继已关闭")
    const operation = SocksClient.createConnection({
      proxy: {
        host: upstream.hostname.replace(/^\[|\]$/g, ""),
        port: Number(upstream.port || 1080),
        type: 5,
        userId: proxy.username,
        password: proxy.password,
      },
      command: "connect",
      destination: { host, port },
      timeout: 30_000,
    }).then(({ socket }) => track(socket))
    tunnels.add(operation)
    try {
      return await operation
    } finally {
      tunnels.delete(operation)
    }
  }
  const pair = (client, remote) => {
    client.on("error", () => remote.destroy())
    remote.on("error", () => client.destroy())
    client.pipe(remote).pipe(client)
  }
  const proxyConnection = (client, first, connectRequest = false) => {
    void (async () => {
      let remote
      try {
        const separator = first.indexOf("\r\n")
        const line = separator >= 0 ? first.subarray(0, separator).toString("latin1") : ""
        const match = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (https?:\/\/[^\s]+) HTTP\/1\.[01]$/.exec(line)
        if (!match && !connectRequest) {
          client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
          return
        }
        const target = new URL(connectRequest ? "http://relay.invalid" : match[1])
        if (!target.hostname || target.username || target.password) throw new Error("invalid proxy target")
        let host = target.hostname
        let port = Number(target.port || (target.protocol === "https:" ? 443 : 80))
        if (connectRequest) {
          const destination = /^\[([^\]]+)]:(\d+)$|^([^:]+):(\d+)$/.exec(line.split(" ")[1] || "")
          host = destination?.[1] || destination?.[3]
          port = Number(destination?.[2] || destination?.[4])
          if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid tunnel target")
        }
        remote = await connect(host, port)
        if (closing) {
          remote.destroy()
          client.destroy()
          return
        }
        if (connectRequest) client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        else {
          const firstLineEnd = first.indexOf("\r\n")
          const method = line.slice(0, line.indexOf(" "))
          const version = line.slice(line.lastIndexOf(" ") + 1)
          const headerEnd = first.indexOf("\r\n\r\n")
          if (headerEnd < 0) throw new Error("incomplete proxy request headers")
          const headers = first.subarray(firstLineEnd + 2, headerEnd).toString("latin1").split("\r\n")
            .filter((line) => !/^Host:/i.test(line))
          const head = `${method} ${target.pathname}${target.search} ${version}\r\nHost: ${target.host}\r\n${headers.join("\r\n")}\r\n\r\n`
          remote.write(Buffer.concat([Buffer.from(head, "latin1"), first.subarray(headerEnd + 4)]))
        }
        pair(client, remote)
      } catch {
        if (remote) remote.destroy()
        if (!client.destroyed) client.end(`HTTP/1.1 ${connectRequest ? 502 : 400} ${connectRequest ? "Bad Gateway" : "Bad Request"}\r\nConnection: close\r\n\r\n`)
      }
    })()
  }
  const server = net.createServer((client) => {
    track(client)
    const firstChunks = []
    let firstLength = 0
    let connectRequest = false
    const onReadable = () => {
      let chunk
      while ((chunk = client.read()) !== null) {
        firstChunks.push(chunk)
        firstLength += chunk.length
      }
      const first = Buffer.concat(firstChunks, firstLength)
      const line = first.subarray(0, first.indexOf("\r\n")).toString("latin1")
      if (firstLength > 64 * 1024) {
        client.destroy()
        return
      }
      if (firstLength === 0) return
      if (!first.includes("\r\n")) return
      connectRequest = /^CONNECT [^\s]+ HTTP\/1\.[01]$/.test(line)
      if (!connectRequest && !first.includes("\r\n\r\n")) return
      client.off("readable", onReadable)
      client.pause()
      proxyConnection(client, first, connectRequest)
    }
    client.on("readable", onReadable)
    client.once("close", () => client.off("readable", onReadable))
  })
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(browserProxyError(error, proxy))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError)
        resolve()
      })
    })
  } catch (error) {
    for (const socket of sockets) socket.destroy()
    throw error
  }
  server.on("error", () => {})
  const address = server.address()
  return {
    server: `http://127.0.0.1:${address.port}`,
    async close() {
      if (closing) return closed
      closing = true
      const serverClosed = new Promise((resolve) => server.close(resolve))
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections?.()
      await Promise.allSettled([...tunnels])
      for (const socket of sockets) socket.destroy()
      await serverClosed
      closeResolve()
      return closed
    },
  }
}

function parsedProxy(proxy) {
  if (!proxy) return null
  if (typeof proxy === "string") {
    const url = new URL(proxy)
    return {
      mode: url.protocol === "http:" || url.protocol === "https:" ? "http" : "socks5",
      url: proxy,
      server: `${url.protocol}//${url.host}`,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    }
  }
  if (!proxy.url || !proxy.server) throw new Error("代理配置不完整")
  return proxy
}

function safeProxyError(error, proxy) {
  if (error?.name === "AbortError") return error
  let message = String(error?.message ?? error ?? "代理请求失败")
  const secrets = [proxy?.url, proxy?.username, proxy?.password]
  for (const secret of secrets) {
    if (!secret) continue
    for (const value of new Set([String(secret), encodeURIComponent(String(secret))])) {
      if (value) message = message.split(value).join("[redacted]")
    }
  }
  message = message.replace(/(https?|socks5h?):\/\/[^\s/]+@/gi, "$1://[redacted]@")
  const wrapped = new Error(`代理请求失败：${message}`)
  if (error?.code) wrapped.code = error.code
  return wrapped
}

async function proxyAgent(proxy) {
  let ProxyAgent
  try {
    ;({ ProxyAgent } = await import("proxy-agent"))
  } catch {
    const error = new Error("缺少 proxy-agent 依赖，已停止请求，未回退到直连")
    error.code = "PROXY_AGENT_UNAVAILABLE"
    throw error
  }
  if (!agents.has(proxy.url)) {
    const agent = new ProxyAgent({ getProxyForUrl: () => proxy.url })
    agents.set(proxy.url, agent)
    if (agents.size > 256) {
      const oldest = agents.keys().next().value
      agents.get(oldest)?.destroy?.()
      agents.delete(oldest)
    }
  }
  return agents.get(proxy.url)
}

function nodeHeaders(response) {
  const headers = new Headers()
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    headers.append(response.rawHeaders[index], response.rawHeaders[index + 1])
  }
  return headers
}

function redirectedUrl(location, current) {
  const next = new URL(location, current)
  if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error("代理收到不支持的跳转协议")
  return next
}

async function requestOnce(url, request, body, agent) {
  const transport = url.protocol === "https:" ? https : http
  const headers = new Headers(request.headers)
  headers.set("host", url.host)
  if (body && !headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(body.byteLength))
  }
  return await new Promise((resolve, reject) => {
    const outgoing = transport.request(url, {
      method: request.method,
      headers: Object.fromEntries(headers),
      agent,
      signal: request.signal,
    }, resolve)
    outgoing.once("error", reject)
    outgoing.end(body ?? undefined)
  })
}

async function agentFetch(input, init, proxy) {
  const agent = await proxyAgent(proxy)
  let request = new Request(input, init)
  let url = new URL(request.url)
  let body = request.method === "GET" || request.method === "HEAD" ? null : Buffer.from(await request.arrayBuffer())
  let followed = false
  for (let count = 0; count <= 20; count++) {
    const incoming = await requestOnce(url, request, body, agent)
    const status = incoming.statusCode ?? 0
    const location = incoming.headers.location
    if (request.redirect === "error" && REDIRECTS.has(status)) {
      incoming.resume()
      throw new Error("代理请求收到跳转")
    }
    if (request.redirect === "follow" && REDIRECTS.has(status) && location) {
      if (count === 20) {
        incoming.resume()
        throw new Error("代理请求跳转次数过多")
      }
      const next = redirectedUrl(location, url)
      incoming.resume()
      const sameOrigin = next.origin === url.origin
      const rewriteMethod = (status === 303 && request.method !== "GET" && request.method !== "HEAD")
        || ((status === 301 || status === 302) && request.method === "POST")
      const headers = new Headers(request.headers)
      if (!sameOrigin) for (const name of SENSITIVE_HEADERS) headers.delete(name)
      if (rewriteMethod) {
        for (const name of ["content-length", "content-type", "transfer-encoding"]) headers.delete(name)
        request = new Request(next, { method: "GET", headers, redirect: request.redirect, signal: request.signal })
        body = null
      } else {
        const replay = body ? new Blob([body]) : undefined
        request = new Request(next, { method: request.method, headers, body: replay, redirect: request.redirect, signal: request.signal })
      }
      url = next
      followed = true
      continue
    }
    const response = new Response(status === 204 || status === 304 ? null : Readable.toWeb(incoming), {
      status,
      statusText: incoming.statusMessage,
      headers: nodeHeaders(incoming),
    })
    Object.defineProperty(response, "url", { value: url.href })
    Object.defineProperty(response, "redirected", { value: followed })
    return response
  }
  throw new Error("代理请求跳转次数过多")
}

export async function proxyFetch(input, init = {}, proxyValue, fallbackFetch = globalThis.fetch) {
  const proxy = parsedProxy(proxyValue)
  if (!proxy) return fallbackFetch(input, init)
  if (proxy.mode === "socks5") {
    let pending = socksRelays.get(proxy.url)
    if (!pending) {
      pending = startBrowserProxyRelay(proxy).catch((error) => {
        if (socksRelays.get(proxy.url) === pending) socksRelays.delete(proxy.url)
        throw error
      })
      socksRelays.set(proxy.url, pending)
      if (socksRelays.size > 256) {
        const oldest = socksRelays.keys().next().value
        if (oldest !== proxy.url) {
          const stale = socksRelays.get(oldest)
          socksRelays.delete(oldest)
          void stale?.then((relay) => relay.close()).catch(() => {})
        }
      }
    }
    const relay = await pending
    const relayUrl = relay.server
    const local = { ...proxy, mode: "http", url: relayUrl }
    if (process.versions?.bun) {
      try {
        return await fallbackFetch(input, { ...init, proxy: relayUrl })
      } catch (error) {
        await resetSocksRelay(proxy.url, pending)
        throw safeProxyError(error, proxy)
      }
    }
    try {
      return await agentFetch(input, init, local)
    } catch (error) {
      await resetSocksRelay(proxy.url, pending)
      throw safeProxyError(error, proxy)
    }
  }
  try {
    if (proxy.mode === "http" && process.versions?.bun) {
      return await fallbackFetch(input, { ...init, proxy: proxy.url })
    }
    return await agentFetch(input, init, proxy)
  } catch (error) {
    throw safeProxyError(error, proxy)
  }
}

async function resetSocksRelay(url, pending) {
  if (socksRelays.get(url) !== pending) return
  socksRelays.delete(url)
  await pending.then((relay) => relay.close()).catch(() => {})
}

export async function resetProxyAgents() {
  for (const agent of agents.values()) agent?.destroy?.()
  agents.clear()
  const relays = [...socksRelays.values()]
  socksRelays.clear()
  await Promise.allSettled(relays.map(async (pending) => (await pending).close()))
}
