// Agent journeys (docs/design/testing-workspace.md): a real agent does a task with tbx in the fixture world,
// every tbx call is logged, a check decides the outcome, and a judge writes findings about tbx's responses.
// It calls models (subscription usage through Claude Code): run it deliberately, never from `npm run check`.
//   npm run ux:agent -- [--task apply-ready] [--runs 3] [--model sonnet] [--skill] [--judge-model sonnet] [--no-judge]
//   npm run ux:agent -- --keep <set>   keeps a set of runs as the baseline the report compares with
// --skill gives the agent tbx's own agent skills (agent-skills/), as a plugin for this session only.
// Results: test/.results/agents/<run>/ (task, calls.jsonl, transcript.jsonl, summary.json), listed in index.json there.
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { parseArgs } from "node:util"
import { buildFixture, cli, repo, setups } from "../../support/world.ts"
import { agents } from "../paths.ts"
import { judge } from "./judge.mjs"
import { tasks } from "./tasks.js"

const { values } = parseArgs({ options: {
  task: { type: "string", default: tasks[0]!.id },
  runs: { type: "string", default: "1" },
  model: { type: "string", default: "sonnet" },
  "judge-model": { type: "string", default: "sonnet" },
  "no-judge": { type: "boolean", default: false },
  skill: { type: "boolean", default: false },
  keep: { type: "string" },
  budget: { type: "string", default: "1" }
} })
const out = agents
const indexFile = path.join(out, "index.json")
const baselineFile = path.join(out, "baseline.json")
const readIndex = (): Array<any> => fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, "utf8")) : []

if (values.keep) {
  const runs = readIndex().filter((r) => (r.set ?? r.id.replace(/-\d+$/, "")) === values.keep)
  if (!runs.length) throw new Error(`no runs in set ${values.keep}; sets are listed by npm run ux:agent:report`)
  const key = `${runs[0].task} · ${runs[0].model} · ${runs[0].condition ?? "cold"}`
  const kept = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, "utf8")) : {}
  fs.writeFileSync(baselineFile, JSON.stringify({ ...kept, [key]: values.keep }, null, 2))
  console.log(`Kept ${values.keep} (${runs.length} runs) as the baseline for ${key}.`)
  process.exit(0)
}

const found = tasks.find((t) => t.id === values.task)
if (!found) throw new Error(`unknown task ${values.task}; tasks: ${tasks.map((t) => t.id).join(", ")}`)
const task = found

fs.mkdirSync(out, { recursive: true })
const wrapper = path.join(import.meta.dirname, "tbx-wrapper.mjs")
const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")
const condition = values.skill ? "skill" : "cold"
/** Runs started by one command form a set, which the report reads together. */
const set = `${task.id}${values.skill ? "-skill" : ""}-${stamp}`

/** tbx's agent skills as a plugin folder, so the agent gets them without anything written to the real HOME. */
function skillPlugin(root: string) {
  const dir = path.join(root, "tbx-skills")
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "tbx-skills", description: "tbx's agent skills, for an agent journey trial" }))
  fs.cpSync(path.join(repo, "agent-skills"), path.join(dir, "skills"), { recursive: true })
  return dir
}

