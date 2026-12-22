// runOfficialUiClaim 单元测试：官网自带「领取积分」按钮 + 官方验证码组件流程
import { expect, test } from "bun:test"
import { runOfficialUiClaim } from "./claim-worker.mjs"

const CLAIM = "https://www.xiaohuanxiong.com/api/web/points/v2/daily-claim"
const PREPARE = CLAIM + "/prepare"

function fakeResponse(url, status, payload) {
  return { url: () => url, status: () => status, json: async () => payload }
}

function makePage({ buttonCount = 1, rect = null, afterClick = null, onUp = null } = {}) {
  let responseHandler = null
  const calls = []
  const page = {
    on(event, handler) {
      if (event === "response") {
        responseHandler = handler
        calls.push("on:response")
      }
    },
    off(event, handler) {
      if (event === "response" && responseHandler === handler) responseHandler = null
      calls.push("off:response")
    },
    async waitForTimeout() {},
    getByText(text) {
      return {
        async count() {
          return buttonCount
        },
        first() {
          return {
            async click() {
              calls.push("click:" + text)
              await afterClick?.()
            },
          }
        },
      }
    },
    async evaluate(fn) {
      const s = String(fn)
      if (s.includes("aliyunCaptcha-sliding-slider")) return rect
      if (s.includes("window-popup")) return ""
      return null
    },
    mouse: {
      async move() {},
      async down() {
        calls.push("down")
      },
      async up() {
        calls.push("up")
        await onUp?.()
      },
    },
  }
  return { page, calls, fire: (r) => responseHandler?.(r) }
}

test("official UI flow: clicks the page's own 领取积分 button, drags the official slider, returns claimed", async () => {
  const { page, calls, fire } = makePage({
    rect: { sx: 480, sy: 322, sw: 40, sh: 40, wx: 480, wy: 322, ww: 320, wh: 40 },
    afterClick: async () => {
      fire(fakeResponse(PREPARE, 200, { code: 0 }))
      fire(fakeResponse(CLAIM, 400, { code: 1000201, message: "验证失败，请重新验证" }))
    },
    onUp: async () => {
      fire(fakeResponse(CLAIM, 200, { code: 0, data: { status: "claimed", granted_points: 300, available_points: 10603, business_date: "2026-12-22" } }))
    },
  })
  const result = await runOfficialUiClaim(page, "token", { timeoutMs: 5000 })
  expect(result.outcome).toBe("claimed")
  expect(result.grantedPoints).toBe(300)
  expect(calls).toContain("click:领取积分")
  expect(calls).toContain("down")
  expect(calls).toContain("up")
  expect(calls).toContain("off:response")
})

test("official UI flow: returns null when the page has no 领取积分 button (fall back to old flow)", async () => {
  const { page, calls } = makePage({ buttonCount: 0 })
  const result = await runOfficialUiClaim(page, "token", { timeoutMs: 200 })
  expect(result).toBeNull()
  expect(calls).not.toContain("click:领取积分")
  expect(calls).toContain("off:response")
})

test("official UI flow: keeps vendor code 1000201 when the official flow is rejected", async () => {
  const { page, fire } = makePage({
    rect: null,
    afterClick: async () => {
      fire(fakeResponse(CLAIM, 400, { code: 1000201, biz_code: "POINTS_DAILY_CLAIM_CAPTCHA_INVALID", message: "验证失败，请重新验证" }))
    },
  })
  let caught = null
  try {
    await runOfficialUiClaim(page, "token", { timeoutMs: 200 })
  } catch (error) {
    caught = error
  }
  expect(caught?.code).toBe(1000201)
  expect(caught?.bizCode).toBe("POINTS_DAILY_CLAIM_CAPTCHA_INVALID")
})
