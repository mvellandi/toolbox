// Compares the kept baseline (ux/.baseline/) with the current capture (ux/.generated/) at every checkpoint
// of ux/scenarios.js, headlessly, in the Ghostty core the workstation uses. `--json` prints the result as data.
// Exits with 1 when the candidate misses a checkpoint the baseline reaches, or a line a checkpoint reads differs.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { GhosttyCore } from "@wterm/ghostty"
import { findCheckpoint, keyLabel, parseCast } from "./replay.js"
import { scenario } from "./scenarios.js"

const dir = import.meta.dirname
const wasm = fileURLToPath(import.meta.resolve("@wterm/ghostty/ghostty-vt.wasm"))
// The core fetches its WASM by URL, and Node's fetch does not read files.
const fetchUrl = globalThis.fetch
globalThis.fetch = async (url, init) => String(url) === wasm
  ? new Response(fs.readFileSync(wasm), { headers: { "Content-Type": "application/wasm" } })
  : fetchUrl(url, init)

function readIndex(folder) {
  const file = path.join(dir, folder, "recordings.json")
  if (!fs.existsSync(file)) return null
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  const capture = Array.isArray(parsed) ? { recordings: parsed } : parsed
  for (const item of capture.recordings) item.scenario ??= item.file.replace(/-\d+\.cast$/, "")
  return { ...capture, folder }
}
async function find(capture, item, checkpoint) {
  const session = parseCast(fs.readFileSync(path.join(dir, capture.folder, item.file), "utf8"))
  const core = await GhosttyCore.load({ wasmPath: wasm })
  core.init(session.grid.cols, session.grid.rows)
  try {
    const found = findCheckpoint(core, session, checkpoint)
    return { cols: session.grid.cols, reached: found.reached, at: found.at, keyAt: found.keyAt, reason: found.reason, reads: found.reads }
  } finally {
    core.dispose()
  }
}
const describe = capture => [
  capture.capturedAt ? `captured ${capture.capturedAt.slice(0, 16).replace("T", " ")} UTC` : "capture time not recorded",
  capture.commit ? `from ${capture.commit}` : undefined,
  ...(capture.conditions ?? [])
].filter(Boolean).join(" · ")

const json = process.argv.includes("--json")
const baseline = readIndex(".baseline"), candidate = readIndex(".generated")
if (!candidate) {
  console.error("No capture: run npm run ux:capture.")
  process.exit(2)
}
if (!baseline) {
  console.error("No baseline is kept: run npm run ux:baseline on a capture you trust, then capture again.")
  process.exit(2)
}

const results = []
for (const item of candidate.recordings) {
  for (const checkpoint of scenario(item.scenario)?.checkpoints ?? []) {
    const base = baseline.recordings.find(other => other.file === item.file)
    const row = { file: item.file, checkpoint: checkpoint.id, name: checkpoint.name, after: checkpoint.after }
    if (!base) { results.push({ ...row, status: "no baseline" }); continue }
    const [b, c] = [await find(baseline, base, checkpoint), await find(candidate, item, checkpoint)]
    const differs = b.reached && c.reached ? Object.keys(b.reads).filter(label => b.reads[label] !== c.reads[label]) : []
    const status = b.reached && c.reached ? (differs.length ? "differs" : "same")
      : b.reached ? "missing" : c.reached ? "new" : "neither"
    results.push({ ...row, status, differs, baseline: b, candidate: c })
  }
}
const count = status => results.filter(r => r.status === status).length
const failed = count("missing") + count("differs") > 0

if (json) {
  console.log(JSON.stringify({ baseline: describe(baseline), candidate: describe(candidate), results }, null, 2))
} else {
  const time = (side, after) => side.reached ? `${side.at.toFixed(2)} s${after && side.keyAt !== undefined ? ` (${Math.round((side.at - side.keyAt) * 1000)} ms after ${keyLabel(after)})` : ""}` : "not reached"
  const width = Math.max(...results.map(r => `${r.file}  ${r.name}`.length))
  console.log(`Baseline:  ${describe(baseline)}`)
  console.log(`Candidate: ${describe(candidate)}`)
  console.log("")
  for (const r of results) {
    const head = `${r.status.padEnd(11)} ${`${r.file}  ${r.name}`.padEnd(width)}`
    if (r.status === "no baseline") { console.log(`${head}  the baseline has no ${r.file}`); continue }
    console.log(`${head}  baseline ${time(r.baseline, r.after)}, candidate ${time(r.candidate, r.after)}`)
    if (r.baseline.cols !== r.candidate.cols) console.log(`            widths differ: baseline ${r.baseline.cols}, candidate ${r.candidate.cols} columns`)
    for (const label of r.differs) {
      console.log(`            ${label}`)
      console.log(`              baseline:  ${r.baseline.reads[label] ?? "not on screen"}`)
      console.log(`              candidate: ${r.candidate.reads[label] ?? "not on screen"}`)
    }
    if (!r.candidate.reached) console.log(`            candidate: ${r.candidate.reason}`)
    if (!r.baseline.reached) console.log(`            baseline: ${r.baseline.reason}`)
  }
  console.log("")
  console.log(`${results.length} checkpoints: ${["same", "differs", "missing", "new", "neither", "no baseline"].map(s => [s, count(s)]).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(", ")}.`)
  if (failed) console.log("Open the workstation's Compare view to see the screens: npm run ux:serve.")
}
process.exit(failed ? 1 : 0)