/** One run: the agent in a fresh fixture, then the check, then the judge. */
async function once(index: number) {
  const id = `${set}-${index}`
  const dir = path.join(out, id)
  fs.mkdirSync(dir)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tbx-agent-"))
  try {
    const fixture = buildFixture(root)
    if (task.setup) setups[task.setup]!(fixture)
    const project = path.join(root, "project")
    fs.mkdirSync(project)
    // Only what the fixture changes goes to the wrapper; the rest of the environment is the agent's own.
    const env = Object.fromEntries(Object.entries(fixture.env).filter(([k, v]) => process.env[k] !== v))
    const start = Date.now()
    fs.writeFileSync(path.join(root, "wrapper.json"), JSON.stringify({ cli, env, log: path.join(dir, "calls.jsonl"), start }))
    const bin = path.join(root, "agent-bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "tbx"), `#!/bin/sh\nexec "${process.execPath}" "${wrapper}" "${path.join(root, "wrapper.json")}" "$@"\n`, { mode: 0o755 })

    const args = ["-p", task.instruction, "--output-format", "stream-json", "--verbose", "--model", values.model!,
      "--tools", values.skill ? "Bash,Skill" : "Bash", "--allowedTools", "Bash(tbx:*)", "Bash(tbx *)", ...(values.skill ? ["Skill"] : []), "--permission-mode", "dontAsk",
      "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", values.budget!,
      ...(values.skill ? ["--plugin-dir", skillPlugin(root)] : [])]
    const child = spawn("claude", args, { cwd: project, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] })
    const transcript = fs.createWriteStream(path.join(dir, "transcript.jsonl"))
    let result: any, stderr = ""
    child.stderr.on("data", (d) => (stderr += d))
    for await (const line of readline.createInterface({ input: child.stdout })) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      transcript.write(`${JSON.stringify({ t: Date.now() - start, event })}\n`)
      if (event.type === "result") result = event
    }
    await new Promise((resolve) => child.on("close", resolve))
    transcript.end()

    const outcome = task.check(fixture, result?.result ?? "")
    const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
    const calls = read(path.join(dir, "calls.jsonl"))
    const events = read(path.join(dir, "transcript.jsonl")).map((r: any) => r.event)
    const uses = events.flatMap((e: any) => e.type === "assistant" ? e.message.content.filter((c: any) => c.type === "tool_use") : [])
    const refused = new Set(events.flatMap((e: any) => e.type === "user" && Array.isArray(e.message.content) ? e.message.content.filter((c: any) => c.type === "tool_result" && c.is_error && /permission|denied|not allowed/i.test(JSON.stringify(c.content))).map((c: any) => c.tool_use_id) : []))
    const denied = uses.filter((u: any) => refused.has(u.id)).map((u: any) => String(u.input?.command ?? JSON.stringify(u.input)))
    const summary: any = {
      id, set, condition, task: task.id, title: task.title, instruction: task.instruction, model: values.model, at: new Date(start).toISOString(),
      outcome,
      answer: result?.result ?? null,
      error: result ? (result.is_error ? result.subtype : undefined) : `the agent gave no result${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`,
      metrics: {
        tbxCalls: calls.length,
        failedCalls: calls.filter((c: any) => c.exit !== 0).length,
        outputChars: calls.reduce((n: number, c: any) => n + c.stdout.length + c.stderr.length, 0),
        deniedCommands: denied.length,
        turns: result?.num_turns ?? null,
        agentCostUsd: result?.total_cost_usd ?? null,
        seconds: Math.round((Date.now() - start) / 1000),
        skillsUsed: uses.filter((u: any) => u.name === "Skill").map((u: any) => String(u.input?.skill ?? u.input?.name ?? "?"))
      }
    }
    if (!values["no-judge"]) summary.judge = await judge({ task, calls, denied, answer: summary.answer, outcome }, { model: values["judge-model"]! })
    fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2))
    return summary
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const summaries = []
for (let i = 1; i <= Number(values.runs); i++) {
  const s = await once(i)
  summaries.push(s)
  const m = s.metrics
  console.log(`${s.id}: ${s.outcome.passed ? "passed" : "FAILED"} (${s.outcome.detail}); ${m.tbxCalls} tbx calls, ${m.failedCalls} failed, ${m.deniedCommands} refused other commands, ${m.outputChars} characters of tbx output, ${m.turns} turns, $${(m.agentCostUsd ?? 0).toFixed(3)}${s.judge ? `; judge: ${s.judge.findings?.length ?? 0} findings` : ""}`)
  for (const f of s.judge?.findings ?? []) console.log(`  [${f.severity}] call ${f.seq} · ${f.rubric}: ${f.observation} → ${f.suggestion}`)
  if (s.judge?.error) console.log(`  judge: ${s.judge.error}`)
}
fs.writeFileSync(indexFile, JSON.stringify([...summaries.map((s) => ({ id: s.id, set, condition, task: s.task, title: s.title, at: s.at, model: s.model, passed: s.outcome.passed })), ...readIndex()], null, 2))
const passed = summaries.filter((s) => s.outcome.passed).length
console.log(`${passed} of ${summaries.length} runs passed (set ${set}). Report: npm run ux:agent:report. Look at them in the workstation: npm run ux:serve, then Agent journeys.`)
