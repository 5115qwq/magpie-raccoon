import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"

const queues = new Map()
const transientReadErrors = new Set(["ENOENT", "EBUSY", "EPERM"])

export function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if (error?.code === "ENOENT") return fallback
    throw error
  }
}

export function readJsonFileWithRetry(file, fallback) {
  let lastError
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return readJsonFile(file, fallback)
    } catch (error) {
      lastError = error
      if (!transientReadErrors.has(error?.code)) throw error
      const buffer = new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(buffer, 0, 0, 2)
    }
  }
  throw lastError
}

async function lockedUpdate(file, fallback, update) {
  const lock = `${file}.lock`
  const owner = `${process.pid}:${randomUUID()}`
  mkdirSync(dirname(file), { recursive: true })
  let acquired = false
  try {
    mkdirSync(lock)
    acquired = true
    writeFileSync(`${lock}/owner`, owner)
  } catch (error) {
    if (acquired) {
      try { rmSync(lock, { recursive: true, force: true }) } catch {}
    }
    if (error?.code !== "EEXIST") throw error
    try {
      if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { recursive: true, force: true })
    } catch {}
    throw Object.assign(new Error("状态文件正由另一个宿主更新"), { code: "STATE_FILE_BUSY" })
  }
  try {
    const next = update(readJsonFileWithRetry(file, fallback))
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(next))
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(temporary, file)
          return next
        } catch (error) {
          if (!transientReadErrors.has(error?.code) || attempt >= 100) throw error
          const buffer = new Int32Array(new SharedArrayBuffer(4))
          Atomics.wait(buffer, 0, 0, 5)
        }
      }
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  } finally {
    try {
      if (readFileSync(`${lock}/owner`, "utf8") === owner) rmSync(lock, { recursive: true, force: true })
    } catch {}
  }
}

export function updateJsonFile(file, fallback, update) {
  const previous = queues.get(file) || Promise.resolve()
  const pending = previous.catch(() => {}).then(async () => {
    const deadline = Date.now() + 5_000
    for (;;) {
      try {
        return await lockedUpdate(file, fallback, update)
      } catch (error) {
        if (error?.code !== "STATE_FILE_BUSY" || Date.now() >= deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 10)))
      }
    }
  })
  let settled
  settled = pending.finally(() => { if (queues.get(file) === settled) queues.delete(file) })
  queues.set(file, settled)
  return settled
}

export async function flushJsonFileWrites() {
  while (queues.size) await Promise.allSettled([...queues.values()])
}
