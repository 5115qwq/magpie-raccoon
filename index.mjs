// OpenCode & Magpie provider plugin for SenseTime Raccoon (商汤小浣熊, xiaohuanxiong.com).
//
// Raccoon signs in through xiaohuanxiong.com's desktop authorization page
// (/code/authorize -> office-raccoon://auth/callback?code=...&state=...), or
// reads the live session Raccoon's desktop app keeps in its auth.json
// (read-only; desktopAuthCandidates lists where). Chats are OpenAI-compatible
// chat completions at /api/web/llm/v2/chat/completions.

import { createHash, randomUUID, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir, release } from "node:os"
import { dirname, join } from "node:path"
import { claimDailyPoints } from "./claim-worker.mjs"
import { fetchWithHostFailover, isVolcWafBlock } from "./host-failover.mjs"
import { OnboardingLedger, claimOnboarding, reconcileOnboardingRewards } from "./onboarding.mjs"
import { dailyBillSnapshot, readCheckinSummary, resolveAccountUid } from "./points-dashboard.mjs"
import { recordDailyStats } from "./daily-stats.mjs"
import { startPointsPage, writePointsPanelSnapshot } from "./points-page.mjs"
import { recordBalancePoint } from "./points-trend.mjs"
import { flushJsonFileWrites, updateJsonFile } from "./json-file.mjs"
import {
  componentPoolWindows,
  formatPoints,
  parsePointBalance,
  pointsSpentWindow,
  summarizePointConsumption,
} from "./points-usage.mjs"
import {
  BillCreditMatcher,
  addUsageCredit,
  creditFrame,
  mergeUsage,
  requestPointCredit,
  responseCredit,
  responseUsage,
} from "./points-credit.mjs"
import {
  pacingGate,
  breakerCheck,
  breakerRecord,
  breakerReset,
  classifyTransient,
  retryAfterMsOf,
  backoffMs,
  retryMax,
  netRetryMax,
  chatTimeoutMs,
  nonStreamTimeoutMs,
  isAbortError,
  busyResponse,
  withHeader,
  clarifyError,
  sleep as resilienceSleep,
} from "./resilience.mjs"
import { slimChatBody } from "./src/body-slim.mjs"

const PROVIDER_ID = "raccoon"
// Exact short ids measured with magpie#7668's double-reasoning 400:
// the raccoon flash and flash-lite ids plus the issue's own -p spelling.
const FLASH68_RACCOON_IDS = new Set([
  "sn-sensenova-6-8-flash-lite", "sn-sensenova-6-8-flash", "sn-sensenova-6-8-flash-p",
])
const PROVIDER_NAME = "商汤小浣熊"
const NPM = "@ai-sdk/openai-compatible"

// www, not the bare domain: on some networks Volcengine's WAF in front of
// both turns away every request whose Host is the bare xiaohuanxiong.com
// (403, empty body) while www, the same service at the same address, is
// served (plugins#2429). RACCOON_MAIN_SITE_URL still overrides it.
const SITE = "https://www.xiaohuanxiong.com"
const mainOrigin = () => (process.env.RACCOON_MAIN_SITE_URL || SITE).replace(/\/+$/, "")
const authBase = () => (process.env.RACCOON_AUTH_API_BASE || `${mainOrigin()}/api/web/auth/v1`).replace(/\/+$/, "")
const llmBase = () => (process.env.RACCOON_LLM_BASE_URL || `${mainOrigin()}/api/web/llm/v2`).replace(/\/+$/, "")
const raccoonFetch = (input, init) => {
  try {
    new URL(input)
  } catch {
    return globalThis.fetch(input, init)
  }
  return fetchWithHostFailover(input, init, globalThis.fetch)
}

const EARLY_MS = 60 * 1000
const LEAD_MS = 5 * 60 * 1000
const KEEP_RENEWED_MS = 60 * 1000
const CATALOG_TTL_MS = 10 * 60 * 1000

// HTTP 200 藏业务码：厂商的 auth/points API 用这个信封（code!==0 即失败，
// 200001/200003 登录过期，200109 账号限制）。chat 路径不归一的话，错误信封
// 会被当 200 成功透传：provider test 假 ✓、AI SDK 空回复、过期账号不被标记。
// 归一化 HTTP 200 业务信封为真实错误状态码，错误文案沿用 vendorErrorText 口径。
const ENVELOPE_SUCCESS_CODES = new Set(["0", "200"])
async function normalizeEnvelope(res) {
  if (res.status !== 200) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (!ct.includes("application/json")) return res
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return res
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    return res
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return res
  const raw = payload.code ?? payload.error?.code
  if (raw == null) return res
  const code = String(raw).trim()
  if (!/^-?\d+$/.test(code) || ENVELOPE_SUCCESS_CODES.has(code)) return res
  res.body?.cancel().catch(() => {})
  const num = Number(code)
  // 业务码表（对齐官方客户端 1.3.3 的 accountState 判定）：
  //   未授权 → 200001 / 200003 / 200009（最后一个原先漏了，会被误判成 400 参数错）
  //   服务错误 → 200901…200905（上游自己挂了，**不能**判成登录过期，否则把好号踢下线）
  //   账号限制 → 200109（这个账号暂停使用）
  const unauthorized = num === 200001 || num === 200003 || num === 200009
  const serviceError = num >= 200901 && num <= 200905
  const status = unauthorized ? 401 : num === RESTRICTED_CODE ? 429 : serviceError ? 502 : 400
  const message = vendorErrorText(payload, `code=${code}`)
  const headers = { "Content-Type": "application/json" }
  if (status === 401) headers["X-Magpie-Sign-In"] = "expired"
  // 服务错误：保住账号（kept），让宿主换个号重试而不是把这张卡判死
  if (serviceError) headers["X-Magpie-Sign-In"] = "kept"
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: status === 401 ? "authentication_error" : serviceError ? "upstream_error" : "api_error",
        code: num,
      },
    }),
    { status, headers },
  )
}

const desktopPlatform = (plat = process.platform) => (plat === "darwin" ? "desktop-mac" : "desktop-windows")
/**
 * 非聊天接口用的桌面端身份头。
 *
 * ⚠ 版本号必须和聊天头一致（都在 `v${CLIENT_APP_VERSION}`）：之前这里硬编码成
 * `v1.0.0`，跟聊天路径的 `v1.3.0` 对不上 —— 同一账号在不同接口上报两个客户端版本，
 * 是 200109（非官方客户端访问）最容易命中形态之一。
 */
const desktopHeaders = () => ({
  "X-Client-Platform": desktopPlatform(),
  "X-Client-Version": `v${CLIENT_APP_VERSION}`,
})

// ---- the desktop client's chat requests ---------------------------------------
//
// Raccoon's desktop client (1.3.0) sends its chats from its bundled agent
// (box-agent 1.0.7, Python 3.12.13 with openai-python 2.8.0's AsyncOpenAI):
// the SDK's own headers, and the host client's identity (box_agent.client_info
// headers_for_url, given by the app's buildBoxAgentClientInfo: its package
// name, desktop-<os>-<arch>, v<app version>, the system's version, channel
// "official"). A chat sent with an agent's User-Agent, or magpie's, names
// neither, while Raccoon's 200109 restriction ("非官方客户端访问", plugins#1839,
// plugins#2290) is about which client a request comes from. So a chat goes
// with these, and nothing else the host or the agent put on it.
const CLIENT_APP_VERSION = "1.3.0"
const CLIENT_PACKAGE = "@raccoon/office-desktop"
const OPENAI_PYTHON = "2.8.0"
const CPYTHON = "3.12.13"
// box_agent.config LLMConfig.timeout, which the SDK names in every request
const READ_TIMEOUT_S = "1200.0"

// clientPlatform is buildBoxAgentClientInfo's normalizeDesktopPlatform.
const clientPlatform = (plat = process.platform, arch = process.arch) => {
  const os = plat === "darwin" ? "macos" : plat === "win32" ? "windows" : plat === "linux" ? "linux" : "unknown"
  const a = arch === "ia32" ? "x86" : ["x64", "arm", "arm64"].includes(arch) ? arch : "unknown"
  return `desktop-${os}-${a}`
}

// systemVersion is Electron's process.getSystemVersion(): macOS's product
// version as major.minor.patch (not the Darwin kernel's, which os.release()
// gives), and the kernel's release elsewhere (10.0.26100 on Windows).
let systemVersionRead
function systemVersion(plat = process.platform) {
  if (plat !== "darwin") return release().trim()
  if (systemVersionRead === undefined) {
    systemVersionRead = ""
    try {
      const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8")
      const v = /<key>ProductVersion<\/key>\s*<string>([0-9.]+)<\/string>/.exec(plist)?.[1] ?? ""
      const parts = v.split(".").filter(Boolean)
      if (parts.length) systemVersionRead = [...parts, "0", "0"].slice(0, 3).join(".")
    } catch {}
  }
  return systemVersionRead
}

// stainlessOS and stainlessArch are openai-python's platform names.
const stainlessOS = (plat = process.platform) =>
  plat === "darwin" ? "MacOS" : plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : `Other:${plat}`
const stainlessArch = (arch = process.arch) =>
  arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : arch === "ia32" ? "x32" : arch === "arm" ? "arm" : `other:${arch}`

// clientChatHeaders are the headers the desktop client's chat request goes
// with, before its sign-in and its conversation's.
function clientChatHeaders(plat = process.platform, arch = process.arch) {
  const h = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": `AsyncOpenAI/Python ${OPENAI_PYTHON}`,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": OPENAI_PYTHON,
    "X-Stainless-OS": stainlessOS(plat),
    "X-Stainless-Arch": stainlessArch(arch),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": CPYTHON,
    "X-Stainless-Async": "async:asyncio",
    "x-stainless-retry-count": "0",
    "x-stainless-read-timeout": READ_TIMEOUT_S,
    "x-client-name": CLIENT_PACKAGE,
    "x-client-platform": clientPlatform(plat, arch),
    "x-client-version": `v${CLIENT_APP_VERSION}`,
    "x-client-channel": "official",
  }
  const os = systemVersion(plat)
  if (os) h["x-client-os-version"] = os
  return h
}

const FALLBACK_MODELS = [
  { id: "raccoon-090dd3", name: "Raccoon-Work", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "raccoon-19b265", name: "Raccoon-Work-260817-A", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "raccoon-405a1c", name: "Raccoon-Work-260817-B", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "sn-sensenova-6-9-flash", name: "SenseNova-6.9-Flash", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-sensenova-6-8-flash-lite", name: "SenseNova-6.8-Flash-Lite", context: 262_144, output: 65_536, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-qwen4-max", name: "Qwen4-Max", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.75, free: false },
  { id: "sn-minimax-m4", name: "MiniMax-M4", context: 1_000_000, output: 262_144, images: true, reasoning: true, rate: 0.8, rateWas: 1, free: false },
  { id: "sn-glm-5-3", name: "GLM-5.3", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 0.75, free: false },
  { id: "sn-kimi-k3-1-pro", name: "Kimi-K3.1-Pro", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "sn-glm-5-3-flash", name: "GLM-5.3-Flash", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.2, free: false },
  { id: "sn-deepseek-v4-1-flash-1017", name: "DeepSeek-V4.1-Flash-1017", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.25, free: false },
]

// ---- JWT helpers ------------------------------------------------------------

function stripBearer(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "").trim()
}

function decodeJwtClaims(token) {
  const raw = stripBearer(token)
  const parts = raw.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const obj = JSON.parse(json)
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

function jwtExpiryMs(token) {
  const claims = decodeJwtClaims(token)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

function hexIdToDecimal(val) {
  const raw = String(val ?? "").trim().replace(/^0x/i, "")
  if (!raw || !/^[0-9a-fA-F]+$/.test(raw)) return ""
  try {
    return BigInt("0x" + raw).toString(10)
  } catch {
    return ""
  }
}

function extractUserId(claims) {
  if (!claims) return ""
  for (const k of ["sid", "iss"]) {
    const dec = hexIdToDecimal(claims[k])
    if (dec) return dec
  }
  for (const k of ["sub", "id", "user_id"]) {
    const s = String(claims[k] ?? "").trim()
    if (s) return s
  }
  return ""
}

function extractDisplayName(claims) {
  return String(claims?.name ?? "").trim()
}

// ---- the card's name --------------------------------------------------------

/**
 * A phone number as the cards show it: `86 13800138000` / `0086-…` / bare /
 * already masked → `138****8000`.
 */
function maskPhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("0086") && digits.length - 4 >= 7) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length - 2 >= 7) digits = digits.slice(2)
  // a phone is 11 digits; a shorter run is not a number to mask
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

// One read per token, re-read after PHONE_TTL_MS; stale entries are dropped
// when the map passes PHONE_CAP, so it does not grow for the life of the host.
const PHONE_CAP = 2048
const phoneByToken = new Map()
const PHONE_TTL_MS = 6 * 60 * 60 * 1000

/**
 * The account's own phone number, read from the web API with the token the
 * sign-in already holds (`GET /api/web/auth/v1/user_info` answers `data.phone`,
 * measured `13800138000` on an `sms`-registered account).
 *
 * The JWT names the signer only by `Raccoon-pu-<uuid>` — an id, not a name —
 * so the card used to show that string. Best effort: no token, a refusal or an
 * answer without a number leaves the JWT's name on the card, and never costs a
 * sign-in.
 */
