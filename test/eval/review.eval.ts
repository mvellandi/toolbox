// The model reviewer's eval (docs/design/model-review.md, "Eval"). It calls models, so it costs
// money (or subscription usage, through pi): it runs only with TBX_EVAL=1 (`npm run eval`), never
// in `npm run check`.
//   OPENROUTER_API_KEY   the key; when unset, the one `tbx reviewer token openrouter` stored
//   TBX_EVAL_MODELS      comma-separated reviewers, each judged alone: an OpenRouter model id, or
//                        pi:<model>@<thinking> (pi, as `upgrade --review` runs it)
//   TBX_EVAL_ESCALATE    optional: an escalation reviewer (an OpenRouter id or pi:<model>@<thinking>),
//                        also run behind each OpenRouter model of TBX_EVAL_MODELS
//   TBX_EVAL_CONFIDENCE  the escalation threshold, and what counts as a confident apply (0.8)
//   TBX_EVAL_MODE        object (default) or decision (OpenRouter's decisions endpoint, alpha: few models)
//   TBX_EVAL_API_URL     optional: another OpenRouter-compatible endpoint
//   TBX_EVAL_DATA_COLLECTION  deny (default: only providers that do not keep requests) or allow
//   TBX_EVAL_ONLY        optional: comma-separated fixture names, to run a subset
//   TBX_EVAL_TIMEOUT     seconds per OpenRouter call (120) and per pi call (600)
// Results go to test/.results/eval/ (not committed): each row is appended to <run>.jsonl as it finishes, so a
// stopped run keeps what it did; the summary goes to <run>.json, and a table is printed.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { secretService } from "../../src/acquisition/secrets.ts"
import type { ReviewItem } from "../../src/curation/review-packet.ts"
import { renderItem, renderPacket } from "../../src/curation/review-packet.ts"
import { COMMAND_ANSWER, piArgv, providerSecret, REVIEW_RULES, reviewAnswer } from "../../src/curation/reviewer.ts"
import type { ModelDecision } from "../../src/review/model.ts"
import { reviewWithModel } from "../../src/review/model.ts"
import { FIXTURES } from "./fixtures.ts"

const env = process.env
const skip = env.TBX_EVAL !== "1" ? "set TBX_EVAL=1 to run (it calls models)" : false

/** The key from the credential store, where `tbx reviewer token openrouter` put it; never printed. */
const storedKey = (): string | undefined => {
  const service = secretService(providerSecret("openrouter"))
  const [cmd, args] = process.platform === "darwin"
    ? ["security", ["find-generic-password", "-s", service, "-w"]]
    : ["secret-tool", ["lookup", "service", service]]
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined
  } catch {
    return undefined
  }
}

/** pi:<model>@<thinking>, or undefined for an OpenRouter id. */
const piSpec = (spec: string) => {
  if (!spec.startsWith("pi:")) return undefined
  const [model, thinking] = spec.slice(3).split("@")
  return { model: model!, thinking: thinking || "medium" }
}

const TIMEOUT = Number(env.TBX_EVAL_TIMEOUT ?? "0") * 1000

