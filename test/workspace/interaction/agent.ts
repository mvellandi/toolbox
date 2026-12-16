import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { collectionId } from "../../support/curation-journey.ts"

const help = "open | resume DRAFT | capture | find WORDS | point NUMBER | remember-focus | late | old-focus | propose | compare WORDS | candidate WORDS | request-review | impact | preview | mark LABEL | quit | raw v1 JSON"
const root = process.argv[2]
if (!root) throw new Error("Pass the trial directory printed by serve.ts")
const { origin, agent } = JSON.parse(readFileSync(path.join(root, "agent.json"), "utf8")) as { origin: string; agent: string }
if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)) throw new Error("Expected a loopback trial server")

type Body = Readonly<Record<string, unknown>>
interface Resume {
  draft: string; revision: number; selected: string[]; view: string; error?: string; focus?: { token: string }
}
interface Skill { id: string; name: string; plugin?: string }
interface Display {
  revision: number; view: string; skills: Skill[]
}

const call = async <T>(input: Body): Promise<T> => (await fetch(origin + "/agent", {
  method: "POST",
  headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" },
  body: JSON.stringify({ v: 1, ...input }), signal: AbortSignal.timeout(10_000)
})).json() as Promise<T>
let draft: string | undefined, opened: Display | undefined, shown: Display | undefined, oldFocus: string | undefined
interface CandidateEvidence { draft: string; revision: number; candidate: string; evidence: string }
let candidate: CandidateEvidence | undefined
const resume = () => call<Resume>({ op: "resume", draft })
const request = () => randomUUID()
const error = (code: string) => ({ v: 1, error: code, written: false })
const display = ({ revision, skills }: Display) => ({ draft, revision,
  rows: skills.map((skill, i) => ({ number: i + 1, name: skill.name, plugin: skill.plugin })) })

async function selection() {
  const state = await resume()
  if (state.error) return state
  const items = state.selected.length ? await call<{ items: Skill[]; revision: number }>({ op: "inspect", draft, ids: state.selected })
    : { items: [], revision: state.revision }
  if (state.revision !== items.revision) return error("stale-view")
  shown = { revision: state.revision, view: state.view, skills: items.items }
  return display(shown)
}

async function command(line: string): Promise<unknown> {
  if (line.startsWith("{")) return call(JSON.parse(line) as Body)
  const [op, ...words] = line.split(/\s+/)
  const arg = words.join(" ")
  switch (op) {
    case "open": {
      const result = await call<{ draft?: string }>({ op, request: request(), intent: "copy", base: "design", target: "review",
        collection: collectionId, goal: "Make a small review kit from design. Keep the existing toolbox." })
      if (!result.draft) return result
      draft = result.draft
      oldFocus = undefined
      const captured = await selection()
      opened = shown
      return captured
    }
    case "resume":
      if (arg && arg !== draft) {
        draft = arg
        opened = shown = oldFocus = undefined
      }
      return resume()
    case "capture":
      shown = undefined
      return selection()
    case "find": {
      shown = undefined
      const results = await call<{ matches?: Skill[]; view: string; revision: number }>({ op, draft, query: arg })
      if (!results.matches) return results
      shown = { revision: results.revision, view: results.view, skills: results.matches }
      return display(shown)
    }
    case "point": {
      const at = Number(arg)
      if (!shown?.skills[at - 1] || !/^[1-9][0-9]*$/.test(arg)) return error("no-displayed-reference")
      const result = await call<{ focus?: { token: string } }>({ op, draft, request: request(), view: shown.view, ids: shown.skills.map(({ id }) => id), at })
      oldFocus ??= result.focus?.token
      return result
    }
    case "remember-focus": {
      const state = await resume()
      if (!state.focus) return state.error ? state : error("point-first")
      oldFocus = state.focus.token
      return { v: 1, remembered: true }
    }
    case "late":
    case "propose": {
      const voice = opened?.skills.find(({ name, plugin }) => name === "voice" && plugin === "words")
      if (!voice || !opened) return error("open-trial-first")
      const expected = op === "late" ? opened.revision : (await resume()).revision
      return call({ op: "propose", draft, expected, request: request(), changes: [{ op: "remove", id: voice.id }],
        reason: "Voice coaching is outside the review goal." })
    }
    case "old-focus":
      if (!oldFocus) return error("point-first")
      return call({ op: "edit", draft, expected: (await resume()).revision, request: request(), focus: oldFocus,
        changes: [{ op: "remove" }], reason: "The earlier request referred to this skill." })
    case "compare": {
      const result = await call<{ matches?: Skill[] }>({ op: "find", draft, query: arg })
      return result.matches?.length ? call({ op, draft, ids: result.matches.map(({ id }) => id) }) : result
    }
    case "candidate": {
      candidate = undefined
      const results = await call<{ matches?: Skill[]; revision: number; next?: string }>({ op: "find", draft, query: arg, scope: "candidate" })
      if (!results.matches) return results
      if (results.matches.length !== 1 || results.next) return error("choose-one-candidate")
      const found = await call<CandidateEvidence>({ op, draft, candidate: results.matches[0]!.id, expected: results.revision })
      if (found.evidence) candidate = found
      return found
    }
    case "request-review": return candidate?.draft === draft && candidate
      ? call({ op, draft, candidate: candidate.candidate, expected: candidate.revision, evidence: candidate.evidence })
      : error("inspect-candidate-first")
    case "impact": return call({ op, draft, expected: (await resume()).revision })
    case "preview": return call({ op, draft, expected: (await resume()).revision })
    case "mark": return call({ op, marker: arg })
    default: return { commands: help }
  }
}

console.error(help)
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  if (line.trim() === "quit") break
  if (!line.trim()) continue
  try {
    console.log(JSON.stringify(await command(line.trim())))
  } catch {
    console.log(JSON.stringify(error("client")))
  }
}