async function accountPhoneOf(access) {
  const token = stripBearer(access)
  if (!token) return ""
  const hit = phoneByToken.get(token)
  if (hit && Date.now() - hit.at < PHONE_TTL_MS) return hit.phone
  try {
    const res = await raccoonFetch(`${mainOrigin()}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const payload = await res.json().catch(() => null)
    const phone = maskPhone(payload?.data?.phone)
    if (phone) {
      if (phoneByToken.size >= PHONE_CAP) {
        for (const [k, v] of phoneByToken) if (Date.now() - v.at >= PHONE_TTL_MS) phoneByToken.delete(k)
        if (phoneByToken.size >= PHONE_CAP * 2) phoneByToken.clear()
      }
      phoneByToken.set(token, { at: Date.now(), phone })
    }
    return phone
  } catch {
    return ""
  }
}

function vendorErrorText(payload, fallback) {
  for (const k of ["details", "message", "msg"]) {
    if (typeof payload?.[k] === "string" && payload[k].trim()) return payload[k].trim()
  }
  if (typeof payload?.error?.message === "string" && payload.error.message.trim()) {
    return payload.error.message.trim()
  }
  return fallback
}

// replySaid is what a reply's body says when vendorErrorText finds no message
// in its JSON: the first ~200 characters of a body that isn't JSON, an HTML
// page's tags dropped and whitespace collapsed, a token-like run masked. A
// failed check-in's card and magpie's log then say more than the status
// (plugins#2342). "" for an empty body and for one that is JSON, which read
// as before.
const SAID_MAX = 200
const HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  plus: "+",
  sol: "/",
  equals: "=",
  bsol: "\\",
  percnt: "%",
  colon: ":",
  semi: ";",
  comma: ",",
  period: ".",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
  tilde: "~",
  quest: "?",
  num: "#",
}

function decodeHtmlOnce(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number(dec)
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16)
      return cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return HTML_ENTITIES[named.toLowerCase()] ?? full
  })
}

function decodeHtmlEntities(text) {
  const s = String(text ?? "")
  if (!s.includes("&")) return s
  const once = decodeHtmlOnce(s)
  return once.includes("&") ? decodeHtmlOnce(once) : once
}

function secretForms(secret) {
  const bases = new Set()
  const s = String(secret ?? "").trim()
  if (s.length >= 8) bases.add(s)
  if (/%[0-9a-f]{2}/i.test(s)) {
    try {
      const dec = decodeURIComponent(s).trim()
      if (dec.length >= 8) bases.add(dec)
    } catch {}
  }
  const forms = new Set()
  for (const base of bases) {
    const jsonEsc = JSON.stringify(base).slice(1, -1)
    const uriComp = encodeURIComponent(base)
    const uri = encodeURI(base)
    for (const f of [
      base,
      base.replaceAll("/", "\\/"),
      jsonEsc,
      jsonEsc.replaceAll("/", "\\/"),
      uriComp,
      uriComp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      uriComp.replaceAll("%20", "+"),
      uri,
      uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    ]) {
      if (f.length >= 8) forms.add(f)
    }
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

function maskSaid(text, secret, max = SAID_MAX) {
  let said = decodeHtmlEntities(text).replace(/\s+/g, " ").trim()
  if (!said) return ""
  for (const form of secretForms(secret)) said = said.replaceAll(form, "…")
  said = said
    .replace(/eyJ[A-Za-z0-9_-]{6,}(?:\.|%2[eE])[A-Za-z0-9_-]{6,}(?:(?:\.|%2[eE])[A-Za-z0-9_-]*)?/g, "…")
    .replace(/\b(bearer)(?:\s+|%20)+[^\s"'\\,<>;）)]+/gi, "$1 …")
  return said.length > max ? `${said.slice(0, max).trimEnd()}…` : said
}

function replySaid(text, secret) {
  const raw = String(text ?? "").trim()
  if (!raw) return ""
  try {
    JSON.parse(raw)
    return ""
  } catch {}
  const head = raw.slice(0, 16384) // a page's start is enough for its first words
  const plain = /^\s*</.test(head) ? head.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ") : head
  return maskSaid(plain, secret)
}

// vendorSaid is vendorErrorText's words, and what the reply's body says when
// it has none of them.
function vendorSaid(payload, fallback, text, secret) {
  const fromJson = vendorErrorText(payload, "")
  const said = fromJson ? maskSaid(fromJson, secret) : fallback
  const more = replySaid(text, secret)
  return more ? `${said}：${more}` : said
}

// ---- Desktop auth.json (read-only) ------------------------------------------
//
// The desktop app has moved this file between releases. Builds that keep a
// client profile (1.1.x) put the box-agent home inside it and write
// <profile>/agent/config/auth.json, with the profile at
//   Windows: %USERPROFILE%\.office-raccoon (moved there from %APPDATA%)
//   macOS:   ~/Library/Application Support/office-raccoon
// (clientProfile.ts: openDefaultClientProfile, app.getPath("appData")).
// Older installs, and a profile the app still treats as legacy user data,
// keep ~/.box-agent/config/auth.json. Every layout is read, the profile ones
// first, so either build is picked up without an env override.

// The arguments are for tests: Bun reads homedir() once, at start.
function appDataDir(home, platform, env) {
  if (platform === "win32") return String(env.APPDATA ?? "").trim() || join(home, "AppData", "Roaming")
  if (platform === "darwin") return join(home, "Library", "Application Support")
  return String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config")
}

function desktopAuthCandidates(home = homedir(), platform = process.platform, env = process.env) {
  for (const envKey of ["RACCOON_BOX_AGENT_CONFIG_DIR", "BOX_AGENT_CONFIG_DIR"]) {
    const v = String(env[envKey] ?? "").trim()
    if (v) return [join(v, "auth.json")]
  }
  const profiles = [join(appDataDir(home, platform, env), "office-raccoon")]
  if (platform === "win32") profiles.unshift(join(home, ".office-raccoon"))
  return [
    ...profiles.map((p) => join(p, "agent", "config", "auth.json")),
    join(home, ".box-agent", "config", "auth.json"),
  ]
}

// The first candidate that is a file, else the first (which then reads as
// not signed in).
function desktopAuthPath(candidates = desktopAuthCandidates()) {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return candidates[0]
}

function readDesktopAuth() {
  const p = desktopAuthPath()
  try {
    const st = statSync(p)
    if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) return null
    const raw = JSON.parse(readFileSync(p, "utf8"))
    const access = stripBearer(raw?.access_token)
    if (!access) return null
    const claims = decodeJwtClaims(access)
    const uid = extractUserId(claims)
    const name = extractDisplayName(claims)
    const expires = jwtExpiryMs(access)
    return {
      access,
      refresh: "",
      expires,
      uid,
      name: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
      source: "desktop",
    }
  } catch {
    return null
  }
}

// ---- Token refresh (single-flight) ------------------------------------------

const renewing = new Map()
const renewed = new Map()

function canRefresh(auth) {
  if (!auth?.refresh || auth.source === "desktop") return false
  const issuer = decodeJwtClaims(auth.access)?.iss
  return !/(?:^|\/)iam\/?$/i.test(String(issuer ?? "").trim())
}

function refreshCredentialRefused(status, payload, text) {
  if (![200, 400, 401, 403].includes(status)) return false
  const refusal = credentialRefusal(payload, text)
  if (refusal.empty || refusal.revoked) return refusal.revoked
  return /refresh[ _-]?token(?: is| was| has been)?[ _-]+(?:invalid|expired|revoked|reused|spent)|(?:invalid|expired|revoked|reused|spent)[ _-]+refresh[ _-]?token/i.test(vendorErrorText(payload, text))
}

async function callRefreshApi(refreshToken) {
  const res = await raccoonFetch(`${authBase()}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let payload = {}
  try {
    payload = JSON.parse(text) ?? {}
  } catch {}
  if (!res.ok) {
    const msg = vendorSaid(payload, `HTTP ${res.status}`, text, refreshToken)
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    err.status = res.status
    if (refreshCredentialRefused(res.status, payload, text)) err.signIn = "expired"
    throw err
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  if (!access) {
    const fromJson = vendorErrorText(payload, "")
    const msg = (fromJson ? maskSaid(fromJson, refreshToken) : "") || "未返回新 Token"
    const err = new Error(`商汤小浣熊刷新 Token 失败: ${msg}`)
    if (refreshCredentialRefused(res.status, payload, text)) err.signIn = "expired"
    throw err
  }
  const refresh = stripBearer(data?.refresh_token) || refreshToken
  const expires = jwtExpiryMs(access)
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  return { access, refresh, expires, ...(uid ? { uid } : {}), ...(name ? { name } : {}) }
}

async function renewToken(a, save) {
  const key = a.refresh
  const done = renewed.get(key)
  if (done && Date.now() - done.at < KEEP_RENEWED_MS) {
    const merged = { ...a, ...done.next }
    await save?.(merged)
    return merged
  }
  let r = renewing.get(key)
  if (!r) {
    r = (async () => {
      const next = await callRefreshApi(a.refresh)
      renewed.set(key, { next, at: Date.now() })
      return next
    })().finally(() => renewing.delete(key))
    renewing.set(key, r)
  }
  const next = await r
  const merged = { ...a, ...next }
  await save?.(merged)
  return merged
}

// SETTLE_MS are the waits, one after another, for a save another process
// of magpie's may be making when Raccoon turned a refresh token away: the
// two spent it at once, and the one Raccoon answered saves what it got a
// moment after. The sign-in is expired only once the store still holds the
// token turned away after them (plugins#1909).
const SETTLE_MS = [250, 500, 750]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// storedNewer is the sign-in as stored now when it holds a refresh token
// other than those named (spent ones), waiting SETTLE_MS for one; else
// undefined.
async function storedNewer(getAuth, ...spent) {
  for (const ms of [0, ..._internal.settleMs]) {
    if (ms) await sleep(ms)
    const now = await getAuth().catch(() => undefined)
    if (now?.type === "oauth" && now.refresh && now.source !== "desktop" && !spent.includes(now.refresh)) return now
  }
}

// unsaved is the renewals whose save failed, by the refresh token the store
// held (the one each spent): while the store still holds it, the renewal is
// used and saved again. Another renewal saved meanwhile stands.
const unsaved = new Map()

// saveRenewed keeps a renewed sign-in, tried three times: Raccoon has spent
// the refresh token it replaces, so one that never reaches the store signs
// the account out at the next start (plugins#1909). One that fails is said
// in magpie's log and kept in unsaved. true when saved, false when not,
// undefined with no store.
async function saveRenewed(client, body, spent) {
  if (typeof client?.auth?.set !== "function") return undefined
  let why
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(100 * i)
    try {
      await client.auth.set({ path: { id: PROVIDER_ID }, body })
      return true
    } catch (e) {
      why = e
    }
  }
  try {
    await client.app?.log?.({ body: { service: PROVIDER_ID, level: "error", message: `saving the renewed Raccoon sign-in: ${why?.message ?? why}; tried again at its next use` } })
  } catch {}
  if (spent) {
    // a renewal of an unsaved one: the store holds the token the first spent
    for (const [k, v] of unsaved) if (v.refresh === spent) unsaved.set(k, body)
    unsaved.set(spent, body)
    while (unsaved.size > 32) unsaved.delete(unsaved.keys().next().value)
  }
  return false
}

function isStale(a, marginMs = EARLY_MS) {
  const exp = Number(a?.expires) || jwtExpiryMs(a?.access)
  return exp > 0 && Date.now() >= exp - marginMs
}

// Desktop sign-in is strictly read-only: never write the app's auth.json
// and never spend the desktop app's refresh token. The app holds one account
// at a time, so a seat keeps the token it was signed in with, saved on its own
// record through the client (as kiro does), and reads the app only to take a
// newer token for that same account. The app's current account never stands in
// for a seat it does not name: a seat answered with another account's token
// was billed to the wrong account and reported that account's credits, with
// nothing anywhere saying so (plugins #166).
//
// sameAccount says whether a seat names the account the app holds now. A uid
// the read token does not carry never agrees: the seat's own token is used, or
// the seat asks to be signed in again, rather than being answered with
// credentials it cannot be shown to own. A seat that names no account at all
// has nothing to protect and means the app's own account.
function sameAccount(seat, read) {
  if (!read) return false
  if (seat?.uid) return !!read.uid && String(seat.uid) === String(read.uid)
  // accountId is the identity, as on main: the seat's own name is what the
  // app's read carries for the same account.
  if (seat?.accountId) {
    if (seat.access) {
      const seatUid = extractUserId(decodeJwtClaims(seat.access))
      if (seatUid) return !!read.uid && seatUid === String(read.uid)
      if (stripBearer(seat.access) === stripBearer(read.access)) return true
    }
    return !seat.access && !!read.name && String(seat.accountId) === String(read.name)
  }
  return true
}

// opts.getAuth reads the store again (the request path, usage, checkin): a
// refresh token Raccoon turned away is then waited on for another process's
// save. opts.host is magpie's auth.refresh, which saves what it gives itself.
async function currentAuth(client, auth, force = false, opts = {}) {
  if (auth?.source === "desktop") {
    const d = readDesktopAuth()
    // the app holds this seat's account: its token is the newest there is,
    // and a seat asked again after a refusal takes it
    if (sameAccount(auth, d) && !isStale(d, EARLY_MS)) {
      let next = { ...auth, ...d }
      if (d.access && d.access !== auth.access) {
        // A desktop seat stored by an earlier version is named `Raccoon-pu-…`:
        // when the app's token changes, read the phone and keep it on the
        // record (magpie replaces an account only at sign-in, merging fields
        // on renewal).
        const phone = await accountPhoneOf(d.access)
        if (phone) next = { ...next, phone, cardName: phone }
        try {
          await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
        } catch {}
      }
      return { a: next, didRenew: false }
    }
    // the app holds another account, or none: this seat goes on with the
    // token it was signed in with until that token ends
    if (!force && auth.access && !isStale(auth, EARLY_MS)) return { a: { ...auth }, didRenew: false }
    if (sameAccount(auth, d)) {
      const err = new Error("商汤小浣熊桌面端登录态已过期，请打开商汤小浣熊客户端重新登录")
      err.signIn = "expired"
      throw err
    }
    const err = new Error(
      d ? "商汤小浣熊桌面端已切换为其他账号，请重新登录" : "商汤小浣熊桌面端未登录，请打开商汤小浣熊客户端登录",
    )
    err.signIn = "expired"
    throw err
  }

  const save = opts.host
    ? async (body) => {
        try {
          await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body })
        } catch {}
      }
    : (body) => saveRenewed(client, body, auth.refresh)
  // a renewal whose save failed: saved now, the store still holding the
  // token it spent; magpie's auth.refresh (host) is given it to save
  let base = auth
  const left = canRefresh(auth) ? unsaved.get(auth.refresh) : undefined
  if (left) {
    base = { ...auth, ...left }
    if (!opts.host && (await saveRenewed(client, base, auth.refresh))) unsaved.delete(auth.refresh)
  }
  let a = { ...base }
  for (let i = 0; i < 8 && canRefresh(a); i++) {
    const d = renewed.get(a.refresh)
    if (!d || Date.now() - d.at >= KEEP_RENEWED_MS) break
    a = { ...a, ...d.next }
  }
  if (!a.expires && a.access) a.expires = jwtExpiryMs(a.access)
  const alreadyRenewed = a.access !== auth.access || a.refresh !== auth.refresh
  if ((alreadyRenewed || !force) && !isStale(a, EARLY_MS)) {
    if (a.access !== base.access || a.refresh !== base.refresh) await save(a)
    return { a, didRenew: alreadyRenewed }
  }
  if (!canRefresh(a)) {
    if (!force && a.access && (!a.expires || Date.now() < a.expires)) return { a, didRenew: alreadyRenewed }
    const err = new Error("商汤小浣熊登录态已过期且无法自动续期，请重新登录")
    err.signIn = "expired"
    throw err
  }
  let next
  try {
    next = await renewToken(a, save)
  } catch (e) {
    // spent by someone else (another process of magpie's), who saved the
    // new one, or is saving it: that one is used. Expired only when the
    // store still holds the one turned away (plugins#1909).
    const again = opts.again ?? 0
    const now = e?.signIn === "expired" && opts.getAuth && again < 3 ? await storedNewer(opts.getAuth, a.refresh, auth.refresh) : undefined
    if (!now) throw e
    const theirs = await currentAuth(client, now, false, { ...opts, again: again + 1 })
    return { a: theirs.a, didRenew: true }
  }
  return { a: next, didRenew: true }
}

// ---- Models catalog ---------------------------------------------------------

let catalogCache = { origin: "", models: null, at: 0, pending: null, retryAt: 0 }

function currentCatalog() {
  if (catalogCache.origin !== llmBase() || Date.now() - catalogCache.at >= CATALOG_TTL_MS) return null
  return catalogCache.models
}

function numOf(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// ---- thinking levels --------------------------------------------------------
//
// The vendor does not take OpenAI's reasoning_effort: it takes a private field,
// raccoon_thinking_level, whose values are level_1 ... level_5 and whose valid set
// differs per model (a model may publish level_1/level_3/level_5 or
// level_1/level_2/level_4/level_5). The catalog publishes both in
// params.raccoon_thinking, so the levels are read from it rather than guessed.

// EFFORT_LEVEL is the level each effort name means, straight off the vendor's own
// labels: level_1 Minimal, level_2 Low, level_3 Medium, level_4 High, level_5 Max.
// A model that publishes all five gets a one-to-one mapping.
const EFFORT_NAMES = ["minimal", "low", "medium", "high", "max"]
const EFFORT_LEVEL = { minimal: 1, low: 2, medium: 3, high: 4, max: 5, xhigh: 5 }

function normalizeRaccoonThinking(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const levels = (Array.isArray(raw.display_levels) ? raw.display_levels : [])
    .map((l) => {
      const value = String(l?.value ?? l?.level ?? "").trim()
      const label = String(l?.label ?? "").trim()
      return value ? { value, label } : null
    })
    .filter(Boolean)
  const supported = raw.supported === true
  const canDisable = raw.can_disable === true
  const defaultLevel = String(raw.default_level ?? "").trim()
  if (!supported && !levels.length) return null
  return { supported, canDisable, defaultLevel, levels }
}

// levelNumber reads the N of level_N, so a model that skips a level still sorts.
function levelNumber(value) {
  const m = /^level[_-]?(\d+)$/i.exec(String(value ?? "").trim())
  return m ? Number(m[1]) : NaN
}

function levelsOf(thinking) {
  return [...(thinking?.levels ?? [])].sort(
    (a, b) => (levelNumber(a.value) || 0) - (levelNumber(b.value) || 0),
  )
}

// levelForEffort turns an effort name into one of the levels this model
// publishes, or null when the model publishes none. A model missing the level an
// effort names (qwen4 has level_1/3/5, not 2 or 4) takes the next level up; when
// it publishes nothing above, the highest it has.
function levelForEffort(effort, thinking) {
  if (!thinking || !levelsOf(thinking).length) return null
  const name = String(effort ?? "").trim().toLowerCase()
  if (!name) return null
  if (name === "off" || name === "none") return thinking.canDisable ? "off" : null
  const ordered = levelsOf(thinking)
  // the name itself may be a level ("level_3"), its number ("3"), or a label ("Medium")
  const byName = ordered.find(
    (l) =>
      l.value.toLowerCase() === name ||
      (l.label && l.label.toLowerCase() === name) ||
      levelNumber(l.value) === Number(name),
  )
  if (byName) return byName.value
  const target = EFFORT_LEVEL[name]
  if (target === undefined) return null
  const numbers = ordered.map((l) => levelNumber(l.value))
  if (numbers.every((n) => Number.isFinite(n))) {
    const above = ordered.find((l) => levelNumber(l.value) >= target)
    if (above) return above.value
    return ordered[ordered.length - 1].value
  }
  // levels that are not level_N: fall back to their place in the sorted list
  const index = Math.round(((ordered.length - 1) * (target - 1)) / 4)
  return ordered[index]?.value ?? null
}

// applyThinkingLevel rewrites a request body for the vendor: the level is set for
// the effort asked for, and the effort name never goes out — the vendor reads it
// as a different knob and thinks measurably less when it sees one, so once the
// model's levels are known the field is dropped even when no level matches.
// Returns null when there is nothing to change.
function applyThinkingLevel(bodyText, thinking) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  if (!thinking || !levelsOf(thinking).length) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  let changed = false
  const level = levelForEffort(body.reasoning_effort, thinking)
  if (level === "off") {
    // the vendor's "off" value does not stop a model that thinks by default
    // (measured on sn-deepseek-v4-1-flash-1017: "off" 452 tokens, no field 409),
    // so the best this can do is fall back to the model's own default.
    if ("raccoon_thinking_level" in body) {
      delete body.raccoon_thinking_level
      changed = true
    }
  } else if (level && body.raccoon_thinking_level !== level) {
    body.raccoon_thinking_level = level
    changed = true
  }
  if ("reasoning_effort" in body) {
    delete body.reasoning_effort
    changed = true
  }
  return changed ? JSON.stringify(body) : null
}

// variantsFor is the level picker a client reads: an effort name, or off, mapped
// to the field the vendor wants.
function variantsFor(thinking) {
  if (!thinking || !levelsOf(thinking).length) return {}
  const out = {}
  if (thinking.canDisable) out.off = {}
  for (const name of EFFORT_NAMES) {
    const level = levelForEffort(name, thinking)
    if (level && level !== "off") out[name] = { raccoon_thinking_level: level }
  }
  return out
}

function catalogModel(modelId, models) {
  const bare = String(modelId ?? "").trim().split("/").pop()
  if (!bare || !models?.length) return null
  const wanted = bare.toLowerCase()
  const alias = wanted.endsWith("-p") ? wanted.slice(0, -2) : `${wanted}-p`
  return models.find((entry) => entry.id === bare)
    ?? models.find((entry) => entry.id.toLowerCase() === wanted)
    ?? models.find((entry) => entry.id.toLowerCase() === alias)
    ?? null
}

function thinkingOf(modelId, models = currentCatalog()) {
  return catalogModel(modelId, models)?.thinking ?? null
}

