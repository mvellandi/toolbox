// The trial report (docs/design/testing-workspace.md, "Trial report"): one set of agent runs, read together.
// No model calls. Pass rate and the cost to the agent (median and range), the findings that recur across
// runs grouped by the command they name and the rubric line, and the change from the kept baseline set.
//   npm run ux:agent:report -- [<set>] [--json] [--sets]
import fs from "node:fs"
import path from "node:path"
import { agents } from "../paths.ts"

const args = process.argv.slice(2)
const asJson = args.includes("--json")
const index = readJson(path.join(agents, "index.json")) ?? []
const baselines = readJson(path.join(agents, "baseline.json")) ?? {}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined
}
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []
const setOf = run => run.set ?? run.id.replace(/-\d+$/, "")
const keyOf = run => `${run.task} · ${run.model} · ${run.condition ?? "cold"}`

/** The sets, newest first, as index.json lists the runs. */
const sets = [...new Map(index.map(run => [setOf(run), run])).entries()].map(([set, run]) => ({ set, key: keyOf(run), runs: index.filter(r => setOf(r) === set).length, at: run.at }))
if (args.includes("--sets")) {
  if (asJson) console.log(JSON.stringify(sets, null, 2))
  else for (const s of sets) console.log(`${s.set}  ${s.key}  ${s.runs} runs  ${s.at.slice(0, 16).replace("T", " ")} UTC${baselines[s.key] === s.set ? "  (baseline)" : ""}`)
  process.exit(0)
}
const chosen = args.find(arg => !arg.startsWith("--")) ?? sets[0]?.set
if (!chosen) {
  console.error("No agent runs yet. Run npm run ux:agent (it calls models).")
  process.exit(1)
}
if (!sets.some(s => s.set === chosen)) {
  console.error(`No set ${chosen}. List them with npm run ux:agent:report -- --sets.`)
  process.exit(1)
}

