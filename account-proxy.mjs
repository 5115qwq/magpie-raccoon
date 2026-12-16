import { createHash, createHmac } from "node:crypto"
import http from "node:http"
import https from "node:https"
import { Readable } from "node:stream"

const MODES = new Set(["off", "http", "socks5"])
const CLIPROXY_SID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz123456789"
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const SENSITIVE_HEADERS = ["authorization", "cookie", "proxy-authorization"]
const agents = new Map()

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
    agents.set(proxy.url, new ProxyAgent({ getProxyForUrl: () => proxy.url }))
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
        request = new Request(next, { method: request.method, headers, body, redirect: request.redirect, signal: request.signal })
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
  try {
    if (proxy.mode === "http" && process.versions?.bun) {
      return await fallbackFetch(input, { ...init, proxy: proxy.url })
    }
    return await agentFetch(input, init, proxy)
  } catch (error) {
    throw safeProxyError(error, proxy)
  }
}

export function resetProxyAgents() {
  for (const agent of agents.values()) agent?.destroy?.()
  agents.clear()
}