function parseCatalog(payload) {
  if (payload?.code != null && String(payload.code) !== "0") return []
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const seen = new Set()
  const out = []
  for (const cat of categories) {
    for (const entry of Array.isArray(cat?.models) ? cat.models : []) {
      const id = [entry?.name, entry?.model_name].find((value) => typeof value === "string" && value.trim())?.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const codename = String(entry?.description ?? "").trim()
      const displayName = String(entry?.display_name ?? "").trim() || (codename && codename.length <= 64 ? codename : id)
      const tags = (Array.isArray(entry?.tags) ? entry.tags : []).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean)
      const images = tags.some((t) => t === "vision" || t === "image" || t === "image-understanding")
      const context = Math.floor(numOf(entry?.context_window ?? entry?.contextWindow ?? entry?.params?.context_window ?? entry?.params?.contextWindow) || 200_000)
      const output = Math.floor(numOf(entry?.max_tokens ?? entry?.maxTokens ?? entry?.params?.max_tokens ?? entry?.params?.maxTokens) || 64_000)
      const baseRate = numOf(entry?.billing_multiplier)
      const effRate = numOf(entry?.billing_effective_multiplier)
      const rate = effRate ?? baseRate
      const free = rate === 0
      const rateWas = baseRate !== undefined && effRate !== undefined && effRate < baseRate ? baseRate : undefined
      // The catalog already says whether a model thinks and at which levels;
      // claiming thinking for every model is what #598 opened about. A catalog
      // that names no raccoon_thinking at all keeps the old claim, so nothing
      // regresses before the vendor serves the field.
      const rawThinking = entry?.params?.raccoon_thinking
      const thinking = normalizeRaccoonThinking(rawThinking)
      const declaresThinking = !!rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)
      out.push({
        id,
        name: displayName,
        context,
        output,
        images,
        reasoning: declaresThinking ? thinking?.supported === true : true,
        ...(thinking ? { thinking } : {}),
        free,
        ...(rate !== undefined ? { rate } : {}),
        ...(rateWas !== undefined ? { rateWas } : {}),
      })
    }
  }
  return out
}

