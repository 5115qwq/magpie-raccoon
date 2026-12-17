import assert from "node:assert/strict"
import { startPointsPage } from "./points-page.mjs"

const controller = new AbortController()
const first = await startPointsPage({ port: 0, signal: controller.signal })
const port = first.address().port
controller.abort()
await first.close()
await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(250) }))

const blocker = await startPointsPage({ port: 0 })
const blockedPort = blocker.address().port
const waiting = new AbortController()
const second = startPointsPage({ port: blockedPort, signal: waiting.signal, handoverMs: 60_000 })
await new Promise((resolve) => setTimeout(resolve, 50))
waiting.abort()
await assert.rejects(second, { code: "ABORT_ERR" })
await blocker.close()
await assert.rejects(fetch(`http://127.0.0.1:${blockedPort}/`, { signal: AbortSignal.timeout(250) }))
console.log("points page Node smoke: running abort and handover abort passed")