/** The command a call ran, without names or flag values: `upgrade --reviewed p1 tool` reads `upgrade --reviewed`. */
function command(argv) {
  if (!argv) return "(unknown call)"
  const words = argv.filter(arg => !arg.startsWith("-"))
  const flags = [...new Set(argv.filter(arg => arg.startsWith("-")).map(flag => flag.split("=")[0]))].sort()
  return ["tbx", ...words.slice(0, 1), ...flags].join(" ")
}
const median = values => {
  const sorted = values.filter(v => typeof v === "number").sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const METRICS = [["tbxCalls", "tbx calls"], ["outputChars", "characters read"], ["deniedCommands", "refused commands"], ["turns", "turns"], ["agentCostUsd", "dollars"]]

function readSet(set) {
  const runs = index.filter(run => setOf(run) === set).map(run => {
    const dir = path.join(agents, run.id)
    return { ...run, summary: readJson(path.join(dir, "summary.json")), calls: lines(path.join(dir, "calls.jsonl")) }
  }).filter(run => run.summary)
  const metrics = Object.fromEntries(METRICS.map(([name]) => {
    const values = runs.map(run => run.summary.metrics[name]).filter(v => typeof v === "number")
    return [name, { median: median(values), min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null }]
  }))
  const groups = new Map()
  for (const run of runs) for (const finding of run.summary.judge?.findings ?? []) {
    const cmd = command(run.calls.find(call => call.seq === finding.seq)?.argv)
    const key = `${cmd} · ${finding.rubric}`
    const group = groups.get(key) ?? { command: cmd, rubric: finding.rubric, runs: new Set(), findings: 0, major: 0, example: finding.observation }
    group.runs.add(run.id)
    group.findings++
    if (finding.severity === "major") { group.major++; group.example = finding.observation }
    groups.set(key, group)
  }
  // Recurring: in at least two runs, or in the only run of a set of one.
  const threshold = Math.min(2, runs.length)
  const all = [...groups.values()].map(g => ({ ...g, runs: g.runs.size })).sort((a, b) => b.runs - a.runs || b.major - a.major || a.command.localeCompare(b.command))
  return {
    set, key: runs[0] ? keyOf(runs[0]) : undefined, runs: runs.length,
    passed: runs.filter(run => run.summary.outcome.passed).length,
    failures: runs.filter(run => !run.summary.outcome.passed).map(run => `${run.id}: ${run.summary.outcome.detail}`),
    skillsUsed: runs.map(run => run.summary.metrics.skillsUsed ?? []),
    metrics,
    recurring: all.filter(g => g.runs >= threshold),
    groups: all,
    /** Findings per run, by command: steadier than by rubric line, which the judge picks differently between runs. */
    byCommand: Object.fromEntries([...new Set(all.map(g => g.command))].map(cmd => [cmd, all.filter(g => g.command === cmd).reduce((n, g) => n + g.findings, 0) / Math.max(1, runs.length)])),
    once: all.filter(g => g.runs < threshold).reduce((n, g) => n + g.findings, 0)
  }
}

const current = readSet(chosen)
const baselineSet = baselines[current.key]
const baseline = baselineSet && baselineSet !== chosen ? readSet(baselineSet) : undefined
const change = baseline && {
  set: baseline.set,
  passed: `${baseline.passed} of ${baseline.runs}`,
  metrics: Object.fromEntries(METRICS.map(([name]) => [name, { baseline: baseline.metrics[name].median, current: current.metrics[name].median }])),
  byCommand: Object.fromEntries([...new Set([...Object.keys(baseline.byCommand), ...Object.keys(current.byCommand)])].sort().map(cmd => [cmd, { baseline: baseline.byCommand[cmd] ?? 0, current: current.byCommand[cmd] ?? 0 }])),
  appeared: current.recurring.filter(g => !baseline.recurring.some(b => b.command === g.command && b.rubric === g.rubric)).map(g => `${g.command} · ${g.rubric}`),
  wentAway: baseline.recurring.filter(b => !current.recurring.some(g => g.command === b.command && g.rubric === b.rubric)).map(b => `${b.command} · ${b.rubric}`)
}

if (asJson) {
  console.log(JSON.stringify({ ...current, baseline: change ?? null }, null, 2))
  process.exit(0)
}
const fmt = (name, value) => value === null || value === undefined ? "–" : name === "agentCostUsd" ? `$${value.toFixed(3)}` : name === "outputChars" ? Math.round(value).toLocaleString("en") : String(value)
console.log(`Set ${current.set}: ${current.key}`)
console.log(`Passed ${current.passed} of ${current.runs}${baselineSet === chosen ? " (this set is the baseline)" : ""}`)
for (const failure of current.failures) console.log(`  failed ${failure}`)
if (current.skillsUsed.some(used => used.length)) console.log(`Skills used per run: ${current.skillsUsed.map(used => used.join(", ") || "none").join(" | ")}`)
else if (current.key?.endsWith("skill")) console.log("Skills used per run: none")
console.log("\nCost to the agent (median, range)")
for (const [name, label] of METRICS) {
  const m = current.metrics[name]
  const was = change ? `   baseline ${fmt(name, change.metrics[name].baseline)}` : ""
  console.log(`  ${label.padEnd(17)} ${fmt(name, m.median).padStart(8)}   ${fmt(name, m.min)} to ${fmt(name, m.max)}${was}`)
}
console.log(`\nRecurring findings (in at least ${Math.min(2, current.runs)} of ${current.runs} runs)`)
if (!current.recurring.length) console.log("  none")
for (const g of current.recurring) console.log(`  ${g.runs} of ${current.runs}  ${g.command} · ${g.rubric}${g.major ? ` (${g.major} major)` : ""}\n           e.g. ${g.example}`)
if (current.once) console.log(`  plus ${current.once} findings seen in one run only (--json lists them)`)
if (change) {
  console.log(`\nAgainst the baseline ${change.set} (passed ${change.passed})`)
  console.log("  findings per run, by command (baseline -> this set)")
  for (const [cmd, n] of Object.entries(change.byCommand)) console.log(`    ${cmd.padEnd(32)} ${n.baseline.toFixed(1)} -> ${n.current.toFixed(1)}`)
  console.log("  recurring findings by command and rubric line (the judge's rubric choice varies, so read these as leads)")
  console.log(`    appeared:  ${change.appeared.join("; ") || "none"}`)
  console.log(`    went away: ${change.wentAway.join("; ") || "none"}`)
} else if (!baselineSet) console.log(`\nNo baseline for ${current.key}. Keep one with npm run ux:agent -- --keep <set>.`)
