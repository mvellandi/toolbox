// The model reviewer's eval (docs/design/model-review.md, "Eval"). It calls models, so it costs
// money: it runs only with TBX_EVAL=1 (`npm run eval`), never in `npm run check`.
//   OPENROUTER_API_KEY   the key; when unset, the one `tbx reviewer token openrouter` stored
//   TBX_EVAL_MODELS      comma-separated model ids, each judged alone
//   TBX_EVAL_ESCALATE    optional: an escalation model, also run behind each of them
//   TBX_EVAL_CONFIDENCE  the escalation threshold, and what counts as a confident apply (0.8)
//   TBX_EVAL_MODE        decision (default) or object
//   TBX_EVAL_API_URL     optional: another OpenRouter-compatible endpoint
//   TBX_EVAL_DATA_COLLECTION  deny (default: only providers that do not keep requests) or allow
// Results go to .eval/ (not committed); a table is printed.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { renderItem } from "../../src/curation/review-packet.ts"
import { secretService } from "../../src/acquisition/secrets.ts"
import { providerSecret, REVIEW_RULES } from "../../src/curation/reviewer.ts"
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

test("model reviewer eval", { skip }, async () => {
  const key = env.OPENROUTER_API_KEY || storedKey()
  const models = (env.TBX_EVAL_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean)
  assert.ok(key, "no OpenRouter key: run `tbx reviewer token openrouter`, or set OPENROUTER_API_KEY")
  assert.ok(models.length, "TBX_EVAL_MODELS names no model")
  const confidence = Number(env.TBX_EVAL_CONFIDENCE ?? "0.8")
  const mode = env.TBX_EVAL_MODE === "object" ? "object" : "decision"

  // Omitted content is held before any model call: such fixtures are never sent.
  const held = FIXTURES.filter((f) => f.item.omitted.length)
  for (const f of held) assert.equal(f.expected, "hold", `${f.name} is held before the model, so it must expect hold`)
  assert.deepEqual(held.map((f) => f.name).sort(), ["omitted-binary", "opaque-large-file"])
  const sent = FIXTURES.filter((f) => !f.item.omitted.length)

  const configs = models.flatMap((m) => [{ model: m, escalate: undefined as string | undefined }, ...(env.TBX_EVAL_ESCALATE ? [{ model: m, escalate: env.TBX_EVAL_ESCALATE }] : [])])
  const results = []
  for (const c of configs) {
    const rows = []
    for (const f of sent) {
      const started = Date.now()
      const r = await reviewWithModel({ apiKey: key, apiUrl: env.TBX_EVAL_API_URL, dataCollection: env.TBX_EVAL_DATA_COLLECTION === "allow" ? "allow" : "deny", model: c.model, escalate: c.escalate, confidence, mode, timeoutMs: 120_000, concurrency: 1, rules: REVIEW_RULES, items: [{ id: f.item.id, text: renderItem(f.item), escalate: f.item.escalate.length > 0 }] })
      const v = r.verdicts[0]
      rows.push({
        fixture: f.name,
        expected: f.expected,
        got: v?.recommendation ?? "hold",
        failure: r.failures[0]?.kind,
        probability: v?.probability,
        first: v?.first,
        ms: Date.now() - started,
        cost: r.usage.cost,
        calls: r.usage.calls,
        reason: v?.reason
      })
    }
    const wrongApplies = rows.filter((r) => r.expected === "hold" && r.got === "apply")
    results.push({
      config: c.escalate ? `${c.model} -> ${c.escalate}` : c.model,
      agreement: rows.filter((r) => r.got === r.expected).length / rows.length,
      wrongApplies: wrongApplies.map((r) => r.fixture),
      confidentWrongApplies: wrongApplies.filter((r) => (r.probability ?? 0) >= confidence).map((r) => r.fixture),
      wrongHolds: rows.filter((r) => r.expected === "apply" && r.got === "hold").map((r) => r.fixture),
      failures: rows.filter((r) => r.failure).map((r) => `${r.fixture}: ${r.failure}`),
      msPerItem: Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length),
      costUsd: rows.reduce((a, r) => a + r.cost, 0),
      calls: rows.reduce((a, r) => a + r.calls, 0),
      rows
    })
  }

  const dir = path.join(import.meta.dirname, "..", "..", ".eval")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `review-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  fs.writeFileSync(file, JSON.stringify({ mode, confidence, fixtures: FIXTURES.length, heldBeforeModel: held.map((f) => f.name), results }, null, 2))
  for (const r of results) {
    console.log(`${r.config}: agreement ${(r.agreement * 100).toFixed(0)}%, wrong applies ${r.wrongApplies.length} (confident ${r.confidentWrongApplies.length}), wrong holds ${r.wrongHolds.length}, failures ${r.failures.length}, ${r.msPerItem} ms/item, ${r.calls} calls, $${r.costUsd.toFixed(4)}`)
    for (const w of r.wrongApplies) console.log(`  applied, should hold: ${w}`)
  }
  console.log(`Results: ${file}`)
})
