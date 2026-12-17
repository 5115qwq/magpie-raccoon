import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { flushJsonFileWrites, updateJsonFile } from "./json-file.mjs"

test("concurrent updates and late writes survive queue cleanup and flushing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-state-queue-"))
  try {
    const file = join(dir, "state.json")
    await Promise.all(Array.from({ length: 64 }, (_, index) => updateJsonFile(file, {}, (value) => ({ ...value, [index]: true }))))
    const flushing = flushJsonFileWrites()
    await updateJsonFile(file, {}, (value) => ({ ...value, late: true }))
    await flushing
    await flushJsonFileWrites()
    const value = JSON.parse(readFileSync(file, "utf8"))
    expect(Object.keys(value)).toHaveLength(65)
    expect(value.late).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("separate processes merge updates to the same JSON state file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-state-lock-"))
  try {
    const file = join(dir, "state.json")
    writeFileSync(file, JSON.stringify({ existing: true }))
    const moduleUrl = new URL("./json-file.mjs", import.meta.url).href
    const driver = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawn } from "node:child_process";
      const executable = ${JSON.stringify(process.execPath)};
      const children = Array.from({ length: 4 }, (_, index) => {
        const source = "import { updateJsonFile } from " + JSON.stringify(${JSON.stringify(moduleUrl)}) + ";" +
          "await new Promise((resolve) => setTimeout(resolve, 30));" +
          "await updateJsonFile(" + JSON.stringify(${JSON.stringify(file)}) + ", {}, (value) => ({ ...value, [\\\"account-" + index + "\\\"]: true }));";
        return spawn(executable, ["--input-type=module", "-e", source], { stdio: ["ignore", "ignore", "pipe"] });
      });
      const exits = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk });
        child.once("error", reject);
        child.once("exit", (code) => resolve({ code, stderr }));
      })));
      const failed = exits.filter((result) => result.code !== 0);
      if (failed.length) throw new Error(JSON.stringify(failed));
    `], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    driver.stderr.on("data", (chunk) => { stderr += chunk })
    const exit = await new Promise((resolve, reject) => { driver.once("error", reject); driver.once("exit", resolve) })
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" })
    const value = JSON.parse(readFileSync(file, "utf8"))
    expect(value.existing).toBe(true)
    for (let index = 0; index < 4; index++) expect(value[`account-${index}`]).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a damaged state file is never silently replaced by empty data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "raccoon-state-damaged-"))
  try {
    const file = join(dir, "state.json")
    writeFileSync(file, "{damaged")
    await expect(updateJsonFile(file, {}, (value) => value)).rejects.toThrow()
    expect(readFileSync(file, "utf8")).toBe("{damaged")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