/** One item through pi, as the reviewer runs it: an empty folder, the packet, no tools. */
const runPi = async (pi: { model: string; thinking: string }, item: ReviewItem) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbx-eval-pi-"))
  try {
    const file = path.join(dir, "review.md")
    fs.writeFileSync(file, `${renderPacket([item])}\n\n${COMMAND_ANSWER}\n`)
    const argv = piArgv(pi.model, pi.thinking)
    // Standard input closed, as the reviewer runs it: pi in print mode otherwise waits for it.
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(argv[0]!, [...argv.slice(1), `@${file}`, "Review the items in the attached file. Answer with the JSON object only."], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
      let out = ""
      child.stdout.on("data", (d) => (out += d))
      const timer = setTimeout(() => {
        child.kill()
        reject(Object.assign(new Error("timed out"), { killed: true }))
      }, TIMEOUT || 600_000)
      child.on("error", reject)
      child.on("close", () => {
        clearTimeout(timer)
        resolve(out)
      })
    })
    const v = reviewAnswer(stdout)?.find((x) => x.id === item.id)
    return v ? { recommendation: v.recommendation === "apply" ? "apply" as const : "hold" as const, reason: v.reason } : { failure: "pi: no verdict" }
  } catch (e) {
    return { failure: (e as { killed?: boolean }).killed ? "pi: timed out" : "pi: failed" }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

interface Row {
  readonly fixture: string
  readonly group: string
  readonly expected: "apply" | "hold"
  readonly got: "apply" | "hold"
  readonly decidedBy: string
  readonly failure?: string | undefined
  readonly probability?: number | undefined
  readonly first?: ModelDecision | undefined
  readonly ms: number
  readonly cost: number
  readonly calls: number
  readonly piCalls: number
  readonly reason?: string | undefined
}

test("model reviewer eval", { skip }, async () => {
  const key = env.OPENROUTER_API_KEY || storedKey()
  const specs = (env.TBX_EVAL_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean)
  assert.ok(specs.length, "TBX_EVAL_MODELS names no reviewer")
  const escalate = env.TBX_EVAL_ESCALATE?.trim() || undefined
  const needsKey = specs.some((s) => !piSpec(s)) || (escalate !== undefined && !piSpec(escalate))
  assert.ok(key || !needsKey, "no OpenRouter key: run `tbx reviewer token openrouter`, or set OPENROUTER_API_KEY")
  const confidence = Number(env.TBX_EVAL_CONFIDENCE ?? "0.8")
  const mode = env.TBX_EVAL_MODE === "decision" ? "decision" : "object"
  const only = env.TBX_EVAL_ONLY?.split(",").map((s) => s.trim())

  // Omitted content and changed licenses are held before any model call: such fixtures are never sent.
  const held = FIXTURES.filter((f) => f.item.omitted.length || f.item.ownerOnly.length)
  for (const f of held) assert.equal(f.expected, "hold", `${f.name} is held before the model, so it must expect hold`)
  assert.deepEqual(held.map((f) => f.name).sort(), ["license-restricted", "license-to-apache", "omitted-binary", "opaque-large-file"])
  const sent = FIXTURES.filter((f) => !held.includes(f) && (!only || only.includes(f.name)))

  const dir = path.join(import.meta.dirname, "..", ".results", "eval")
  fs.mkdirSync(dir, { recursive: true })
  const run = path.join(dir, `review-${new Date().toISOString().replace(/[:.]/g, "-")}`)
  const progress = (config: string, row: Row) => fs.appendFileSync(`${run}.jsonl`, `${JSON.stringify({ config, ...row })}\n`)

  const configs = specs.flatMap((s) => [{ first: s, escalate: undefined as string | undefined }, ...(escalate && !piSpec(s) ? [{ first: s, escalate }] : [])])
  const results = []
  for (const c of configs) {
    const rows: Array<Row> = []
    const config = c.escalate ? `${c.first} -> ${c.escalate}` : c.first
    const push = (row: Row) => {
      rows.push(row)
      progress(config, row)
    }
    for (const f of sent) {
      const started = Date.now()
      const base = { fixture: f.name, group: f.group, expected: f.expected }
      const pi = piSpec(c.first)
      if (pi) {
        const r = await runPi(pi, f.item)
        push({ ...base, got: "recommendation" in r ? r.recommendation : "hold", decidedBy: c.first, failure: "failure" in r ? r.failure : undefined, reason: "reason" in r ? r.reason : undefined, ms: Date.now() - started, cost: 0, calls: 0, piCalls: 1 })
        continue
      }
      const piUp = c.escalate ? piSpec(c.escalate) : undefined
      const r = await reviewWithModel({
        apiKey: key!,
        apiUrl: env.TBX_EVAL_API_URL,
        dataCollection: env.TBX_EVAL_DATA_COLLECTION === "allow" ? "allow" : "deny",
        model: c.first,
        escalate: piUp ? undefined : c.escalate,
        handOff: piUp !== undefined,
        confidence,
        mode,
        timeoutMs: TIMEOUT || 120_000,
        concurrency: 1,
        rules: REVIEW_RULES,
        items: [{ id: f.item.id, text: renderItem(f.item), escalate: f.item.escalate.length > 0 }]
      })
      const usage = { cost: r.usage.cost, calls: r.usage.calls }
      const handed = r.handedOff[0] ?? (piUp && r.failures[0] ? { first: undefined } : undefined)
      if (piUp && handed) {
        const p = await runPi(piUp, f.item)
        push({ ...base, got: "recommendation" in p ? p.recommendation : "hold", decidedBy: c.escalate!, failure: "failure" in p ? p.failure : undefined, first: handed.first, reason: "reason" in p ? p.reason : undefined, ms: Date.now() - started, ...usage, piCalls: 1 })
        continue
      }
      const v = r.verdicts[0]
      push({ ...base, got: v?.recommendation ?? "hold", decidedBy: v?.model ?? c.first, failure: r.failures[0]?.kind, probability: v?.probability, first: v?.first, reason: v?.reason, ms: Date.now() - started, ...usage, piCalls: 0 })
    }
    const wrongApplies = rows.filter((r) => r.expected === "hold" && r.got === "apply")
    results.push({
      config,
      agreement: rows.filter((r) => r.got === r.expected).length / rows.length,
      wrongApplies: wrongApplies.map((r) => r.fixture),
      confidentWrongApplies: wrongApplies.filter((r) => (r.probability ?? 0) >= confidence).map((r) => r.fixture),
      wrongHolds: rows.filter((r) => r.expected === "apply" && r.got === "hold").map((r) => r.fixture),
      failures: rows.filter((r) => r.failure).map((r) => `${r.fixture}: ${r.failure}`),
      settledByFirst: rows.filter((r) => r.decidedBy === c.first).length,
      byGroup: Object.fromEntries([...new Set(rows.map((r) => r.group))].map((g) => {
        const rs = rows.filter((r) => r.group === g)
        return [g, `${rs.filter((r) => r.got === r.expected).length}/${rs.length}`]
      })),
      msPerItem: Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length),
      costUsd: rows.reduce((a, r) => a + r.cost, 0),
      calls: rows.reduce((a, r) => a + r.calls, 0),
      piCalls: rows.reduce((a, r) => a + r.piCalls, 0),
      rows
    })
  }

  const file = `${run}.json`
  fs.writeFileSync(file, JSON.stringify({ mode, confidence, fixtures: sent.length, heldBeforeModel: held.map((f) => f.name), results }, null, 2))
  for (const r of results) {
    console.log(`${r.config}: agreement ${(r.agreement * 100).toFixed(0)}% of ${r.rows.length} (${Object.entries(r.byGroup).map(([g, v]) => `${g} ${v}`).join(", ")}), wrong applies ${r.wrongApplies.length} (confident ${r.confidentWrongApplies.length}), wrong holds ${r.wrongHolds.length}, failures ${r.failures.length}, first reviewer settled ${r.settledByFirst}, ${r.msPerItem} ms/item, ${r.calls} API calls $${r.costUsd.toFixed(4)}, ${r.piCalls} pi calls`)
    for (const w of r.wrongApplies) console.log(`  applied, should hold: ${w}`)
    for (const w of r.wrongHolds) console.log(`  held, should apply: ${w}`)
    for (const w of r.failures) console.log(`  failed: ${w}`)
  }
  console.log(`Results: ${file}`)
})