async function readCatalog(base, token) {
  const headers = { Accept: "application/json" }
  if (token) headers.Authorization = "Bearer " + stripBearer(token)
  const res = await raccoonFetch(`${base}/model_catalog`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const payload = await res.json()
  const models = parseCatalog(payload)
  if (!models.length) throw new Error("empty catalog")
  return models
}

// warmCatalog reads the catalog for a chat request that arrives before any model
// listing. It waits at most WARM_WAIT_MS, and a read that failed is not tried
// again for WARM_RETRY_MS, so a slow or failing catalog never holds every
// request up for fetchLiveModels' 10s.
const WARM_WAIT_MS = 2_000
const WARM_RETRY_MS = 60_000

async function fetchLiveModels(token) {
  const base = llmBase()
  const models = currentCatalog()
  if (models) return models
  if (catalogCache.origin !== base) catalogCache = { origin: base, models: null, at: 0, pending: null, retryAt: 0 }
  const cache = catalogCache
  if (Date.now() < cache.retryAt) throw new Error("catalog temporarily unavailable")
  if (!cache.pending) {
    cache.pending = readCatalog(base, token)
      .then((list) => {
        cache.models = list
        cache.at = Date.now()
        return list
      })
      .catch((error) => {
        cache.retryAt = Date.now() + WARM_RETRY_MS
        throw error
      })
      .finally(() => {
        cache.pending = null
      })
  }
  return cache.pending
}

async function warmCatalog(token) {
  if (currentCatalog()) return
  let timer
  try {
    await Promise.race([fetchLiveModels(token), new Promise((resolve) => (timer = setTimeout(resolve, WARM_WAIT_MS)))])
  } catch {
  } finally {
    clearTimeout(timer)
  }
}

// fellBack marks a list that isn't the account's own: magpie's plugin host
// reads Symbol.for("magpie.fellBack"), and never routes by such a list as
// if it were the account's plan.
function fellBack(models) {
  return Object.assign({ ...(models ?? {}) }, { [Symbol.for("magpie.fellBack")]: true })
}

function configModels() {
  return Object.fromEntries(
    FALLBACK_MODELS.map((m) => [
      m.id,
      {
        name: m.name,
        limit: { context: m.context, output: m.output },
        tool_call: true,
        reasoning: !!m.reasoning,
        attachment: !!m.images,
        modalities: { input: m.images ? ["text", "image"] : ["text"], output: ["text"] },
        free: !!m.free,
        ...(m.rate !== undefined ? { rate: m.rate } : {}),
        ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
      },
    ]),
  )
}

function runtimeModel(provider, m) {
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: llmBase(), npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context ?? 0, output: m.output ?? 0 },
    capabilities: {
      temperature: true,
      reasoning: !!m.reasoning,
      attachment: !!m.images,
      toolcall: true,
      input: { text: true, image: !!m.images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variantsFor(m.thinking),
    free: !!m.free,
    ...(m.rate !== undefined ? { rate: m.rate } : {}),
    ...(m.rateWas !== undefined ? { rateWas: m.rateWas } : {}),
  }
}

// ---- An account Raccoon restricted ------------------------------------------
//
// Raccoon answers a chat on an account its risk control flagged with code
// 200109, HTTP 429: "检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将
// 在几小时后自动解除，期间不支持提前恢复" (plugins#1839). The account is out
// for "a few hours" and can't be let back sooner. Passed on bare, the 429
// named no time, so it read as a rate limit: the account was asked again a
// minute later, then every few minutes, each ask refused, and each one more
// "abnormal call" on an account already flagged for them.
//
// Answered instead as a 429 that says when it is back: resets_at (unix
// seconds) in the error, which magpie believes for hours (a Retry-After
// alone it holds to an hour), and Retry-After, for OpenCode and any agent
// that waits on it. Three hours: "几小时" is more than one or two, and with no
// early recovery a rest that ends too soon only adds refused asks; one more
// ask every three hours costs the account little, and magpie's Routing page
// lifts a rest at once for a user who knows it is back.
const RESTRICTED_CODE = 200109
const RESTRICTED_REST_S = 3 * 60 * 60

function credentialRefusal(payload, text) {
  const code = String(payload?.code ?? payload?.error?.code ?? "").trim()
  const said = [code, payload?.message, payload?.msg, payload?.details, payload?.error?.message, payload?.error, payload == null ? text : ""]
    .filter((value) => typeof value === "string")
    .join(" ")
  const empty = code === "200002" || /authorization_empty_error/i.test(said)
  const relogin = payload?.needs_relogin === true || payload?.data?.needs_relogin === true
  return {
    code,
    empty,
    revoked: !empty && (relogin || ["200001", "200003"].includes(code) || /authorization_verify_error|token(?: is| has)?[ _-]+(?:expired|revoked|invalid)\b|(?:登录态|令牌).*(?:过期|失效|吊销)/i.test(said)),
  }
}

async function chatRefusal(res) {
  if (res.status !== 401) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {}
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  return credentialRefusal(payload, text)
}

function missingAuthorization() {
  return Response.json({
    error: {
      code: "authorization_empty_error",
      type: "plugin_error",
      message: "小浣熊请求缺少认证信息，请检查插件加载状态。未判定账号过期。",
    },
  }, { status: 424, headers: { "X-Magpie-Sign-In": "kept" } })
}

async function signInAfterChat401(refusal, auth) {
  if (!refusal?.revoked) return "kept"
  if (isStale(auth, 0)) return "expired"
  if (auth?.source === "desktop") return "expired"
  try {
    const verified = await raccoonFetch(`${mainOrigin()}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + stripBearer(auth.access) },
      signal: AbortSignal.timeout(10_000),
    })
    if (!verified.ok && verified.status !== 401) return "kept"
    const payload = await verified.json()
    const check = credentialRefusal(payload)
    if (check.revoked) return "expired"
    if (!verified.ok || check.empty || check.code !== "0" || payload?.error) return "kept"
    return payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? "renewed" : "kept"
  } catch {
    return "kept"
  }
}

// restrictedSaid says a refusal's body is Raccoon's 200109: as its code, at
// the top or under error, or written in its words ("… [200109]").
function restrictedSaid(payload, text) {
  if ([payload?.code, payload?.error?.code].some((c) => c != null && String(c).trim() === String(RESTRICTED_CODE))) return true
  return text.includes(`[${RESTRICTED_CODE}]`)
}

// restrictedAnswer is the answer for res when it is Raccoon's 429 with code
// 200109, and null for any other answer, which goes on as it came. Only a
// 429's body is read here: it is the status the restriction comes with,
// and any other answer, a stream above all, is left unread.
async function restrictedAnswer(res, signInState, secret) {
  if (res.status !== 429) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return null
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!restrictedSaid(payload, text)) return null
  res.body?.cancel().catch(() => {})
  const fromJson = vendorErrorText(payload, "")
  const said = (fromJson ? maskSaid(fromJson, secret) : replySaid(text, secret)) || "商汤小浣熊已临时限制这个账号"
  const message = `${said}${said.includes(String(RESTRICTED_CODE)) ? "" : ` [${RESTRICTED_CODE}]`}（这个账号暂停使用 3 小时）`
  const resetsAt = Math.ceil(Date.now() / 1000) + RESTRICTED_REST_S
  return new Response(
    JSON.stringify({ error: { message, type: "raccoon_restricted", code: RESTRICTED_CODE, resets_at: resetsAt } }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(RESTRICTED_REST_S),
        "X-Magpie-Sign-In": signInState,
      },
    },
  )
}

// ---- SSE model rewrite ------------------------------------------------------

const SSE_DONE_FRAME = "data: [DONE]\n\n"

// 上游挂死（首字节后不再发 data:）时，透传的流会永远挂着：maxConcurrency
// 默认 1，一个挂死的请求就把整个账号卡住。空闲与总时长两个看门狗共同保护。
function streamIdleMs() {
  const raw = String(process.env.RACCOON_STREAM_IDLE_MS ?? "").trim()
  if (!raw) return 120_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120_000
}

function streamTotalMs() {
  const raw = String(process.env.RACCOON_STREAM_TOTAL_MS ?? "").trim()
  if (!raw) return 600_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 600_000
}

// 只有携带真实负载的 data 帧才算「上游还在干活」；空 data: 与 [DONE] 不算。
function sseFrameAlive(line) {
  if (!line.startsWith("data:")) return false
  const d = line.slice(5).trim()
  return d !== "" && d !== "[DONE]"
}

function rewriteSseModel(res, requestedModel, signInHeader, models = currentCatalog() ?? FALLBACK_MODELS, wantsStream = false, idleMsOverride) {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", signInHeader)
  const ct = (headers.get("content-type") || "").toLowerCase()
  const isJson = ct.includes("application/json")
  const isSse = ct.includes("text/event-stream")
  const requestedId = String(requestedModel || "").split("/").pop()
  let responseModel = requestedModel
  const rewrite = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
    let changed = false
    if ("model" in obj) {
      const reported = models.find((entry) => entry.id === obj.model)
      if (reported) {
        responseModel = reported.id === requestedId ? requestedModel : reported.id
      }
      changed = obj.model !== responseModel
      if (changed) obj.model = responseModel
    }
    return changed
  }

  // 请求 stream:true 却收到 200 + JSON：客户端等的是 SSE 帧，原样回 JSON
  // 会被当空回复。折成单帧 SSE + [DONE]，并把非流式 message 转成 delta。
  if (wantsStream && isJson && res.status < 400) {
    return (async () => {
      const text = await res.text()
      headers.delete("content-length")
      headers.delete("content-encoding")
      headers.set("content-type", "text/event-stream; charset=utf-8")
      let obj = null
      try {
        obj = JSON.parse(text)
      } catch {}
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        const payload = String(text ?? "").trim()
        const frame = payload
          ? payload.split(/\r?\n/).map((l) => `data: ${l}`).join("\n") + "\n\n" + SSE_DONE_FRAME
          : SSE_DONE_FRAME
        return new Response(frame, { status: res.status, headers })
      }
      rewrite(obj)
      if (Array.isArray(obj.choices)) {
        obj.choices = obj.choices.map((c) => {
          if (c && typeof c === "object" && c.message && !c.delta) {
            const { message, ...rest } = c
            return { ...rest, delta: message, finish_reason: c.finish_reason ?? "stop" }
          }
          return c
        })
      }
      if (obj.object === "chat.completion") obj.object = "chat.completion.chunk"
      return new Response(`data: ${JSON.stringify(obj)}\n\n${SSE_DONE_FRAME}`, { status: res.status, headers })
    })()
  }

  if (!requestedModel || !res.body) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  if (isJson) {
    return (async () => {
      const text = await res.text()
      // res.text() 已解压：只要重建了 body，原压缩标记就失效。
      headers.delete("content-length")
      headers.delete("content-encoding")
      try {
        const obj = JSON.parse(text)
        if (rewrite(obj)) {
          return new Response(JSON.stringify(obj), { status: res.status, statusText: res.statusText, headers })
        }
      } catch {}
      return new Response(text, { status: res.status, statusText: res.statusText, headers })
    })()
  }
  if (!isSse) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  const idleMs = Number.isFinite(idleMsOverride) ? Math.max(0, Math.floor(idleMsOverride)) : streamIdleMs()
  const totalMs = streamTotalMs()
  let buf = ""
  let idleTimer = null
  let totalTimer = null
  let idleCtl = null
  const armIdle = () => {
    if (!idleMs) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      try {
        idleCtl?.error(new Error(`商汤小浣熊上游 ${Math.round(idleMs / 1000)}s 没有输出，已中断本次回答`))
      } catch {}
    }, idleMs)
    idleTimer.unref?.()
  }
  const kill = (reason) => {
    if (idleTimer) clearTimeout(idleTimer)
    if (totalTimer) clearTimeout(totalTimer)
    idleTimer = totalTimer = null
    try {
      idleCtl?.error(new Error(reason))
    } catch {}
  }
  const rewriteLine = (line) => {
    if (!line.startsWith("data:")) return line
    const dataStr = line.slice(5).trim()
    if (!dataStr || dataStr === "[DONE]") return line
    try {
      const obj = JSON.parse(dataStr)
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const raw = obj.code ?? obj.error?.code
        const code = raw == null ? "" : String(raw).trim()
        if (/^-?\d+$/.test(code) && !ENVELOPE_SUCCESS_CODES.has(code) && !obj.choices) {
          return "data: " + JSON.stringify({
            error: { message: vendorErrorText(obj, `code=${code}`), type: "api_error", code: Number(code) },
          })
        }
        if (rewrite(obj)) return "data: " + JSON.stringify(obj)
      }
    } catch {}
    return line
  }
  const stream = res.body.pipeThrough(
    new TransformStream({
      start(controller) {
        idleCtl = controller
        armIdle()
        if (totalMs) {
          totalTimer = setTimeout(() => {
            kill(`商汤小浣熊上游流式回答超过 ${Math.round(totalMs / 1000)}s 总时长上限，已中断（RACCOON_STREAM_TOTAL_MS 可调）`)
          }, totalMs)
          totalTimer.unref?.()
        }
      },
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ""
        if (!lines.length) return
        if (lines.some(sseFrameAlive)) armIdle()
        controller.enqueue(enc.encode(lines.map(rewriteLine).join("\n") + "\n"))
      },
      flush(controller) {
        if (idleTimer) clearTimeout(idleTimer)
        if (totalTimer) clearTimeout(totalTimer)
        buf += dec.decode()
        const tail = buf.replace(/\r$/, "")
        if (tail) {
          const line = rewriteLine(tail)
          controller.enqueue(enc.encode(line.startsWith("data:") ? line + "\n\n" : line + "\n"))
        }
      },
    }),
  )
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

const billCreditTimeoutMs = () => {
  if (process.env.RACCOON_BILL_CREDIT === "0") return 0
  const value = Number(process.env.RACCOON_BILL_CREDIT_TIMEOUT_MS)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 30_000) : 8_000
}

// ---- 请求级拒绝 → overflow：让路由组继续问下一个成员 ----------------------
//
// 小浣熊对「这次请求本身太大 / 太长」有时只回一句泛化的
// `Invalid request (type: invalid_request_error)`（gateway 的 413/400），
// 里面没有任何 magpie `tooLong()` 认得的字样（context length / prompt is too long /
// range of input length / 上下文超限 …）。magpie 因此按 `fail=other` 收尾：
// 路由组停在这个成员上，把 400 直接交给 agent，后面还有成员也不再问
// （实测 routing 日志：qwenwork-intl overflow → workbuddy-ai overflow →
//  raccoon other → 组就此结束，虽然 order 里还有 tdocs / trae-cn / workbuddy）。
//
// 这里在插件侧把「请求体确实很大 + 上游没给具体原因」的 400/413 归一成
// magpie 认得的 overflow 文案。只有确实发出去很大的 body 才改写（默认 8 MB），
// 小的 400 一个字都不动 —— 那才是真的参数错。
const OVERFLOW_HINT_BYTES = (() => {
  const n = Number(process.env.RACCOON_OVERFLOW_HINT_BYTES)
  return Number.isFinite(n) && n >= 0 ? n : 8_000_000
})()

/** magpie tooLongRe 里认得的那几句（子集，够用即可） */
const OVERFLOW_WORDS =
  /context[_ ]?length[_ ]?exceeded|prompt is too long|input is too long|context (length|limit|window) (exceeded|is exceeded)|maximum context length|too many (input |prompt )?tokens|range of input length should be|input token limit|上下文.{0,6}(超|过长)|超(过|出).{0,6}上下文/i

/** 上游只说「请求无效 / invalid request / bad request」这类泛化话 */
const VAGUE_REFUSAL =
  /^\s*(invalid request|bad request|请求无效|无效请求|请求参数错误|invalid_request_error|bad_request_error)\s*(\(|（|:|：|$)|"type"\s*:\s*"invalid_request_error"/i

function sentBytesOf(bodyText) {
  if (typeof bodyText !== "string" || !bodyText) return 0
  try {
    return typeof Buffer !== "undefined" ? Buffer.byteLength(bodyText, "utf8") : new TextEncoder().encode(bodyText).length
  } catch {
    return bodyText.length
  }
}

/**
 * 一个 400/413/422 的响应，是否其实是「请求太长」而被上游说成泛化错误。
 * 只有 body 真的很大（OVERFLOW_HINT_BYTES）才认，避免把真参数错当成 overflow。
 */
async function overflowInsteadOf(res, sentBytes) {
  if (!res || (res.status !== 400 && res.status !== 413 && res.status !== 422)) return res
  if (!(sentBytes >= OVERFLOW_HINT_BYTES)) return res
  const ct = (res.headers.get("content-type") || "").toLowerCase()
  if (!ct.includes("application/json")) return res
  let text = ""
  try {
    text = await res.text()
  } catch {
    return res
  }
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (OVERFLOW_WORDS.test(text)) return new Response(text, { status: res.status, statusText: res.statusText, headers })
  let said = text.trim()
  try {
    const obj = JSON.parse(said)
    said = String(obj?.error?.message ?? obj?.message ?? obj?.msg ?? said).trim()
  } catch {}
  if (!VAGUE_REFUSAL.test(said) && res.status !== 413) return new Response(text, { status: res.status, statusText: res.statusText, headers })
  const mb = (sentBytes / 1_000_000).toFixed(1)
  const message = `商汤小浣熊: 本次请求体 ${mb} MB 超出模型可接收长度（context length exceeded）—— 上游原话：${said || `HTTP ${res.status}`}`
  headers.set("content-type", "application/json; charset=utf-8")
  return new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
    status: 400,
    statusText: res.statusText,
    headers,
  })
}

function attachBillCredit(res, requestedModel, signInHeader, models, matcher, key, credential, account, wantsStream = false) {
  if (!key || !matcher || billCreditTimeoutMs() <= 0 || !res.ok || !res.body) return rewriteSseModel(res, requestedModel, signInHeader, models, wantsStream)
  let tracked = null
  const track = () => tracked ??= matcher.track(key, credential, account)
  const cancel = () => matcher.cancel(tracked)
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", signInHeader)
  const contentType = (headers.get("content-type") || "").toLowerCase()
  if (contentType.includes("application/json")) {
    return (async () => {
      const text = await res.text()
      let payload = null
      try { payload = JSON.parse(text) } catch {}
      if (!payload || responseCredit(payload) !== null) {
        cancel()
        return rewriteSseModel(new Response(text, { status: res.status, statusText: res.statusText, headers }), requestedModel, signInHeader, models, wantsStream)
      }
      const credit = await matcher.settle(track())
      if (credit !== null) addUsageCredit(payload, credit)
      return rewriteSseModel(new Response(JSON.stringify(payload), { status: res.status, statusText: res.statusText, headers }), requestedModel, signInHeader, models, wantsStream)
    })()
  }
  if (!contentType.includes("text/event-stream")) return rewriteSseModel(res, requestedModel, signInHeader, models, wantsStream)

  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  let usage = null
  let vendorCredit = null
  let done = false
  let doneSent = false
  let billed = false
  let waiting = null
  let responseModel = requestedModel
  const reader = res.body.getReader()
  const output = new ReadableStream({
    async pull(controller) {
      try {
        for (;;) {
          if (done) {
            if (!billed && vendorCredit === null) {
              waiting ??= matcher.settle(track())
              const credit = await waiting
              billed = true
              if (credit !== null) controller.enqueue(encoder.encode(`data: ${JSON.stringify(creditFrame(responseModel, credit, usage))}\n\n`))
            }
            cancel()
            if (!doneSent) {
              doneSent = true
              controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              return
            }
            controller.close()
            return
          }
          const { value, done: ended } = await reader.read()
          if (ended) {
            buffer += decoder.decode()
            done = true
          } else buffer += decoder.decode(value, { stream: true })
          const lines = ended ? [...buffer.split(/\r?\n/), ""] : buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ""
          const outputLines = []
          for (const line of lines) {
            if (line.startsWith("data:")) {
              const data = line.slice(5).trim()
              if (data === "[DONE]") {
                done = true
                continue
              }
              try {
                const payload = JSON.parse(data)
                usage = mergeUsage(usage, responseUsage(payload))
                const credit = responseCredit(payload)
                if (credit !== null) vendorCredit = credit
                if (typeof payload?.model === "string" && models.some((entry) => entry.id === payload.model)) responseModel = payload.model
              } catch {}
            }
            outputLines.push(line)
          }
          if (outputLines.length) {
            controller.enqueue(encoder.encode(outputLines.join("\n") + "\n"))
            return
          }
        }
      } catch (error) { cancel(); controller.error(error) }
    },
    async cancel(reason) { cancel(); await reader.cancel(reason).catch(() => {}) },
  })
  headers.delete("content-length")
  return rewriteSseModel(new Response(output, { status: res.status, statusText: res.statusText, headers }), requestedModel, signInHeader, models, wantsStream)
}

// ---- Usage, Check-in & Onboarding -------------------------------------------

async function apiGetJson(path, token, extraHeaders = {}, method = "GET") {
  const res = await raccoonFetch(`${mainOrigin()}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + stripBearer(token),
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  const refusal = credentialRefusal(payload, text)
  if (res.status === 401 || (res.ok && (refusal.empty || refusal.revoked))) {
    const reason = refusal.empty ? "请求缺少认证信息" : refusal.revoked ? "登录态已过期" : "HTTP 401"
    const err = new Error(vendorSaid(payload, reason, text, stripBearer(token)))
    err.status = 401
    err.signIn = refusal.revoked ? "expired" : "kept"
    throw err
  }
  if (!res.ok) {
    const err = new Error(vendorSaid(payload, `HTTP ${res.status}`, text, stripBearer(token)))
    err.status = res.status
    err.waf = isVolcWafBlock(res)
    throw err
  }
  if (refusal.code && refusal.code !== "0" && typeof payload?.code !== "object") {
    throw new Error(vendorSaid(payload, `code=${refusal.code}`, text, stripBearer(token)))
  }
  return payload?.data ?? payload ?? {}
}

function beijingTodayKey(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10)
}

// BILLS_V2_LIMIT and BILLS_V2_PAGES bound a read of /points/v2/bills: a page
// of 100 rows (v1's cap), and at most 5 pages (500 grants, over a year of
// daily grants). A read cut off there is marked full, as v1's one page was.
const BILLS_V2_LIMIT = 100
const BILLS_V2_PAGES = 5
const BILL_CREDIT_PAGE_LIMIT = 20

// incomeBillsV2 is the account's income bills from /points/v2/bills, the
// endpoint the vendor's desktop client reads them from: paging.limit, type
// and cursor in, items and next_cursor out, read page by page until no
// next_cursor comes back. /points/v1/bills answers 403 to every oauth
// sign-in (plugins #1833: 42 of 42, with or without a device id or the
// desktop headers) while v2 lists the same day's daily_grant. A cursor that
// comes back a second time (the vendor ignoring it) or a read cut off at
// BILLS_V2_PAGES is marked full: what it lists may leave grants out.
async function readBillsV2(token, type, maxPages = BILLS_V2_PAGES, pageLimit = 0) {
  const items = []
  const keys = new Set()
  const cursors = new Set()
  let cursor = ""
  for (let page = 0; page < maxPages; page++) {
    const limit = pageLimit > 0 ? pageLimit : maxPages === 1 && type === "all" ? BILL_CREDIT_PAGE_LIMIT : BILLS_V2_LIMIT
    const q = new URLSearchParams({ type, "paging.limit": String(limit) })
    if (cursor) q.set("cursor", cursor)
    const d = await apiGetJson(`/api/web/points/v2/bills?${q}`, token)
    if (!Array.isArray(d?.items)) throw new Error("v2 积分账单没有 items")
    for (const item of d.items) {
      const k = billKey(item)
      if (keys.has(k)) continue
      keys.add(k)
      items.push(item)
    }
    const next = d.next_cursor ?? d.paging?.next_cursor
    const nextCursor = next == null ? "" : String(next)
    if (!nextCursor || d.items.length === 0) return { items, full: false }
    if (cursors.has(nextCursor)) return { items, full: true }
    cursors.add(nextCursor)
    cursor = nextCursor
  }
  return { items, full: true }
}

// allBills is the account's grant (income) bills, from /points/v2/bills
// first (incomeBillsV2). v1 stays behind it for a sign-in v2 refuses: on v1
// the endpoint caps a page at 100 rows and ignores paging.offset; on a busy
// account the newest rows are all spends, so the grants a balance is made
// of fall out of view and the Credits window disappears. "type=income" asks
// the vendor for grants only (daily/reward/topup), which is what the window
// is built from. A vendor that refuses the filter keeps the old paged read.
// A v1 page that comes back full may have left grants out (offset is
// ignored, so there is no next page to read), so it is marked full: what it
// lists is then a floor, not every grant (plugins #1807).
// An expired sign-in is said at once; when every read fails, the error is
// v2's, the endpoint the vendor's own client reads.
async function allBills(token) {
  let first
  try {
    return await readBillsV2(token, "income")
  } catch (e) {
    if (e?.status === 401 || e?.waf) throw e
    first = e
  }
  try {
    const income = await apiGetJson(`/api/web/points/v1/bills?type=income&paging.limit=200&paging.offset=0`, token)
    if (Array.isArray(income?.items)) return { ...income, full: income.items.length >= 200 }
  } catch (e) {
    if (e?.status === 401) throw e
  }
  let bills = null
  try {
    for (const limit of [1000, 5000]) {
      bills = await apiGetJson(`/api/web/points/v1/bills?paging.limit=${limit}&paging.offset=0`, token)
      if (!Array.isArray(bills?.items)) break
      if (bills.items.length < limit) return bills
    }
  } catch (e) {
    if (e?.status === 401) throw e
    throw first
  }
  if (Array.isArray(bills?.items)) return { ...bills, full: true }
  throw first
}

// availablePoints is the account's balance. /points/v1/balance answers 403,
// to the vendor's own web page too (plugins #520), so a failure there reads
// the same number from /office/v3/setting_info. Balance stays first while it may come back:
// setting_info is the call the clients make on opening, and it can hand out
// the day's credits. An expired sign-in is said as such, not read again.
async function availablePoints(token) {
  let first
  try {
    const points = await apiGetJson("/api/web/points/v1/balance", token)
    const fields = parsePointBalance(points)
    const n = fields.available_points
    if (Number.isFinite(n)) {
      // daily_points is the daily-grant pool the vendor keeps itself (300/day,
      // each grant lasting 7 days). It includes remainders of grants already
      // past expire_at but not swept yet, so it is the authoritative "free
      // credits still left"; the bills only say when the next slice expires.
      const d = fields.daily_points
      return { avail: n, daily: Number.isFinite(d) ? d : null, fields }
    }
    first = new Error("balance has no available_points")
  } catch (e) {
    if (e?.status === 401) throw e
    first = e
  }
  let info
  try {
    info = await apiGetJson("/api/web/office/v3/setting_info", token)
  } catch (e) {
    if (e?.status === 401) throw e
    throw first
  }
  const fields = parsePointBalance(info)
  const n = fields.available_points
  if (!Number.isFinite(n)) throw first
  return { avail: n, daily: null, fields }
}

// The legacy filename still anchors the plugin's state directory. Observed
// balance high-water marks are no longer read or written as allowances.
const topBalanceFile = () =>
  process.env.RACCOON_TOP_BALANCE_FILE ||
  join(process.env.MAGPIE_CONFIG_DIR || join(homedir(), ".config", "magpie"), "raccoon-top-balance.json")

let balanceHistory = { file: "", mtimeMs: -1, rows: {} }

function readBalanceHistory() {
  const file = join(dirname(topBalanceFile()), "balance-history.json")
  try {
    const mtimeMs = statSync(file).mtimeMs
    if (balanceHistory.file === file && balanceHistory.mtimeMs === mtimeMs) return balanceHistory.rows
    const rows = JSON.parse(readFileSync(file, "utf8"))
    balanceHistory = {
      file,
      mtimeMs,
      rows: rows && typeof rows === "object" && !Array.isArray(rows) ? rows : {},
    }
  } catch {
    if (balanceHistory.file !== file) balanceHistory = { file, mtimeMs: -1, rows: {} }
  }
  return balanceHistory.rows
}

function historyBalance(account) {
  if (!account) return {}
  const history = readBalanceHistory()
  const wanted = `${PROVIDER_ID}|${account}`.toLowerCase()
  let latest = null
  for (const [key, rows] of Object.entries(history)) {
    if (key.toLowerCase() !== wanted || !Array.isArray(rows)) continue
    for (const row of rows) {
      const amount = Number(row?.amount)
      if (!Number.isFinite(amount)) continue
      const at = Date.parse(row?.at)
      if (Number.isFinite(at) && (!latest || at > latest.at)) latest = { amount, at }
    }
  }
  return latest ?? {}
}

// The daily pool: 300 credits granted per day, each slice lasting 7 days, so
// the ceiling the vendor's own rule implies is 2,100. The pool's limit is the
// unexpired daily grants the bills list (dailyPoolLimit); this ceiling is only
// what it falls back to when the bills can't say. The remaining side always
// comes from the vendor's daily_points, never from this arithmetic.
const DAILY_POOL_CAP = 2100

// dailyPoolLimit is what the daily pool holds when nothing of it is spent:
// the face value of its unexpired daily grants. On a day whose grant isn't
// claimed yet that is six grants (1,800), not seven, and a fixed 2,100 read
// the unclaimed 300 as spent (plugins #1807: 634 / 2100 where the vendor's
// bills say 334 / 1800). When the bills can't account for the pool - they
// weren't read, the page came back full and may have left grants out, or
// daily_points is over every unexpired grant they list (a grant past
// expire_at not swept yet) - the grants are unknown, not 0, and the limit
// falls back to the vendor's 2,100, never under what daily_points says is
// left.
function dailyPoolLimit(bills, dailyRemain, dailyUnexpired) {
  const known = Array.isArray(bills?.items) && !bills.full && dailyUnexpired >= dailyRemain
  return known ? dailyUnexpired : Math.max(DAILY_POOL_CAP, dailyRemain, dailyUnexpired)
}

async function queryUsage(token, account = "", capture = null) {
  const [balanceRead, entitlement, bills, spending] = await Promise.all([
    availablePoints(token).then((value) => ({ value }), (error) => ({ error })),
    apiGetJson("/api/web/auth/v1/entitlement_info", token).catch(() => null),
    allBills(token).catch(() => null),
    readBillsV2(token, "all", 1, BILLS_V2_LIMIT).catch(() => null),
  ])

  let pool = balanceRead.value
  let observedAt = ""
  if (!pool) {
    if (balanceRead.error?.signIn === "expired") throw balanceRead.error
    const previous = balanceRead.error?.waf ? historyBalance(account) : null
    if (!previous || !Number.isFinite(previous.at)) throw balanceRead.error
    pool = { avail: previous.amount, daily: null, fields: {} }
    observedAt = new Date(previous.at).toISOString()
  }

  const avail = pool.avail
  const spendingRows = spending?.items ?? (Array.isArray(bills?.items) && bills.items.some((item) => Number(item?.points) < 0) ? bills.items : [])
  const spendingComplete = spending ? !spending.full : spendingRows.length ? !bills?.full : true
  const consumption = summarizePointConsumption(spendingRows, { complete: spendingComplete })
  if (capture) {
    const dailyGrantRows = (bills?.items ?? []).filter((item) => String(item?.biz_type ?? "") === "daily_grant")
    capture.items = spending ? [...spendingRows, ...dailyGrantRows] : dailyGrantRows
    capture.complete = Boolean(spending && !spending.full)
  }

  // a daily_grant created today is the day's credits claimed: the claim
  // button (CLAIM_ACTION) goes, without waiting for the next day's check-in
  if (claimWaitsToday(account) && Array.isArray(bills?.items)) {
    const today = beijingTodayKey()
    if (bills.items.some((x) => String(x?.biz_type ?? "") === "daily_grant" && isCheckinGrantBill(x, today))) setClaimWait(account, "")
  }

  // entitlement_info answers 403 too (plugins #520): an unread plan is
  // left unsaid, not read as Free.
  const office = entitlement?.office ?? entitlement?.code ?? {}
  const proEnable = office?.pro_enable === true || entitlement?.code?.pro_enable === true
  const planType = office?.active_plan?.type || office?.plan_type || ""
  const plan = !entitlement ? undefined : proEnable ? (planType && planType !== "none" ? planType : "Pro") : "Free"
  const expireAt = office?.pro_expired_time || office?.active_plan?.subscription_expired_at || null

  // Sum only what the vendor actually reports as granted in bills.
  // If bills don't account for the current balance, report the balance with no window.
  let grantedFromBills = 0
  // The daily pool's unexpired grants are summed apart from the aggregate so
  // the window's limit can cover a larger grant schedule (300/day, 7 days).
  let dailyUnexpired = 0
  // Unexpired grants, for what each still holds (heldByGrants): daily ones
  // apart, since the vendor reports the daily pool's balance on its own.
  const live = []
  const expired = []
  const now = Date.now()
  for (const item of Array.isArray(bills?.items) ? bills.items : []) {
    const pts = Number(item?.points) || 0
    if (pts <= 0) continue
    const expStr = typeof item?.expire_at === "string" ? item.expire_at : ""
    const expMs = expStr ? Date.parse(expStr) : 0
    if (expMs > 0 && expMs <= now) {
      expired.push({ pts, expMs })
      continue
    }
    grantedFromBills += pts
    const daily = String(item?.biz_type ?? "") === "daily_grant" && expMs > now
    if (daily) dailyUnexpired += pts
    live.push({ pts, expMs: expMs > now ? expMs : Infinity, daily })
  }
  // A grant past its expire_at can still be in the balance: the vendor takes
  // what is left of it some time later, not at expire_at (plugins #936: a
  // 9,623 balance against 9,600 of unexpired grants). Until then the balance
  // is made of it too, so the latest expired grants are counted back in, the
  // newest first, only as far as the balance needs them.
  expired.sort((a, b) => b.expMs - a.expMs)
  for (const g of expired) {
    if (grantedFromBills >= avail) break
    grantedFromBills += g.pts
  }
  // What runs out next is what the soonest grant still holding credits
  // holds, not its face value (plugins #1776: a daily grant spent to 0 read
  // "300 即将过期" and weighed in routing). With the daily pool's balance
  // known, daily grants share daily_points and the rest share what is left
  // of the balance; without it, every grant shares the balance.
  const dailyKnown = typeof pool.daily === "number"
  const held = dailyKnown
    ? [
        ...heldByGrants(live.filter((g) => g.daily), pool.daily),
        ...heldByGrants(live.filter((g) => !g.daily), Math.max(0, avail - pool.daily)),
      ]
    : heldByGrants(live, avail)
  const next = nextToRunOut(held)
  const runsOutAt = next ? new Date(next.at).toISOString() : null
  const runsOut = next ? next.left : 0

  // The daily pool comes first when the vendor reports it: 300 credits a day,
  // each slice good for 7 days, read used / limit like the aggregate. It is
  // a detail (aside): the account goes on spending its other credits once
  // the pool is used up, so the aggregate Credits window is what routing
  // judges the account by (plugins #2152: 1,623 / 1,800 of the pool read the
  // account as 90% used while it had 9,259 of 12,300 credits left). What
  // lapses first still reaches routing: Credits carries runsOutAt / runsOut
  // for the soonest grant still holding credits (the daily pool's, as daily
  // grants share daily_points), which is what Use before expiry and Free
  // quota by expiry spend first (plugins #1178). The aside pool keeps its
  // own runsOutAt / runsOut for the card and the lapse reminder.
  const windows = []
  // A pool of 0 shows nothing: the account may have no daily grants at all,
  // and a "2,100 / 2,100 used" line would read the whole account as spent.
  // Credits then keeps its routing weight.
  const dailyRemain = typeof pool.daily === "number" && pool.daily > 0 ? pool.daily : null
  if (dailyRemain !== null) {
    // The limit is what the unexpired daily grants add up to, so what is used
    // is those grants less what the vendor says is left (dailyPoolLimit).
    const limit = dailyPoolLimit(bills, dailyRemain, dailyUnexpired)
    const usedPts = Math.max(0, limit - dailyRemain)
    const dailyNext = nextToRunOut(heldByGrants(live.filter((g) => g.daily), dailyRemain))
    windows.push({
      name: "每日积分池",
      used: limit > 0 ? (100 * usedPts) / limit : 0,
      display: `${usedPts} / ${limit}`,
      amount: usedPts,
      limit,
      unit: "credits",
      aside: true,
      ...(dailyNext ? { runsOutAt: new Date(dailyNext.at).toISOString(), runsOut: dailyNext.left } : {}),
    })
  }

  const settledTotal = Array.isArray(bills?.items) && !bills.full && grantedFromBills > 0 && grantedFromBills >= avail
  if (settledTotal) {
    const used = grantedFromBills - avail
    windows.push({
      name: "积分余额",
      used: (100 * used) / grantedFromBills,
      display: `${used} / ${grantedFromBills}`,
      amount: used,
      limit: grantedFromBills,
      limitSource: "complete-income-bills",
      unit: "credits",
      ...(runsOutAt ? { runsOutAt, runsOut } : {}),
    })
  } else {
    // A balance high-water mark is not an allowance. Without every income
    // bill, keep the routing window balance-only instead of inventing a
    // near-full percentage from the small decline since observation began.
    windows.push({
      name: "积分余额",
      balance: avail,
      unit: "credits",
      ...(observedAt ? { asOf: observedAt, partial: true } : {}),
      ...(runsOutAt ? { runsOutAt, runsOut } : {}),
    })
  }

  const details = componentPoolWindows(pool.fields)
  const spent = pointsSpentWindow(consumption)
  if (spent) details.push(spent)
  windows.push(...details)

  if (windows.length === details.length) {
    return {
      ...(plan ? { plan } : {}),
      ...(proEnable && expireAt ? { until: new Date(expireAt).toISOString() } : {}),
      balance: `${avail} credits`,
      windows,
      ...(spending || consumption.rows ? { consumption } : {}),
      ...(observedAt ? { observedAt, stale: true } : {}),
    }
  }
  return {
    ...(plan ? { plan } : {}),
    ...(proEnable && expireAt ? { until: new Date(expireAt).toISOString() } : {}),
    balance: `${avail} credits`,
    windows,
    ...(spending || consumption.rows ? { consumption } : {}),
    ...(observedAt ? { observedAt, stale: true } : {}),
  }
}

// heldByGrants says what each grant still holds of a balance. The bills give
// only a grant's face value (points), never what is left of it, and a busy
// account's spend bills can't all be read to settle them: a page holds at
// most 100 rows and paging.offset is ignored (see allBills). So spending is taken to draw on the grant that expires first (the
// vendor doesn't document its order; this is the order that wastes the
// least): the balance then sits in the grants that expire last. It is handed
// out from the grant that expires last backwards (one that never expires
// first), each holding at most its face value; what the grants can't hold
// (a remainder of a grant past expire_at not swept yet, or credits that came
// back outside income bills) is left out.
function heldByGrants(grants, balance) {
  let left = Math.max(0, Math.floor(Number(balance) || 0))
  return [...grants]
    .sort((a, b) => b.expMs - a.expMs)
    .map((g) => {
      const held = Math.min(g.pts, left)
      left -= held
      return { expMs: g.expMs, held }
    })
}

// nextToRunOut is when the soonest grant that still holds credits expires,
// and how much the grants expiring then hold, or null when none that
// expires holds any. A grant spent to 0 is passed over: nothing of it is
// lost, and RunsOutAt is when the soonest of what is left is lost.
function nextToRunOut(held) {
  let at = 0
  let left = 0
  for (const g of held) {
    if (g.held <= 0 || !Number.isFinite(g.expMs)) continue
    if (!at || g.expMs < at) {
      at = g.expMs
      left = g.held
    } else if (g.expMs === at) {
      left += g.held
    }
  }
  return at ? { at, left } : null
}

function usageAccount(a) {
  return String(a?.accountId || a?.uid || a?.phone || a?.name || "")
}

function checkInAccount(a) {
  return onboardingLedger.accountKey(a) || (a?.access ? `access:${a.access}` : "")
}

function sameStableAccount(left, right) {
  if (!left || !right) return false
  if (left.uid || right.uid) return !!left.uid && !!right.uid && String(left.uid) === String(right.uid)
  const leftClaims = decodeJwtClaims(left.access)
  const rightClaims = decodeJwtClaims(right.access)
  const leftUid = extractUserId(leftClaims)
  const rightUid = extractUserId(rightClaims)
  if (leftUid || rightUid) return !!leftUid && !!rightUid && leftUid === rightUid
  if (left.phone || right.phone) return !!left.phone && !!right.phone && String(left.phone) === String(right.phone)
  const leftAccess = stripBearer(left.access)
  const rightAccess = stripBearer(right.access)
  return !!leftAccess && !!rightAccess && leftAccess === rightAccess
}

function billKey(item) {
  return String(item?.bill_id || item?.biz_id || `${item?.created_at ?? ""}:${item?.points ?? 0}:${item?.event_name ?? ""}`)
}

function isCheckinGrantBill(item, today) {
  const pts = Number(item?.points) || 0
  if (pts <= 0) return false
  const createdAt = String(item?.created_at ?? "")
  if (createdAt.slice(0, 10) !== today) return false
  const biz = String(item?.biz_type ?? "")
  return !biz || biz === "daily_grant" || biz === "reward_grant"
}

const desktopOnboardingSettled = new Set()
const onboardingLedger = new OnboardingLedger(() => join(dirname(topBalanceFile()), "raccoon-onboarding.json"))

// CHECKIN_RECHECK_MS is when a check-in that found no daily grant today is
// asked again (its until): the grant can come later in the day, and a
// plugin's inactive is otherwise settled for the Beijing day from noon on.
const CHECKIN_RECHECK_MS = 30 * 60_000
const CLAIM_RETRY_STEPS_MS = Object.freeze([30 * 60_000, 60 * 60_000, 2 * 60 * 60_000, 4 * 60 * 60_000])
const CLAIM_CIRCUIT_ACCOUNT_LIMIT = 3
const CLAIM_CIRCUIT_PAUSE_MS = 30 * 60_000
const claimRetryState = new Map()
const claimCircuit = { accounts: new Set(), retryAt: 0 }

function claimRetryDelayMs(failures) {
  const index = Math.max(0, Math.min(CLAIM_RETRY_STEPS_MS.length - 1, Number(failures) - 1 || 0))
  return CLAIM_RETRY_STEPS_MS[index]
}

function claimRetryBlock(account, now = Date.now()) {
  if (claimCircuit.retryAt && claimCircuit.retryAt <= now) {
    claimCircuit.accounts.clear()
    claimCircuit.retryAt = 0
  }
  if (claimCircuit.retryAt > now) return { kind: "circuit", retryAt: claimCircuit.retryAt }
  const retryAt = Number(claimRetryState.get(account)?.retryAt) || 0
  return retryAt > now ? { kind: "account", retryAt } : null
}

function scheduleClaimRetry(account, { captchaRejected = false, now = Date.now() } = {}) {
  const failures = (Number(claimRetryState.get(account)?.failures) || 0) + 1
  let retryAt = now + claimRetryDelayMs(failures)
  claimRetryState.set(account, { failures, retryAt })
  if (captchaRejected && account) {
    claimCircuit.accounts.add(account)
    if (claimCircuit.accounts.size >= CLAIM_CIRCUIT_ACCOUNT_LIMIT) {
      claimCircuit.retryAt = Math.max(claimCircuit.retryAt, now + CLAIM_CIRCUIT_PAUSE_MS)
      retryAt = Math.max(retryAt, claimCircuit.retryAt)
    }
  }
  return retryAt
}

function clearClaimRetry(account, { captchaSolved = false } = {}) {
  claimRetryState.delete(account)
  if (captchaSolved) {
    claimCircuit.accounts.clear()
    claimCircuit.retryAt = 0
  }
}

function resetClaimRetries() {
  claimRetryState.clear()
  claimCircuit.accounts.clear()
  claimCircuit.retryAt = 0
}

// grantBillsToday are the income bills granted today (isCheckinGrantBill),
// read as the usage read reads them (allBills: the income filter first, so
// a busy account's spends don't push the day's grant out of view, as the
// newest 20 bills of every kind did). A read that fails throws.
async function grantBillsToday(token, today) {
  const bills = await allBills(token)
  if (!Array.isArray(bills?.items)) throw new Error("积分账单没有 items")
  return bills.items.filter((x) => isCheckinGrantBill(x, today))
}

// DAILY_CLAIM_HINT is where the day's credits are claimed by hand (plugins
// #2211). From 2026-12-09 Raccoon no longer grants them on its own: the
// user presses 「领取积分」 in the day's popup or 「每日积分领取」 under
// 资源用量 › 积分明细, before 24:00 Beijing time. The press is
// POST /api/web/points/v2/daily-claim/prepare, then an Aliyun captcha, then
// POST /api/web/points/v2/daily-claim with the claim token and the
// captcha's answer (captcha_param), as client 1.3.0 does it. The plugin
// runs that official browser flow automatically and keeps this manual path
// as the fallback when the browser or captcha rejects the attempt.
const DAILY_CLAIM_HINT =
  "今日每日积分待领取：请在今天 24:00 前到小浣熊客户端或网页版（https://www.xiaohuanxiong.com/work）「资源用量 › 积分明细」点「每日积分领取」，完成验证后到账"
const AUTO_DAILY_CLAIM_RETRY_HINT = "今日每日积分待领取：自动滑块未通过时会按退避自动重试，无需手动操作"
const manualClaimEnabled = () => process.env.RACCOON_MANUAL_CLAIM === "1"

// CLAIM_PAGE is where the day's credits are claimed: Raccoon's web app,
// whose sidebar opens the day's claim card on its own while they wait.
const CLAIM_PAGE = `${SITE}/work`

// CLAIM_ACTION opens the plugin's small manual-CAPTCHA window directly. An
// explicit click bypasses automatic backoff, but still uses the serial queue.
const CLAIM_ACTION = {
  id: "daily-claim",
  label: "验证并领取每日积分",
  labels: { zh: "手动验证领取", "zh-TW": "手動驗證領取", ja: "手動で認証して受け取る", de: "Manuell bestätigen und abholen" },
}

// CLAIM_OPENED is what the card says after the click.
const CLAIM_OPENED = {
  message:
    "Raccoon's web app is open in your browser. Signed in there as this account, press 「领取积分」 on the daily credits card, or 「每日积分领取」 under 「资源用量 › 积分明细」.",
  messages: {
    zh: "已在浏览器打开小浣熊网页版。确认登录的是这个账号，在每日积分卡片上点「领取积分」，或到「资源用量 › 积分明细」点「每日积分领取」。",
    "zh-TW": "已在瀏覽器打開小浣熊網頁版。確認登入的是這個帳號，在每日積分卡片上點「领取积分」，或到「资源用量 › 积分明细」點「每日积分领取」。",
    ja: "ブラウザで小浣熊のウェブ版を開きました。このアカウントでログインしていることを確かめて、デイリーポイントのカードの「领取积分」か、「资源用量 › 积分明细」の「每日积分领取」を押してください。",
    de: "Raccoons Web-App ist im Browser geöffnet. Dort mit diesem Konto angemeldet, drücke 「领取积分」 auf der Karte der Tagespunkte oder 「每日积分领取」 unter 「资源用量 › 积分明细」.",
  },
}

// claimWaiting is the Beijing day each account's credits were last seen
// waiting to be claimed (the check-in's claimable), "" when not, by
// usageAccount. It is kept on disk beside the top balances, so a restarted
// host still shows the button: magpie asks a captcha's check-in no more
// that day.
const claimWaiting = new Map()

const claimWaitFile = () => join(dirname(topBalanceFile()), "raccoon-daily-claim.json")
const claimDiagnosticFile = () => join(dirname(topBalanceFile()), "raccoon-claim-diagnostics.json")

function recordClaimDiagnostic(event) {
  if (process.env.RACCOON_CLAIM_DIAGNOSTICS === "0") return
  try {
    const row = {
      at: new Date().toISOString(),
      stage: String(event?.stage || "unknown").replace(/[^a-z0-9-]/gi, "").slice(0, 60) || "unknown",
    }
    for (const key of ["manual", "reuseCaptcha", "refreshClaim"]) {
      if (typeof event?.[key] === "boolean") row[key] = event[key]
    }
    for (const key of ["attempt", "status"]) {
      if (Number.isFinite(Number(event?.[key]))) row[key] = Number(event[key])
    }
    for (const key of ["code", "bizCode", "outcome"]) {
      if (["string", "number"].includes(typeof event?.[key])) row[key] = String(event[key]).slice(0, 80)
    }
    if (event?.detail) {
      row.detail = String(event.detail)
        .replace(/https?:\/\/[^\s)]+/gi, "<url>")
        .replace(/\b[\da-f]{8}-[\da-f-]{27,}\b/gi, "<id>")
        .replace(/\b1\d{10}\b/g, "<phone>")
        .replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>")
        .slice(0, 240)
    }
    void updateJsonFile(claimDiagnosticFile(), [], (stored) => {
      const rows = Array.isArray(stored) ? stored.slice(-199) : []
      rows.push(row)
      return rows
    }).catch(() => {})
  } catch {}
}

function readClaimWaits() {
  try {
    const raw = JSON.parse(readFileSync(claimWaitFile(), "utf8"))
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

// claimWaitsToday: the account's credits wait to be claimed today.
function claimWaitsToday(account) {
  if (!account) return false
  if (!claimWaiting.has(account)) {
    const day = readClaimWaits()[account]
    claimWaiting.set(account, typeof day === "string" ? day : "")
  }
  return claimWaiting.get(account) === beijingTodayKey()
}

// setClaimWait records the day the account's credits wait ("" for none),
// written through a temp file and a rename; a failed write keeps the
// memory copy.
function setClaimWait(account, day) {
  if (!account) return
  claimWaiting.set(account, day)
  try {
    void updateJsonFile(claimWaitFile(), {}, (stored) => {
      const all = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}
      if ((all[account] ?? "") === day) return all
      const next = { ...all }
      if (day) next[account] = day
      else delete next[account]
      return next
    }).catch(() => {})
  } catch {}
}

// dailyClaimOf is the day's claim as setting_info says it
// (daily_point_claim, which client 1.3.0 reads to open its claim popup):
// "claimable" (waits to be claimed), "claimed", or "" when the account's
// credits aren't claimed by hand or the answer says neither (the bills
// then decide, as before).
function dailyClaimOf(info) {
  const c = info?.daily_point_claim
  if (!c || typeof c !== "object" || c.enabled !== true) return ""
  return c.status === "claimable" || c.status === "claimed" ? c.status : ""
}

const claimInFlight = new Map()
const checkInInFlight = new Map()
let claimBrowserQueue = Promise.resolve()

function serializeDailyClaim(run) {
  const pending = claimBrowserQueue.then(run, run)
  claimBrowserQueue = pending.catch(() => {})
  return pending
}

async function runDailyClaim(a, runner, { forceSerial = false, manual = false, headedManual = false } = {}) {
  const key = checkInAccount(a)
  if (claimInFlight.has(key)) return claimInFlight.get(key)
  const run = async () => {
    const blocked = (manual || headedManual) ? null : claimRetryBlock(key)
    if (blocked) return { outcome: "backoff", ...blocked }
    try {
      const result = await runner({
        access: a.access,
        refresh: a.refresh || "",
        ...((manual || headedManual) ? { manualOnly: true } : {}),
        ...(headedManual ? { manualFallback: false, headless: false, manualTimeoutMs: 10 * 60_000 } : {}),
        ...(runner === claimDailyPoints ? { onDiagnostic: recordClaimDiagnostic } : {}),
      })
      if (result?.outcome === "claimed") clearClaimRetry(key, { captchaSolved: true })
      else if (result?.outcome === "done" || result?.outcome === "inactive") clearClaimRetry(key)
      else if (result?.outcome === "captcha" && result?.manualAction === "terms") clearClaimRetry(key)
      else if (result?.outcome === "captcha") {
        return { ...result, retryAt: scheduleClaimRetry(key, { captchaRejected: true }) }
      } else {
        throw new Error(result?.error || result?.message || "自动领取未返回有效结果")
      }
      return result
    } catch (error) {
      if (error?.status === 401 || error?.signIn === "expired") throw error
      const reason = String(error?.message ?? error ?? "")
      const captchaRejected = error?.captchaRejected === true || Number(error?.code) === 1000201 || /验证失败，请重新验证|阿里云验证码未接受滑块验证|captcha_invalid/i.test(reason)
      const retryAt = scheduleClaimRetry(key, { captchaRejected })
      if (error && (typeof error === "object" || typeof error === "function")) {
        try { error.claimRetryAt = retryAt } catch {}
      }
      throw error
    }
  }
  const pending = (runner === claimDailyPoints || forceSerial ? serializeDailyClaim(run) : Promise.resolve().then(run))
    .finally(() => { if (claimInFlight.get(key) === pending) claimInFlight.delete(key) })
  claimInFlight.set(key, pending)
  return pending
}

// performCheckIn calls setting_info, which the vendor's clients call on
// opening and which handed out the day's credits until Raccoon made them
// claimed by hand (plugins #2211), and claims each onboarding grant once.
// Where setting_info says the day's credits are claimed by hand
// (dailyClaimOf), that decides the day: claimable runs the official captcha
// claim flow, claimed is done.
// Otherwise setting_info answering is no proof of a grant (plugins #1809:
// accounts with no daily_grant today read "今日已签到"), so what it comes
// to is read from the income bills:
//   - a grant bill not there before the call: claimed, with its points;
//   - a daily_grant created today (Beijing day) already there: done;
//   - none today: inactive, said so, and asked again in 30 minutes (until);
//   - bills that can't be read after the call: failed, tried again later.
// A before-read that fails leaves only claimed from done untold: a grant
// today then reads done, never claimed.
async function performCheckIn(a, getAuth, save, claimRunner = claimDailyPoints, { serializeClaimRunner = false, headedManual = false } = {}) {
  const token = a.access
  const today = beijingTodayKey()
  const claimAccount = checkInAccount(a)

  // Snapshot today's grant bills before triggering setting_info so a second
  // check-in on the same day reports "done" rather than "claimed" again.
  let beforeKeys = null
  let beforeGrants = null
  try {
    beforeGrants = await grantBillsToday(token, today)
    beforeKeys = new Set(beforeGrants.map(billKey))
  } catch {}

  let settingInfoWaf = false
  let claim = ""
  try {
    claim = dailyClaimOf(
      await apiGetJson("/api/web/office/v3/setting_info", token, {
        ...desktopHeaders(),
        "X-Raccoon-Language": "zh",
      }),
    )
  } catch (error) {
    if (!error?.waf) throw error
    settingInfoWaf = true
  }
  // the card's claim button (CLAIM_ACTION) shows while they wait
  if (!settingInfoWaf) setClaimWait(usageAccount(a), claim === "claimable" ? today : "")

  const accountKey = a?.uid || a?.accountId || a?.access
  const legacyDesktopSettled = a?.onboardingSettled === true ||
    (a?.source === "desktop" && desktopOnboardingSettled.has(accountKey))
  const onboarding = await claimOnboarding({ ...a, onboardingSettled: legacyDesktopSettled }, {
    ledger: onboardingLedger,
    request: (path, headers) => apiGetJson(path, token, headers, "POST"),
    desktopHeaders,
  })
  const onboardingPts = onboarding.points
  const grantedTasks = onboarding.results.filter((result) => result.granted)
  const rewardGrantSuffix = (points) => points === undefined ? "" : ` +${formatPoints(points)}`
  const onboardingRewardText = (fallback = "") => {
    const details = grantedTasks.map((result) => result.label + rewardGrantSuffix(result.amountUnknown ? undefined : result.points))
    const unknown = grantedTasks.filter((result) => result.amountUnknown).map((result) => result.label)
    if (unknown.length) details.push(`到账金额以积分账单为准`)
    if (!details.length && fallback) details.push(fallback)
    if (onboarding.failures) details.push(`${onboarding.failures} 项首登奖励领取失败，下次签到自动重试`)
    if (onboarding.persistenceError) details.push("首登结算暂未写入磁盘，将在下次重试保存")
    return details.join("；")
  }
  const onboardingNotice = () => {
    const details = []
    if (onboarding.amountUnknown) details.push("首登奖励已确认发放，到账金额以积分账单为准")
    if (onboarding.failures) details.push(`${onboarding.failures} 项首登奖励领取失败，下次签到自动重试`)
    if (onboarding.persistenceError) details.push("首登结算暂未写入磁盘，已保留本次结果并将在下次重试保存")
    return details.join("；")
  }
  const dailyClaimFailure = (reason, { captchaRejected = false, retryAt } = {}) => {
    const nextRetryAt = retryAt ?? scheduleClaimRetry(claimAccount, { captchaRejected })
    const failureMessage = `${headedManual ? "手动" : "自动"}领取每日积分失败：${reason}；${(headedManual || manualClaimEnabled()) ? DAILY_CLAIM_HINT : AUTO_DAILY_CLAIM_RETRY_HINT}`
    return {
      outcome: "failed",
      ...(onboardingPts > 0 ? { credit: onboardingPts } : {}),
      message: [onboardingRewardText(), failureMessage].filter(Boolean).join("；"),
      until: new Date(nextRetryAt).toISOString(),
    }
  }
  const desktopSettled = onboarding.results.some((result) => result.key === "desktop_login_grant" && result.persisted)
    || onboardingLedger.read(a).desktop_login_grant > 1
  if (a?.source === "desktop" && onboarding.results.some((result) => result.key === "desktop_login_grant" && result.settled)) {
    desktopOnboardingSettled.add(accountKey)
  }
  if ((desktopSettled || legacyDesktopSettled) && a?.source !== "desktop" && save) {
    const latest = await getAuth().catch(() => undefined)
    const current = latest?.type === "oauth" && latest.access && sameStableAccount(a, latest) ? latest : null
    if (current) await save({ ...current, onboardingSettled: true }).catch(() => {})
  }

  const dailyGrantAlreadyToday = beforeGrants?.some((item) => String(item?.biz_type ?? "") === "daily_grant") === true
  if (dailyGrantAlreadyToday) {
    setClaimWait(usageAccount(a), "")
    clearClaimRetry(claimAccount)
  }

  if (!dailyGrantAlreadyToday && (claim === "claimable" || settingInfoWaf) && process.env.RACCOON_AUTO_CLAIM !== "0") {
    try {
      const result = await runDailyClaim(a, claimRunner, { forceSerial: serializeClaimRunner, headedManual })
      if (result?.outcome === "backoff") {
        return dailyClaimFailure(
          result.kind === "circuit"
            ? "多个账号连续未通过验证码，自动签到已全局暂停，本次未启动浏览器"
            : "该账号仍在自动签到退避期，本次未启动浏览器",
          { retryAt: result.retryAt },
        )
      }
      if (result?.outcome === "claimed") {
        setClaimWait(usageAccount(a), "")
        const dailyPoints = Number(result.grantedPoints)
        const hasDailyPoints = Number.isFinite(dailyPoints) && dailyPoints > 0
        const credit = (hasDailyPoints ? dailyPoints : 0) + onboardingPts
        const messages = []
        if (hasDailyPoints) messages.push(`每日积分 +${formatPoints(dailyPoints)}`)
        if (onboardingRewardText()) messages.push(onboardingRewardText())
        return {
          outcome: credit > 0 ? "claimed" : "done",
          ...(credit > 0 ? { credit } : {}),
          message: messages.join("；") || `今日每日积分已领取${onboardingNotice() ? `；${onboardingNotice()}` : ""}`,
          ...(result.expireAt ? { expiresAt: result.expireAt } : {}),
        }
      }
      if (result?.outcome === "done") {
        setClaimWait(usageAccount(a), "")
        if (onboardingPts > 0 || grantedTasks.length || onboarding.failures) {
          return {
            ...(onboardingPts > 0 ? { outcome: "claimed", credit: onboardingPts } : { outcome: "done" }),
            message: `${[onboardingRewardText(), "今日每日积分已领取"].filter(Boolean).join("；")}`,
          }
        }
        return { outcome: "done", message: "今日每日积分已领取" }
      }
      if (result?.outcome === "inactive") {
        claim = ""
        setClaimWait(usageAccount(a), "")
      } else if (result?.outcome === "captcha" && result?.manualAction === "terms") {
        return {
          outcome: "captcha",
          ...(onboardingPts > 0 ? { credit: onboardingPts } : {}),
          message: [onboardingRewardText(), result.message, DAILY_CLAIM_HINT].filter(Boolean).join("；"),
        }
      } else if (result?.outcome === "captcha") {
        return dailyClaimFailure(result.message || "未知验证码结果", { retryAt: result.retryAt })
      } else if (result?.outcome !== "inactive") {
        throw new Error(result?.error || result?.message || "自动领取未返回有效结果")
      }
    } catch (e) {
      if (e?.status === 401 || e?.signIn === "expired") throw e
      const reason = maskSaid(e?.message ?? String(e), token)
      return dailyClaimFailure(reason, { retryAt: e?.claimRetryAt ?? claimRetryBlock(claimAccount)?.retryAt })
    }
  }

  let after
  try {
    after = await grantBillsToday(token, today)
  } catch (e) {
    if (e?.status === 401) throw e
    // the onboarding grant answered for itself; the day's grant is unknown
    if (onboardingPts > 0 || grantedTasks.length) {
      return {
        ...(onboardingPts > 0 ? { outcome: "claimed", credit: onboardingPts } : { outcome: "done" }),
        message: `${onboardingRewardText()}` + (claim === "claimable" && !dailyGrantAlreadyToday ? `；${DAILY_CLAIM_HINT}` : ""),
      }
    }
    if (dailyGrantAlreadyToday) {
      return { outcome: "done", message: `今日已签到${onboardingNotice() ? `；${onboardingNotice()}` : ""}` }
    }
    if (claim === "claimable") return { outcome: "captcha", message: `${DAILY_CLAIM_HINT}${onboardingNotice() ? `；${onboardingNotice()}` : ""}` }
    if (claim === "claimed") return { outcome: "done", message: `今日每日积分已领取${onboardingNotice() ? `；${onboardingNotice()}` : ""}` }
    return {
      outcome: "failed",
      message: `读不到积分账单，无法确认今日是否已签到：${e?.message ?? String(e)}`,
    }
  }

  let newlyGranted = 0
  const newRewardBills = []
  const names = []
  after.forEach((item) => {
    if (beforeKeys?.has(billKey(item))) return
    // Without a before-snapshot an existing bill may predate this check-in.
    // Direct onboarding responses still stand on their own below.
    if (!beforeKeys) return
    if (String(item?.biz_type ?? "") === "reward_grant") {
      newRewardBills.push(item)
      return
    }
    const pts = Number(item?.points) || 0
    newlyGranted += pts
    const ev = String(item?.event_name || "积分发放")
    if (!names.includes(ev)) names.push(ev)
  })
  for (const item of newRewardBills) {
    const ev = String(item?.event_name || "积分发放")
    if (!names.includes(ev)) names.push(ev)
  }

  const rewards = reconcileOnboardingRewards(grantedTasks, newRewardBills)
  newlyGranted += rewards.totalPoints
  for (const result of grantedTasks.filter((result) => !result.amountUnknown && result.points > 0)) {
    if (!names.includes(result.label)) names.push(result.label)
  }

  const dailyGrantToday = after.some((item) => String(item?.biz_type ?? "") === "daily_grant")
  if (dailyGrantToday) {
    setClaimWait(usageAccount(a), "")
    clearClaimRetry(claimAccount)
  }

  const totalCredit = newlyGranted
  const reconciliationNotice = rewards.ambiguous ? "；首登响应与新增账单缺少平台关联，金额为下限估算，未重复相加" : ""
  const reconciliationFailure = (onboarding.failures ? `；${onboarding.failures} 项首登奖励领取失败，下次签到自动重试` : "") +
    (onboarding.persistenceError ? "；首登结算暂未写入磁盘，将在下次重试保存" : "")
  if (totalCredit > 0 || (!beforeKeys && grantedTasks.length)) {
    return {
      ...(totalCredit > 0 ? { outcome: "claimed", credit: totalCredit } : { outcome: "done" }),
      // the onboarding grant came, and the day's credits still wait
      message: `${names.join(" + ") || "首登奖励"}${totalCredit > 0 ? ` +${formatPoints(totalCredit)}` : "已发放，到账金额以积分账单为准"}` +
        reconciliationFailure + reconciliationNotice +
        (claim === "claimable" && !dailyGrantToday ? `；${DAILY_CLAIM_HINT}` : ""),
    }
  }
  if (claim === "claimable" && !dailyGrantToday) return { outcome: "captcha", message: `${DAILY_CLAIM_HINT}${onboardingNotice() ? `；${onboardingNotice()}` : ""}` }
  if (claim === "claimed") return { outcome: "done", message: `今日每日积分已领取${onboardingNotice() ? `；${onboardingNotice()}` : ""}` }
  if (dailyGrantToday) {
    return {
      outcome: "done",
      message: `今日已签到${onboardingNotice() ? `；${onboardingNotice()}` : ""}`,
    }
  }
  return {
    outcome: "inactive",
    message: `今日每日积分未入账：收入账单里还没有今天的每日发放（daily_grant）${onboardingNotice() ? `；${onboardingNotice()}` : ""}`,
    until: new Date(Date.now() + CHECKIN_RECHECK_MS).toISOString(),
  }
}

// ---- Sign-in flows ----------------------------------------------------------

function buildAuthorizeUrl(state) {
  const u = new URL("/code/authorize", mainOrigin())
  u.searchParams.set("login_source", "desktop")
  u.searchParams.set("appname", "办公小浣熊客户端")
  u.searchParams.set("state", state)
  return u.toString()
}

function parseCallbackInput(raw, expectedState) {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请输入回调链接或 Token")
  if (text.startsWith("{")) {
    const obj = JSON.parse(text)
    const access = stripBearer(obj?.access_token ?? obj?.accessToken)
    const refresh = stripBearer(obj?.refresh_token ?? obj?.refreshToken)
    if (!access) throw new Error("JSON 中缺少 access_token")
    return { direct: { access, refresh } }
  }
  if (text.split(".").length === 3 && !text.includes("://")) {
    return { direct: { access: stripBearer(text), refresh: "" } }
  }
  let u
  try {
    u = new URL(text)
  } catch {
    throw new Error("无效的回调链接或 Token 格式")
  }
  const code = (u.searchParams.get("code") || "").trim()
  const state = (u.searchParams.get("state") || "").trim()
  if (!code) throw new Error("回调链接中缺少授权码 code")
  if (expectedState && state && state !== expectedState) {
    throw new Error("回调链接 state 不匹配，请使用本次打开页面产生的回调链接")
  }
  return { code }
}

async function exchangeAuthCode(code) {
  const res = await raccoonFetch(`${authBase()}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  if (payload?.code === 200035) {
    throw new Error("授权码已失效，请重新发起网页登录")
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  const refresh = stripBearer(data?.refresh_token)
  if (!res.ok || !access || !refresh) {
    throw new Error(vendorErrorText(payload, `换取凭证失败 (HTTP ${res.status})`))
  }
  return { access, refresh }
}

async function toSuccessAuth(access, refresh, extra = {}) {
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  const expires = jwtExpiryMs(access)
  const phone = await accountPhoneOf(access)
  return {
    type: "success",
    access,
    refresh: refresh || "",
    expires,
    // accountId is the account's identity in magpie (its user-set name, proxy,
    // model picks and a gateway key's list hang off it), so it stays what main
    // computes; the phone is a separate field (`phone`, `cardName`) that usage
    // shows as the card's name.
    accountId: name || (uid ? `Raccoon-${uid}` : PROVIDER_NAME),
    ...(phone ? { phone, cardName: phone } : {}),
    uid: uid || "",
    ...(name ? { name } : {}),
    ...extra,
  }
}

async function browserSignIn(timeoutMs = 10 * 60 * 1000) {
  // The current authorize page accepts desktop loopback callbacks only with
  // a 64-character hex state and a 127.0.0.1 /auth/callback URL.
  const state = randomBytes(32).toString("hex")
  const url = new URL(buildAuthorizeUrl(state))
  url.searchParams.set("desktop_callback", "loopback")
  let complete, timer, origin, received = false, settled = false
  const done = new Promise((resolve) => { complete = resolve })
  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    complete(result)
    server.close()
    server.closeIdleConnections?.()
  }
  const server = createServer(async (req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
      })
      res.end(text)
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (req.headers.host !== origin || url.pathname !== "/auth/callback") return reply(404, "Not found")
    if (req.method !== "GET") return reply(405, "Method not allowed")
    const q = url.searchParams
    if (q.getAll("state").length !== 1 || q.get("state") !== state) return reply(400, "回调不属于本次登录，请回到原授权页重试。")
    if (settled || received) return reply(409, "本次回调已经处理，请回到 Magpie 查看结果。")
    if (q.get("error")) {
      reply(400, "登录未获授权，请回到 Magpie 重新登录。")
      finish({ type: "failed", error: "商汤小浣熊授权被拒绝，请重新登录" })
      return
    }
    const code = q.get("code") || ""
    if (q.getAll("code").length !== 1 || !code || code.length > 4096) return reply(400, "回调缺少有效授权码，请回到原授权页重试。")
    received = true
    try {
      const tokens = await exchangeAuthCode(code)
      if (settled) return reply(408, "登录已超时，请回到 Magpie 重新登录。")
      reply(200, "商汤小浣熊登录成功，可以关闭此页并返回 Magpie。")
      finish(await toSuccessAuth(tokens.access, tokens.refresh))
    } catch (e) {
      reply(502, "登录未完成，请返回 Magpie 查看错误并重新登录。")
      finish({ type: "failed", error: e?.message ?? String(e) })
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  origin = `127.0.0.1:${server.address().port}`
  url.searchParams.set("redirect", `http://${origin}/auth/callback`)
  timer = setTimeout(() => finish({ type: "failed", error: "商汤小浣熊登录超时，请重新登录" }), timeoutMs)
  timer.unref?.()
  return {
    url: url.toString(),
    instructions: "在浏览器完成商汤小浣熊登录并确认授权后，会自动返回此处；无需填写短信验证码或复制网页地址。",
    method: "auto",
    async callback() { return await done },
  }
}

function manualSignIn() {
  const state = randomUUID()
  const url = buildAuthorizeUrl(state)
  return {
    url,
    instructions:
      "在浏览器完成商汤小浣熊登录后，复制地址栏或弹窗跳转的 office-raccoon://auth/callback?code=... 链接粘贴到下方（也支持直接粘贴 JWT access_token）：",
    method: "code",
    async callback(input) {
      try {
        const parsed = parseCallbackInput(input, state)
        const tokens = parsed.direct ? parsed.direct : await exchangeAuthCode(parsed.code)
        return await toSuccessAuth(tokens.access, tokens.refresh)
      } catch (e) {
        return { type: "failed", error: e?.message ?? String(e) }
      }
    },
  }
}

function desktopSignIn() {
  return {
    url: "",
    instructions: "直接复用本机商汤小浣熊客户端的实时登录态（只读，不写入桌面端文件）。",
    method: "auto",
    async callback() {
      // A new seat takes the account the app holds now, and its token, and
      // keeps them on its own record: the app is signed in to one account at
      // a time and drops the previous one's token as soon as it rotates off
      // disk. Only the app's own account is offered here, so a seat is never
      // quietly handed some other account's credentials.
      const d = readDesktopAuth()
      if (!d) {
        return {
          type: "failed",
          error: `未检测到本机商汤小浣熊登录态（已查找 ${desktopAuthCandidates().join("、")}）`,
        }
      }
      if (isStale(d, EARLY_MS)) {
        return { type: "failed", error: "商汤小浣熊桌面端登录态已过期，请先打开商汤小浣熊客户端重新登录" }
      }
      // the app's own token reads the phone too, so a seat added here is named
      // like one signed in through the browser
      const phone = await accountPhoneOf(d.access)
      return {
        type: "success",
        access: d.access,
        refresh: "",
        expires: d.expires,
        source: "desktop",
        accountId: d.name || PROVIDER_NAME,
        ...(phone ? { phone, cardName: phone } : {}),
        uid: d.uid || "",
      }
    },
  }
}

// ---- conversation identity --------------------------------------------------
//
// Raccoon's own desktop client names every chat request by its conversation and
// its turn: X-RACCOON-Session-ID stays the same across a conversation, and
// X-RACCOON-Turn-ID is new for each message the user sends. The session comes
// from the host through the chat.headers hook (magpie and OpenCode 1.x) or a
// session header magpie already sends; when the host names none, it is derived
// from the account and the conversation's first user message, which later turns
// repeat.

const RACCOON_SESSION_HEADER = "x-magpie-raccoon-session"
const INBOUND_SESSION_HEADERS = [
  RACCOON_SESSION_HEADER,
  "x-magpie-session",
  "x-opencode-session",
  "x-session-id",
  "session_id",
  "session-id",
  "x-session-affinity",
  "x-conversation-id",
]

// uuidish is a version 4 UUID made of a hash's first 16 bytes, the shape the
// desktop client's ids have.
function uuidish(seed) {
  const b = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
}

function sessionFromHeaders(headers) {
  try {
    const h = new Headers(headers ?? {})
    for (const name of INBOUND_SESSION_HEADERS) {
      const value = String(h.get(name) ?? "").trim()
      // magpie's synthetic session (a hash of the first user message) names no
      // conversation: it is skipped, as the built-in clients skip it.
      if (value && !/^magpie-[0-9a-f]{24}$/.test(value)) return value.slice(0, 128)
    }
  } catch {}
  return ""
}

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return textOfContent(messages.find((message) => message?.role === "user")?.content).trim()
}

// sessionFor is the conversation id one request goes out under: the session the
// host names, or, when it names none, one derived from the account and the
// conversation's first user message so every turn of that conversation reuses
// the same id.
function sessionFor(headers, body, account) {
  const host = sessionFromHeaders(headers)
  if (host) return host
  const stamp = conversationStamp(body, account)
  return stamp ? derivedSessionOf(stamp) : ""
}

// derivedSessionOf names a conversation the host gave no session for, in the
// plain UUID shape the desktop client's fallback session id has.
function derivedSessionOf(stamp) {
  return uuidish(`raccoon-session|${stamp}`)
}

// conversationStamp is what a conversation's session id is derived from when
// the host names none: the account and the first user message every later turn
// repeats.
function conversationStamp(body, account) {
  const first = firstUserText(body)
  if (!account || !first) return ""
  return `${account}\0${first}`
}

// turnOf is the message a request answers: the user messages count, so the
// tool-call steps of one turn share an id and the next message the user sends
// gets a new one. The shape is the desktop client's fallback,
// <session>-turn-<n>, used when the host sends no turn id.
function turnOf(session, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const users = messages.filter((message) => message?.role === "user")
  if (!users.length) return ""
  return `${session}-turn-${users.length}`
}

// ---- Plugin export ----------------------------------------------------------

export const RaccoonAuthPlugin = async ({ client, magpie, claimRunner } = {}, options = {}) => {
  const usageFailures = new Map()
  const usageInFlight = new Map()
  // 请求体无损去重默认开；显式关闭（magpie 插件选项 body_dedupe=false）才不做。
  const dedupeOn = () => {
    try { return magpie?.option?.(PROVIDER_ID, "body_dedupe") !== false } catch { return true }
  }
  const headedManualOn = () => {
    try {
      const value = magpie?.option?.(PROVIDER_ID, "headed_manual_claim")
      if (typeof value === "boolean") return value
    } catch {}
    return options?.headed_manual_claim === true
  }
  const pointsHistory = () => join(dirname(topBalanceFile()), "raccoon-points-history.json")
  const hostPointsHistory = () => join(dirname(topBalanceFile()), "balance-history.json")
  const configDir = () => dirname(topBalanceFile())
  const authFile = () => join(configDir(), "plugin-auth.json")
  const checkinFile = () => join(configDir(), "plugin-checkin.json")
  const settingsFile = () => join(configDir(), "settings.json")
  const dailyStatsFile = () => join(configDir(), "raccoon-daily-stats.json")
  let pointsServer = null
  let pointsStarting = null
  let pointsClosed = false
  let pointsClose = null
  const pointsAbort = new AbortController()
  const overview = ({ account = "", now = Date.now() } = {}) => {
    const uid = resolveAccountUid(authFile(), account)
    return {
      now: new Date(now).toISOString(),
      checkin: readCheckinSummary({ authFile: authFile(), checkinFile: checkinFile(), settingsFile: settingsFile(), statsFile: dailyStatsFile(), now, account: uid }),
      ...dailyBillSnapshot(dailyStatsFile(), { account: uid, now }),
      autoClaim: process.env.RACCOON_AUTO_CLAIM !== "0",
    }
  }
  // 签到 / 手动领取完成后立刻重写页面快照：宿主是在 hook 返回之后才写 plugin-checkin.json 的，
  // 所以在稍后的几个时间点各刷一次，避免面板要等到下一次 usage 查询才更新（同步慢）。
  const refreshPointsSnapshot = () => {
    if (!magpie) return
    try { writePointsPanelSnapshot(pointsHistory(), undefined, hostPointsHistory(), overview) } catch {}
  }
  const schedulePointsSnapshotRefresh = () => {
    for (const delay of [250, 1000, 2500, 6000]) {
      const timer = setTimeout(refreshPointsSnapshot, delay)
      timer?.unref?.()
    }
  }
  if (magpie) {
    const port = Number(options?.port ?? process.env.RACCOON_POINTS_PAGE_PORT ?? 34783)
    const history = pointsHistory()
    pointsStarting = startPointsPage({ port, file: history, hostFile: hostPointsHistory(), overview, signal: pointsAbort.signal, onStatus: ({ state }) => {
      if (state === "waiting") void client.app?.log?.({ body: { service: PROVIDER_ID, level: "warn", message: "积分趋势页面正在等待旧宿主释放端口，释放后会自动恢复" } })
      if (state === "ready") void client.app?.log?.({ body: { service: PROVIDER_ID, level: "info", message: "积分趋势页面已恢复" } })
    } })
    void pointsStarting.then((server) => {
      if (pointsClosed) {
        void server.close()
        return
      }
      pointsServer = server
      server.on("error", (error) => {
        void client.app?.log?.({ body: { service: PROVIDER_ID, level: "error", message: `积分趋势服务错误：${error?.message || error}` } })
      })
    }, (error) => {
      void client.app?.log?.({ body: { service: PROVIDER_ID, level: "error", message: `积分趋势服务启动失败：${error?.message || error}` } })
    })
    writePointsPanelSnapshot(history, undefined, hostPointsHistory(), overview)
  }
  const billCredits = new BillCreditMatcher(async (credential) => await readBillsV2(credential.access, "all", 1), {
    timeoutMs: billCreditTimeoutMs(),
  })
  const saveAuth = async (next) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: next })
    } catch {}
  }

  async function readUsage(a) {
    const key = a.access
    const cached = usageFailures.get(key)
    if (cached && cached.until > Date.now()) throw cached.error
    if (cached) usageFailures.delete(key)
    if (usageInFlight.has(key)) return usageInFlight.get(key)
    const capture = {}
    const pending = queryUsage(a.access, usageAccount(a), capture)
      .then(async (result) => {
        usageFailures.delete(key)
        if (magpie && !result.stale) {
          const amount = Number.parseFloat(String(result.balance ?? "").replace(/,/g, ""))
          if (Number.isFinite(amount)) await recordBalancePoint(pointsHistory(), usageAccount(a), amount)
          if (capture.items) await recordDailyStats(dailyStatsFile(), a, capture)
          writePointsPanelSnapshot(pointsHistory(), undefined, hostPointsHistory(), overview)
        }
        return result
      })
      .catch((error) => {
        if (error?.waf) usageFailures.set(key, { error, until: Date.now() + 60_000 })
        throw error
      })
      .finally(() => usageInFlight.delete(key))
    usageInFlight.set(key, pending)
    return pending
  }

  // ── 「立即签到」按钮（页面 → 插件）：队列 ───────────────────────────────────
  // 页面受 CSP 限制（connect-src 'none'）无法直接访问本地服务，只能用 magpie.options.set 写插件选项；
  // magpie 保存带 provider 的插件选项后会重启插件宿主（internal/plugin/page.go SetPageOptions → SetOptions）。
  // 单槽 options.checkinRequest 会被下一次点击覆盖（连点多个只成功第一个）→ 页面改把每个请求
  // 追加进 options.checkinRequests 数组；这里启动时按 id 去重、逐条串行处理（已处理 id 落文件，重启不丢）。
  const checkinRequestFile = () => join(configDir(), "raccoon-checkin-request.json")
  const handledCheckinIds = () => {
    try {
      const j = JSON.parse(readFileSync(checkinRequestFile(), "utf8"))
      if (Array.isArray(j?.handled)) return new Set(j.handled.map(String))
      if (j?.id) return new Set([String(j.id)])
    } catch {}
    return new Set()
  }
  const saveHandledCheckinIds = (ids, last) => {
    try { writeFileSync(checkinRequestFile(), JSON.stringify({ handled: [...ids].slice(-80), at: Date.now(), uid: String(last?.uid || "").slice(0, 80) })) } catch {}
  }
  const handleCheckinRequests = async () => {
    const list = []
    if (Array.isArray(options?.checkinRequests)) list.push(...options.checkinRequests)
    if (options?.checkinRequest && typeof options.checkinRequest === "object") list.push(options.checkinRequest)
    const handled = handledCheckinIds()
    const pending = []
    for (const request of list) {
      if (!request || typeof request !== "object") continue
      const id = String(request.id || "").slice(0, 64)
      const at = Number(request.at || 0)
      if (!id || !Number.isFinite(at) || Date.now() - at > 120_000 || Date.now() - at < -60_000) continue
      if (handled.has(id)) continue
      handled.add(id)
      pending.push({ id, uid: String(request.uid || "").slice(0, 80) })
    }
    if (!pending.length) return
    let auth = null
    try { auth = JSON.parse(readFileSync(authFile(), "utf8")) } catch {}
    for (const request of pending) {
      const record = Object.entries(auth || {}).find(([key, value]) => (key === "raccoon" || key.startsWith("raccoon#")) && request.uid && (String(value?.uid || "") === request.uid || String(value?.accountId || "") === request.uid))?.[1]
      if (!record) continue
      const a = { ...record, type: record.type || "oauth" }
      const getAuth = async () => record
      try {
        await performCheckIn(a, getAuth, saveAuth, claimRunner, {
          serializeClaimRunner: options?.serializeClaimRunner === true,
          headedManual: headedManualOn(),
        })
      } catch {}
      saveHandledCheckinIds(handled, request)
    }
    schedulePointsSnapshotRefresh()
  }

  // ── 「自动签到」列按钮（页面 → 插件）────────────────────────────────────────
  // host 的 PluginCheckinOn：settings.pluginCheckins.raccoon === true 才开启（默认关）。
  // 点某账号的「未开启」→ pluginCheckins.raccoon=true，并把其他账号写进 settings.checkinOff
  // （host 的「该账号不参加每日签到」名单，键 raccoon|<auth key>），该账号成为唯一开启的。
  // 再点「已开启」→ 把它写进 checkinOff 关掉。全都关了就把总开关也关回去。
  const checkinToggleFile = () => join(configDir(), "raccoon-checkin-toggle.json")
  const handleCheckinToggle = async () => {
    const t = options?.checkinToggle
    if (!t || typeof t !== "object") return
    const id = String(t.id || "").slice(0, 64)
    const at = Number(t.at || 0)
    if (!id || !Number.isFinite(at) || Date.now() - at > 120_000 || Date.now() - at < -60_000) return
    try { const j = JSON.parse(readFileSync(checkinToggleFile(), "utf8")); if (j?.id === id) return } catch {}
    try { writeFileSync(checkinToggleFile(), JSON.stringify({ id, at, key: String(t.key || "").slice(0, 80), on: t.on === true })) } catch {}
    const key = String(t.key || "")
    let auth = {}
    try { auth = JSON.parse(readFileSync(authFile(), "utf8")) } catch {}
    const keys = Object.keys(auth).filter((k) => k === "raccoon" || k.startsWith("raccoon#"))
    if (!keys.includes(key)) return
    let s = {}
    try { s = JSON.parse(readFileSync(settingsFile(), "utf8")) } catch {}
    if (!s || typeof s !== "object" || Array.isArray(s)) s = {}
    const off = new Set(Array.isArray(s.checkinOff) ? s.checkinOff.filter((x) => typeof x === "string") : [])
    const wasOn = s.pluginCheckins?.raccoon === true
    if (t.on === true) {
      if (!wasOn) for (const k of keys) off.add(`raccoon|${k}`)
      s.pluginCheckins = { ...(s.pluginCheckins || {}), raccoon: true }
      off.delete(`raccoon|${key}`)
    } else {
      off.add(`raccoon|${key}`)
      if (!keys.some((k) => !off.has(`raccoon|${k}`))) s.pluginCheckins = { ...(s.pluginCheckins || {}), raccoon: false }
    }
    s.checkinOff = [...off]
    try { writeFileSync(settingsFile(), JSON.stringify(s, null, 2)) } catch {}
    schedulePointsSnapshotRefresh()
  }
  if (magpie) {
    const timer = setTimeout(() => { void handleCheckinRequests(); void handleCheckinToggle() }, 600)
    timer?.unref?.()
  }

  return {
    async close() {
      pointsClose ??= (async () => {
        pointsClosed = true
        pointsAbort.abort()
        if (pointsStarting) await pointsStarting.then((server) => server.close(), () => {})
        else await pointsServer?.close()
        await flushJsonFileWrites()
      })()
      await pointsClose
    },
    // the conversation a request belongs to, for the loader's fetch to name
    // its session and turn with
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER_ID || !input?.sessionID || !output?.headers) return
      const session = String(input.sessionID).trim()
      if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return
      output.headers[RACCOON_SESSION_HEADER] = session.slice(0, 128)
    },
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM,
        api: llmBase(),
        ...was,
        models: { ...configModels(), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        return await (async () => {
        try {
          let token = ""
          if (auth?.type === "oauth" && (auth.access || auth.source === "desktop")) {
            const { a } = await currentAuth(client, auth)
            token = a.access
          }
          const ms = await fetchLiveModels(token)
          if (!ms.length) return fellBack(provider.models)
          return Object.fromEntries(ms.map((m) => [m.id, runtimeModel(provider, m)]))
        } catch {
          // the defaults aren't this account's list: magpie keeps the one
          // it read last, or takes the account to serve every model
          return fellBack(provider.models)
        }
        })()
      },
    },
    auth: {
      provider: PROVIDER_ID,
      refreshLead: LEAD_MS,
      options: [
        {
          key: "body_dedupe",
          label: "请求体无损去重",
          description: "（默认开）只折叠可证明重复的消息（相邻语义全等 / 重复 system），不丢信息；小浣熊按输入 token 计积分，重复部分不再重复扣费。",
          default: true,
        },
        {
          key: "headed_manual_claim",
          label: "有头手动签到",
          description: "开启后，每日签到会打开可见的浏览器窗口，由你手动完成安全验证并领取积分，最多等待 10 分钟；关闭时使用自动滑块。自动滑块经常被验证码拒绝时建议开启。",
          default: false,
        },
      ],
      async refresh(auth) {
        return await (async () => {
        if (auth?.type !== "oauth" || !auth.access || !canRefresh(auth)) return undefined
        const { a, didRenew } = await currentAuth(client, auth, true, { host: true })
        // handed to magpie, which saves what this gives (plugins#1909)
        unsaved.delete(auth.refresh)
        if (!didRenew) return undefined
        // An account stored by an older version was named by `Raccoon-pu-…`;
        // its renewal is where the phone can still be read and put on the card.
        const phone = await accountPhoneOf(a.access)
        return {
          access: a.access,
          refresh: a.refresh,
          expires: a.expires,
          ...(a.uid ? { uid: a.uid } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(phone ? { phone, cardName: phone } : {}),
        }
        })()
      },
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" && !magpie) return {}
        return {
          baseURL: llmBase(),
          apiKey: "raccoon",
          async fetch(input, init = {}) {
            return await (async () => {
            const req = input instanceof Request ? input : null
            let bodyText = init?.body
            if (bodyText === undefined && req) {
              try {
                bodyText = await req.clone().text()
              } catch {
                bodyText = undefined
              }
            }
            let parsedBody = null
            try {
              parsedBody = typeof bodyText === "string" ? JSON.parse(bodyText) : null
            } catch {}
            const requestedModel = typeof parsedBody?.model === "string" ? parsedBody.model : ""
            const wantsStream = parsedBody?.stream === true
            // magpie#7668: direct probes saw SenseNova 6.8 Flash reject
            // a replayed `reasoning` alias on stream and non-stream chat, with
            // equal/different values, and on any message role — but that is
            // what the probes saw, not what this code does. Only an assistant
            // turn carrying both `reasoning` and `reasoning_content` is
            // rewritten below; a lone `reasoning` is real reasoning text and
            // is left intact, and user/tool turns are never touched. Magpie
            // core keeps `reasoning_content` and drops only `reasoning`, so
            // the reasoning text survives. Exact ids measured with that 400;
            // an id-parts test would also match never-measured ids.
            const modelName = String(requestedModel).split("/").pop() || ""
            const inScope = FLASH68_RACCOON_IDS.has(modelName.toLowerCase())
            let chatPath = false
            try {
              chatPath = new URL(req?.url ?? String(input), "http://localhost").pathname.endsWith("/chat/completions")
            } catch {}
            if (inScope && Array.isArray(parsedBody.messages) && chatPath) {
              let changed = false
              for (const message of parsedBody.messages) {
                // A lone `reasoning` carries real thinking (pi sends it that
                // way); only drop the replayed alias when reasoning_content
                // is present too, as magpie#7668 measured.
                if (message && typeof message === "object" && message.role === "assistant" && Object.hasOwn(message, "reasoning") && Object.hasOwn(message, "reasoning_content")) {
                  delete message.reasoning
                  changed = true
                }
              }
              if (changed) {
                bodyText = JSON.stringify(parsedBody)
                parsedBody = JSON.parse(bodyText)
              }
            }

            let a
            let didRenew = false
            try {
              const latest = await getAuth()
              if (magpie && (latest?.type !== "oauth" || (latest.source !== "desktop" && !stripBearer(latest.access)))) {
                return missingAuthorization()
              }
              ;({ a, didRenew } = await currentAuth(client, latest, false, { getAuth }))
            } catch (e) {
              const expired = e?.signIn === "expired"
              return new Response(
                JSON.stringify({
                  error: {
                    message: e?.message ?? String(e),
                    type: expired ? "authentication_error" : "api_error",
                  },
                }),
                {
                  status: expired ? 401 : 502,
                  headers: {
                    "Content-Type": "application/json",
                    "X-Magpie-Sign-In": expired ? "expired" : "kept",
                  },
                },
              )
            }
            // The levels a model takes come from the catalog. Warm it here, and
            // again when the base URL changed, so a request that arrives before
            // any model listing still gets levelled.
            await warmCatalog(a.access)
            const models = currentCatalog() ?? FALLBACK_MODELS
            const thinking = thinkingOf(requestedModel, models)
            if (thinking) {
              const levelled = applyThinkingLevel(bodyText, thinking)
              if (levelled) bodyText = levelled
            }
            if (dedupeOn()) {
              const slimmed = slimChatBody(bodyText)
              if (slimmed !== null) {
                bodyText = slimmed
                parsedBody = JSON.parse(bodyText)
              }
            }
            const withUsage = requestPointCredit(bodyText)
            if (withUsage) {
              bodyText = withUsage
              parsedBody = JSON.parse(bodyText)
            }

            let creditKey = ""
            let creditAccount = ""
            const sendOnce = (cred, attempt = 0) => {
              // the conversation is read from what the host sent; what goes
              // to Raccoon is the desktop client's own headers, never the
              // host's or the agent's (an agent's User-Agent, a stray x-api-key)
              const session = sessionFor(new Headers(init?.headers ?? req?.headers), parsedBody, cred?.uid || cred?.accountId || "")
              const headers = new Headers(clientChatHeaders())
              if (wantsStream) headers.set("Accept", "text/event-stream")
              headers.set("Authorization", "Bearer " + cred.access)
              headers.set("X-RACCOON-Call-Kind", "session_turn")
              if (attempt > 0) headers.set("X-RACCOON-Retry-Attempt", String(attempt))
              if (session) {
                headers.set("X-RACCOON-Session-ID", session)
                const turn = turnOf(session, parsedBody)
                if (turn) {
                  headers.set("X-RACCOON-Turn-ID", turn)
                  creditKey = `${session}:${turn}`
                  creditAccount = cred?.uid || cred?.accountId || cred?.access
                }
              }
              // 显式 chat 超时优先；否则非流式吃 600s 兜底（流式由 idle+total
              // 看门狗管，不加请求级计时器）。
              const timeoutMs = chatTimeoutMs() || (!wantsStream ? nonStreamTimeoutMs() : 0)
              const signal = init?.signal ?? req?.signal
              const timed =
                timeoutMs > 0 && !signal
                  ? AbortSignal.timeout(timeoutMs)
                  : timeoutMs > 0 && signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
                    : signal
              return raccoonFetch(req ? req.url : input, {
                ...init,
                method: init?.method ?? req?.method ?? "POST",
                headers,
                body: bodyText,
                signal: timed,
              })
            }

            // ---- 稳定性保护链：pacing 节流 → 熔断闸 → 出网 →
            // 401 刷新重试 → 429/5xx 退避重试 → 归一 Retry-After → 空 body 补文案。
            const accountKey = a?.uid || a?.accountId || "raccoon"
            const maxRetries = retryMax()
            let res = null
            let refusal = null
            let signInState = "kept"
            let attempt = 0
            let retried429 = 0

            while (true) {
              const breaker = breakerCheck(accountKey)
              if (!breaker.allowed) {
                const secs = Math.max(1, Math.ceil(breaker.retryAfterMs / 1000))
                res = busyResponse(429, `商汤小浣熊请求过于频繁，已本地熔断，请 ${secs}s 后重试`, {
                  "Retry-After": String(secs),
                  "X-Magpie-Rate-Limit-Local": "breaker",
                })
                break
              }

              await pacingGate(accountKey)

              try {
                res = await sendOnce(a, attempt)
              } catch (e) {
                if (init?.signal?.aborted || req?.signal?.aborted) throw e
                if (isAbortError(e)) {
                  res = busyResponse(
                    504,
                    "商汤小浣熊上游未在时限内返回，已中断本次请求（RACCOON_NONSTREAM_TIMEOUT_MS / RACCOON_CHAT_TIMEOUT_MS 可调）",
                  )
                  break
                }
                if (attempt < netRetryMax()) {
                  attempt += 1
                  await resilienceSleep(backoffMs(attempt))
                  continue
                }
                throw e
              }

              // 200 + JSON 业务信封归一（code!==0 → 真实错误状态码）
              res = await normalizeEnvelope(res)
              refusal = await chatRefusal(res)

              if (refusal?.revoked && canRefresh(a)) {
                try {
                  const retryAuth = await currentAuth(client, a, true, { getAuth })
                  a = retryAuth.a
                  didRenew = retryAuth.didRenew
                  res = await sendOnce(a, attempt)
                  res = await normalizeEnvelope(res)
                  refusal = await chatRefusal(res)
                } catch {}
              }
              if (magpie && refusal?.empty) return missingAuthorization()
              signInState = refusal ? await signInAfterChat401(refusal, a) : didRenew && res.ok ? "renewed" : "kept"
              const restricted = await restrictedAnswer(res, signInState, a?.access)
              if (restricted) {
                breakerReset(accountKey)
                return restricted
              }

              const tr = classifyTransient(res.status)
              if (tr.transient && attempt < maxRetries) {
                // 流式请求体不重试：上游可能已经开始生成并计费
                if (!wantsStream) {
                  attempt += 1
                  if (res.status === 429) retried429 += 1
                  const waitMs = retryAfterMsOf(res) || backoffMs(attempt)
                  res.body?.cancel().catch(() => {})
                  await resilienceSleep(waitMs)
                  continue
                }
              }

              // 429 归一：仅空 body 的 429 补一个 Retry-After（没有厂商文案可读）。
              // 有厂商正文的 429 原样透传，不替厂商添加休息时间；
              // 只有完全没有正文的 429 才补 Retry-After。
              if (res.status === 429 && retryAfterMsOf(res) === 0) {
                let bodyEmpty = false
                try {
                  bodyEmpty = !(await res.clone().text()).trim()
                } catch {}
                if (bodyEmpty) {
                  const secs = Math.max(1, Math.ceil(backoffMs(retried429) / 1000))
                  res = withHeader(res, "Retry-After", String(secs))
                }
              }

              // 只有上游忙/限流（429/5xx）才进熔断计数；400/403/404 不入。
              if (res.ok) breakerReset(accountKey)
              else if (tr.transient || res.status >= 500) breakerRecord(accountKey)

              res = await clarifyError(res, attempt)
              res = await overflowInsteadOf(res, sentBytesOf(bodyText))
              break
            }

            return attachBillCredit(res, requestedModel, signInState, models, billCredits, creditKey, a, creditAccount, wantsStream)
            })()
          },
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        return await (async () => {
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { error: "not signed in", signIn: "kept" }
        }
        try {
          let { a } = await currentAuth(client, auth, false, { getAuth })
          let result
          try {
            result = await readUsage(a)
          } catch (e) {
            if (e?.signIn === "expired" && canRefresh(a)) {
              const retryAuth = await currentAuth(client, a, true, { getAuth })
              a = retryAuth.a
              result = await readUsage(a)
            } else {
              throw e
            }
          }
          return {
            ...result,
            // The card's name: the phone when the record has one, else what
            // the account is called (an older record has no phone).
            user: a.cardName || a.accountId || a.name || a.uid,
            // while the day's credits wait, a button that opens the plugin's
            // manual CAPTCHA window; older hosts ignore the field
            ...(magpie?.cardActions && manualClaimEnabled() && claimWaitsToday(usageAccount(a)) ? { actions: [CLAIM_ACTION] } : {}),
            signIn: result.stale ? "kept" : "renewed",
          }
        } catch (e) {
          return {
            error: e?.message ?? String(e),
            signIn: e?.signIn === "expired" ? "expired" : "kept",
          }
        }
        })()
      },
      // Explicit manual verification skips automatic sliding and backoff,
      // but remains inside the same account and global browser queues.
      async action(getAuth, provider, { id } = {}) {
        if (id !== CLAIM_ACTION.id) throw new Error(`Raccoon's card has no action ${JSON.stringify(String(id))}`)
        if (!manualClaimEnabled()) return { outcome: "failed", message: AUTO_DAILY_CLAIM_RETRY_HINT }
        const auth = await getAuth()
        return await (async () => {
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { outcome: "failed", message: "not signed in" }
        }
        let a
        try {
          ;({ a } = await currentAuth(client, auth, false, { getAuth }))
        } catch (e) {
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
        const result = await runDailyClaim(a, claimRunner || claimDailyPoints, {
          manual: true,
          forceSerial: options?.serializeClaimRunner === true,
        })
        schedulePointsSnapshotRefresh()
        if (result?.outcome === "claimed" || result?.outcome === "done") {
          setClaimWait(usageAccount(a), "")
          return {
            ...result,
            message: result.outcome === "claimed"
              ? `手动验证成功，已领取${result.grantedPoints !== undefined ? ` ${result.grantedPoints}` : ""} 积分`
              : "今日每日积分已领取",
          }
        }
        if (result?.outcome === "captcha" && result?.manualAction === "terms") {
          return { ...result, url: CLAIM_PAGE, ...CLAIM_OPENED }
        }
        return result
        })()
      },
      async checkin(getAuth) {
        const auth = await getAuth()
        return await (async () => {
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { outcome: "failed", message: "not signed in" }
        }
        // Resolve renewal before choosing the flight key. A desktop file or
        // an OAuth refresh can turn an opaque token into a stable UID; putting
        // the old token's placeholder in the map would let two keys run the
        // same account concurrently or hand a newcomer a token-keyed flight.
        let a
        try {
          ;({ a } = await currentAuth(client, auth, false, { getAuth }))
        } catch (e) {
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
        const key = checkInAccount(a) || "desktop"
        if (checkInInFlight.has(key)) return checkInInFlight.get(key)
        const pending = (async () => {
            try {
              return await performCheckIn(a, getAuth, saveAuth, claimRunner, {
                serializeClaimRunner: options?.serializeClaimRunner === true,
                headedManual: headedManualOn(),
              })
            } catch (e) {
              if (e?.signIn === "expired" && canRefresh(a)) {
                ;({ a } = await currentAuth(client, a, true, { getAuth }))
                return await performCheckIn(a, getAuth, saveAuth, claimRunner, {
                  serializeClaimRunner: options?.serializeClaimRunner === true,
                  headedManual: headedManualOn(),
                  })
              }
              throw e
            }
        })()
          .catch((e) => ({ outcome: "failed", message: e?.message ?? String(e) }))
          .finally(() => {
            if (checkInInFlight.get(key) === pending) checkInInFlight.delete(key)
            schedulePointsSnapshotRefresh()
          })
        checkInInFlight.set(key, pending)
        return pending
        })()
      },
      methods: [
        {
          type: "oauth",
        label: "商汤小浣熊账号（浏览器登录 / 自动返回）",
          authorize: async () => browserSignIn(),
        },
        {
          type: "oauth",
        label: "商汤小浣熊桌面端登录态（读取本机客户端）",
          authorize: async () => desktopSignIn(),
        },
        {
          type: "oauth",
          label: "手动粘贴回调链接或 Token（非短信验证码）",
          authorize: async () => manualSignIn(),
        },
      ],
    },
  }
}

