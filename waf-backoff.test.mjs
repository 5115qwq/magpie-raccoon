import { expect, test } from "bun:test"
import { RaccoonAuthPlugin } from "./index.mjs"
import { resetHostFailoverCache } from "./host-failover.mjs"

test("coalesces concurrent reads and backs off WAF failures without v1 bill retries", async () => {
  resetHostFailoverCache()
  const originalFetch = globalThis.fetch
  const originalMain = process.env.RACCOON_MAIN_SITE_URL
  const originalFallback = process.env.RACCOON_FALLBACK_SITE_URL
  delete process.env.RACCOON_MAIN_SITE_URL
  delete process.env.RACCOON_FALLBACK_SITE_URL
  const calls = []
  globalThis.fetch = async (input) => {
    const url = new URL(input)
    calls.push(`${url.origin}${url.pathname}`)
    return new Response("Forbidden", {
      status: 403,
      headers: { "x-tt-system-error": "3" },
    })
  }
  try {
    const hooks = await RaccoonAuthPlugin({ client: {} })
    const getAuth = async () => ({
      type: "oauth",
      access: "waf-backoff-token",
      refresh: "",
      expires: Date.now() + 3_600_000,
      accountId: "waf-backoff-test",
    })
    const [first, concurrent] = await Promise.all([
      hooks.auth.usage(getAuth),
      hooks.auth.usage(getAuth),
    ])
    expect(first.error).toContain("HTTP 403")
    expect(concurrent.error).toContain("HTTP 403")
    expect(calls).toHaveLength(10)
    expect(calls.some((url) => url.includes("/api/web/points/v1/bills"))).toBe(false)
    const cached = await hooks.auth.usage(getAuth)
    expect(cached.error).toContain("HTTP 403")
    expect(calls).toHaveLength(10)
  } finally {
    globalThis.fetch = originalFetch
    if (originalMain === undefined) delete process.env.RACCOON_MAIN_SITE_URL
    else process.env.RACCOON_MAIN_SITE_URL = originalMain
    if (originalFallback === undefined) delete process.env.RACCOON_FALLBACK_SITE_URL
    else process.env.RACCOON_FALLBACK_SITE_URL = originalFallback
    resetHostFailoverCache()
  }
})
