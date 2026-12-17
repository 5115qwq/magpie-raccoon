import { isAbsolute } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const chromium = {
  async launch(options) {
    const modulePath = process.env.RACCOON_TEST_PLAYWRIGHT_MODULE || "playwright-core"
    const { chromium: realChromium } = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)
    globalThis.__raccoonClaimFixtureLaunchOptions ||= []
    globalThis.__raccoonClaimFixtureLaunchOptions.push({ ...options, args: [...(options.args || [])] })
    const launchOptions = process.env.RACCOON_TEST_FORCE_HEADLESS === "1" ? { ...options, headless: true } : options
    const browser = await realChromium.launch(launchOptions)
    globalThis.__raccoonClaimFixtureBrowser = browser
    globalThis.__raccoonClaimFixtureBrowsers ||= []
    globalThis.__raccoonClaimFixtureBrowsers.push(browser)
    const newContext = browser.newContext.bind(browser)
    browser.newContext = async (contextOptions) => {
      globalThis.__raccoonClaimFixtureContextOptions ||= []
      globalThis.__raccoonClaimFixtureContextOptions.push({ ...contextOptions })
      const context = await newContext(contextOptions)
      const addCookies = context.addCookies.bind(context)
      context.addCookies = async (...args) => {
        if (globalThis.__raccoonClaimFixtureCookieFailures > 0) {
          globalThis.__raccoonClaimFixtureCookieFailures -= 1
          await browser.close()
          throw new Error("browserContext.addCookies: Target page, context or browser has been closed")
        }
        return addCookies(...args)
      }
      await context.addInitScript({ content: globalThis.__raccoonClaimFixtureSdk })
      return context
    }
    return browser
  },
}

export function fakeCaptchaSdk({
  mode = "silent",
  error = false,
  neverReady = false,
  close = false,
  abort = false,
  manualClose = false,
  manualNoResponse = false,
  manualErrorOnce = false,
} = {}) {
  return `window.initAliyunCaptcha = async (config) => {
    const manual = window.innerWidth <= 500
    if (${JSON.stringify(error)} || (manual && ${JSON.stringify(manualErrorOnce)} && !window.__fixtureManualError)) {
      window.__fixtureManualError = true
      config.onError({ message: "fixture SDK initialization failure" })
      return
    }
    if (${JSON.stringify(neverReady)}) return
    const instance = {
      destroyCaptcha() {
        config.getInstance(undefined)
        if (button) button.onclick = null
      },
      async hide() {},
      async reInitCaptcha() {
        if (${JSON.stringify(["slider-hidden-retry", "slider-hidden-manual-reinit", "slider-hidden-no-instance"].includes(mode))}) {
          if (window.__raccoonCaptchaState) window.__raccoonCaptchaState.retryPending = false
          document.querySelector("#aliyunCaptcha-sliding-slider").style.display = "none"
          await new Promise((resolve) => setTimeout(resolve, 50))
          config.onClose("verifyFailed")
        }
        if (${JSON.stringify(mode === "slider-hidden-no-instance")}) return
        config.getInstance(instance)
      },
    }
    config.getInstance(instance)
    const button = document.querySelector(config.button)
    const submit = async () => {
      if (${JSON.stringify(abort)}) {
        const originalFetch = window.fetch
        const controller = new AbortController()
        window.fetch = (input, init = {}) => originalFetch(input, { ...init, signal: controller.signal })
        controller.abort()
        try { await config.captchaVerifyCallback("fixture-proof") } finally { window.fetch = originalFetch }
        return
      }
      const result = await config.captchaVerifyCallback("fixture-proof")
      if (!result.captchaResult && ${JSON.stringify(["slider-hidden-retry", "slider-hidden-manual-reinit", "slider-hidden-no-instance"].includes(mode))}) {
        document.querySelector("#aliyunCaptcha-sliding-text-box")?.classList.add("fail")
      }
      const silentRejection = !result.captchaResult && ${JSON.stringify(["rejected-slider", "slider-retry"])}.includes(${JSON.stringify(mode)})
      if (!silentRejection) config.onBizResultCallback(result.bizResult)
      if (${JSON.stringify(mode === "slider-server-refresh")} && !result.captchaResult) {
        document.querySelector("#aliyunCaptcha-sliding-slider").style.display = "none"
        document.querySelector("#aliyunCaptcha-sliding-refresh").style.display = "block"
      }
      if (${JSON.stringify(mode === "slider-hidden-retry")} && !result.captchaResult && !window.__raccoonCaptchaState?.retryPending) {
        setTimeout(() => instance.reInitCaptcha(), 0)
      }
      if (${JSON.stringify(mode === "slider-retry")} && !result.captchaResult) setTimeout(() => armSlider(true), 100)
      return result
    }
    const submitChallenge = async () => {
      if (${JSON.stringify(mode === "slider-client-retry")} && !window.__fixtureClientRejected) {
        window.__fixtureClientRejected = true
        document.querySelector("#aliyunCaptcha-sliding-refresh").style.display = "block"
        return
      }
      return submit()
    }
    const armSlider = (scheduledSubmit = false) => {
      const slider = document.querySelector("#aliyunCaptcha-sliding-slider")
      const current = slider.cloneNode(true)
      slider.replaceWith(current)
      current.addEventListener("mousedown", (event) => {
        event.preventDefault()
        window.getSelection()?.removeAllRanges()
        if (scheduledSubmit) setTimeout(submitChallenge, 100)
        else document.addEventListener("mouseup", () => {
          window.getSelection()?.removeAllRanges()
          submitChallenge()
        }, { once: true })
      }, { once: true })
    }
    const showSlider = () => {
      if (!document.querySelector("#fixture-slider")) {
        document.body.insertAdjacentHTML("beforeend", \`
          <div id="fixture-slider" style="position:fixed;left:50px;top:100px;width:320px;height:40px">
            <div id="aliyunCaptcha-sliding-text-box" style="width:320px;height:40px"></div>
            <div id="aliyunCaptcha-sliding-slider" style="position:absolute;left:0;top:0;width:40px;height:40px"></div>
            <button id="aliyunCaptcha-sliding-refresh" style="display:none"></button>
          </div>\`)
      }
      document.querySelector("#aliyunCaptcha-sliding-slider").style.display = "block"
      document.querySelector("#aliyunCaptcha-sliding-text-box").classList.remove("fail")
      document.querySelector("#aliyunCaptcha-sliding-refresh").onclick = (event) => {
        event.currentTarget.style.display = "none"
        document.querySelector("#aliyunCaptcha-sliding-slider").style.display = "block"
        armSlider(true)
      }
      armSlider()
    }
    button.onclick = async () => {
      const manual = window.innerWidth <= 500
      if (manual && ${JSON.stringify(manualClose)} && !window.__fixtureManualClosed) {
        window.__fixtureManualClosed = true
        config.onClose("userDismiss")
        return
      }
      if (manual && ${JSON.stringify(manualNoResponse)}) return
      if (${JSON.stringify(close)}) {
        config.onClose("userDismiss")
        return
      }
      if (${JSON.stringify(["slider", "slider-retry", "slider-client-retry", "slider-server-refresh", "slider-hidden-retry", "slider-hidden-manual-reinit", "slider-hidden-no-instance"].includes(mode))}) {
        showSlider()
        return
      }
      await submit()
      if (${JSON.stringify(mode === "rejected-slider")}) {
        setTimeout(() => config.onBizResultCallback(false), 100)
        setTimeout(showSlider, 400)
      }
    }
  }`
}