export const _internal = {
  settleMs: SETTLE_MS,
  unsaved,
  browserSignIn,
  desktopAuthPath,
  desktopAuthCandidates,
  sameAccount,
  stripBearer,
  decodeJwtClaims,
  jwtExpiryMs,
  hexIdToDecimal,
  extractUserId,
  extractDisplayName,
  parseCatalog,
  requestPointCredit,
  normalizeRaccoonThinking,
  levelForEffort,
  applyThinkingLevel,
  variantsFor,
  thinkingOf,
  parseCallbackInput,
  rewriteSseModel,
  normalizeEnvelope,
  streamIdleMs,
  streamTotalMs,
  sseFrameAlive,
  beijingTodayKey,
  billKey,
  dailyClaimOf,
  claimWaiting,
  CLAIM_ACTION,
  CLAIM_PAGE,
  refreshCredentialRefused,
  credentialRefusal,
  signInAfterChat401,
  renewToken,
  desktopPlatform,
  clientChatHeaders,
  clientPlatform,
  desktopOnboardingSettled,
  onboardingLedger,
  maskSaid,
  replySaid,
  renewed,
  renewing,
  claimInFlight,
  checkInInFlight,
  runDailyClaim,
  serializeDailyClaim,
  claimRetryDelayMs,
  claimRetryBlock,
  scheduleClaimRetry,
  clearClaimRetry,
  resetClaimRetries,
  recordClaimDiagnostic,
  claimDiagnosticFile,
  claimRetryState,
  claimCircuit,
  checkInAccount,
  sameStableAccount,
  flushStateWrites: flushJsonFileWrites,
}
