// Records every scenario of scenarios.js at each width into test/.results/journeys/candidate/.
//   UX_STARTUP_DELAY  seconds each command starts late, as a slow start would
//   UX_KEYS           key names that replace the scripted operator's keys, such as "q" (cancel at once)
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildFixture, cli, setups } from "../../support/world.ts"
import { journeys, repo } from "../paths.ts"
import { keyBytes } from "./replay.js"
import { scenarios, widths } from "./scenarios.js"

interface Step { readonly waitFor?: string | undefined; readonly delay?: number | undefined; readonly key?: string; readonly text?: string }

/** The scripted operator, as capture.py takes it: what to wait for, how long, which bytes to send. */
function operator(steps: ReadonlyArray<Step>) {
  const override = process.env.UX_KEYS?.split(/\s+/).filter(Boolean)
  const chosen = override && steps.length
    ? override.map((key, i): Step => ({ waitFor: i === 0 ? steps[0]!.waitFor : undefined, delay: i === 0 ? steps[0]!.delay : 1.4, key }))
    : steps
  return chosen.map((step) => {
    const data = step.text ?? (step.key === undefined ? undefined : keyBytes(step.key))
    if (data === undefined) throw new Error(`unknown key in scenario step: ${JSON.stringify(step)}`)
    return { waitFor: step.waitFor ?? "", delay: step.delay ?? 0, data }
  })
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tbx-ux-"))
try {
  const fixture = buildFixture(root)
  const out = journeys.candidate
  fs.mkdirSync(out, { recursive: true })
  const recordings = []
  for (const scenario of scenarios) {
    if (scenario.setup) setups[scenario.setup]!(fixture)
    const args = "tbx" in scenario.run
      ? [cli, ...scenario.run.tbx]
      : [...(scenario.run.ffi ? ["--experimental-ffi", "--disable-warning=ExperimentalWarning"] : []), path.join(repo, scenario.run.node[0]!), ...scenario.run.node.slice(1).map((a: string) => a.replace("{pending}", fixture.pending))]
    const steps = JSON.stringify(operator(scenario.steps ?? []))
    for (const cols of widths) {
      const file = `${scenario.id}-${cols}.cast`
      const result = spawnSync("python3", [path.join(import.meta.dirname, "capture.py"), String(cols), steps, process.execPath, ...args], { cwd: root, env: fixture.env, encoding: "utf8", timeout: 25000 })
      if (result.error || result.status !== 0) throw new Error(`capture failed: ${result.error ?? result.stderr}\n${result.stdout?.slice(-1500)}`)
      fs.writeFileSync(path.join(out, file), result.stdout)
      recordings.push({ file, scenario: scenario.id, cols, command: scenario.label, title: `${scenario.title} · ${cols} columns` })
    }
  }
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim() !== ""
  const conditions = [
    ...(Number(process.env.UX_STARTUP_DELAY) > 0 ? [`each command starts ${process.env.UX_STARTUP_DELAY} s late`] : []),
    ...(process.env.UX_KEYS ? [`operator keys: ${process.env.UX_KEYS}`] : [])
  ]
  const capture = { capturedAt: new Date().toISOString(), commit: dirty ? `${head} with uncommitted changes` : head, conditions, recordings }
  fs.writeFileSync(path.join(out, "recordings.json"), JSON.stringify(capture))
  console.log(`Captured ${recordings.length} terminal sessions.`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
