const DEFAULT_ORIGINS = [
  "https://www.xiaohuanxiong.com",
  "https://xiaohuanxiong.com",
]

const WORKING_ORIGIN_TTL_MS = 10 * 60_000
const workingOrigins = new Map()

function header(response, name) {
  return String(response?.headers?.get?.(name) ?? "").trim()
}

export function isVolcWafBlock(response) {
  return response?.status === 403 && (
    header(response, "x-tt-system-error") === "3" ||
    header(response, "proxy-status") === "9999999403061000"
  )
}

function originOf(value) {
  const url = new URL(value)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`Unsupported Raccoon origin protocol: ${url.protocol}`)
  }
  return url.origin
}

function configuredOrigins(inputOrigin, env) {
  const main = String(env.RACCOON_MAIN_SITE_URL ?? "").trim()
  if (main) {
    const primary = originOf(main)
    const fallback = String(env.RACCOON_FALLBACK_SITE_URL ?? "").trim()
    const origins = fallback ? [primary, originOf(fallback)] : [primary]
    return origins.includes(inputOrigin) ? origins : [inputOrigin]
  }
  if (!DEFAULT_ORIGINS.includes(inputOrigin)) return [inputOrigin]
  return DEFAULT_ORIGINS
}

export function apiPathFamily(pathname) {
  const parts = String(pathname ?? "").split("/").filter(Boolean)
  if (parts[0] === "api" && parts[1] === "web" && parts[2]) {
    return `/api/web/${parts[2]}`
  }
  return `/${parts.slice(0, 2).join("/")}`
}

function orderedOrigins(inputOrigin, family, env) {
  const configured = configuredOrigins(inputOrigin, env)
  const origins = configured.includes(inputOrigin)
    ? [inputOrigin, ...configured.filter((origin) => origin !== inputOrigin)]
    : configured
  const cached = workingOrigins.get(family)
  if (cached && Date.now() - cached.at < WORKING_ORIGIN_TTL_MS && origins.includes(cached.origin)) {
    return [cached.origin, ...origins.filter((origin) => origin !== cached.origin)]
  }
  return origins
}

async function cancelRejectedBody(response) {
  try {
    await response?.body?.cancel?.()
  } catch {}
}

export async function fetchWithHostFailover(input, init = {}, fetchImpl = globalThis.fetch) {
  const url = new URL(input)
  const inputOrigin = originOf(url.origin)
  const family = apiPathFamily(url.pathname)
  const origins = orderedOrigins(inputOrigin, family, process.env)
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is unavailable")

  for (let index = 0; index < origins.length; index++) {
    const origin = origins[index]
    const target = new URL(url)
    target.protocol = new URL(origin).protocol
    target.host = new URL(origin).host
    const response = await fetchImpl(target.href, init)
    const hasNext = index + 1 < origins.length
    if (isVolcWafBlock(response) && hasNext) {
      await cancelRejectedBody(response)
      continue
    }
    if (!isVolcWafBlock(response)) workingOrigins.set(family, { origin, at: Date.now() })
    return response
  }
  throw new Error("Raccoon host failover exhausted its origins")
}

export function resetHostFailoverCache() {
  workingOrigins.clear()
}
