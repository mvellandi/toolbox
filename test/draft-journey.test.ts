import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { collectionId, curationFixture } from "./support/curation-journey.ts"
import type { Body } from "./support/draft-client.ts"
import { simulatedAgent, trustedClient } from "./support/draft-client.ts"
import { tmpDir } from "./support/helpers.ts"
import { runDraftJourney } from "./workspace/journeys/collaborative-curation.ts"

interface Choice {
  readonly id: string
  readonly action: string
  readonly protected: boolean
  readonly reason: string
}

interface Reply {
  readonly draft: string
  readonly revision: number
  readonly error?: string
  readonly changed: ReadonlyArray<string>
  readonly written?: boolean
  readonly view: string
  readonly selected: ReadonlyArray<string>
  readonly whole: ReadonlyArray<string>
  readonly focus?: { readonly ids: ReadonlyArray<string>; readonly token: string }
  readonly choices: ReadonlyArray<Choice>
  readonly proposals: ReadonlyArray<{ id: string; changes: ReadonlyArray<{ id: string }>; reason: string }>
  readonly dismissed: ReadonlyArray<{ subject: string; reason: string }>
  readonly canUndo: boolean
  readonly proposal: string
  readonly goal: string
  readonly base: string
  readonly target: string
  readonly collection: string
  readonly questions: ReadonlyArray<string>
  readonly matches: ReadonlyArray<{ id: string; name: string; plugin?: string; summary: string; review: string }>
  readonly items: ReadonlyArray<{ id: string; name: string; plugin?: string }>
}

test("Assignment A steps 1–4 using an offline draft and new CLI agent processes", async (t) => {
  const root = tmpDir("tbx-draft-journey-")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const fixture = curationFixture(root)
  const bin = path.join(root, "no-external-effects")
  const trace = path.join(root, "external-effects.log")
  fs.mkdirSync(bin)
  for (const command of ["git", "curl", "ssh", "npm", "codex"]) {
    fs.writeFileSync(path.join(bin, command), '#!/bin/sh\nprintf "%s\\n" "$0" >> "$TBX_DRAFT_EFFECT_LOG"\nexit 1\n', { mode: 0o700 })
  }
  Object.assign(fixture.env, { PATH: bin + path.delimiter + process.env.PATH, TBX_DRAFT_EFFECT_LOG: trace })
  const effects = () => fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n") : []
  const human = trustedClient(fixture, "human")
  let agent = simulatedAgent(fixture)
  let draft: string, proposal: string, oldFocus: string, openRevision: number
  const fixtures = new Map<string, string>()
  let sequence = 0
  const request = () => "journey-" + ++sequence

  const name = (id: string) => fixtures.get(id) ?? assert.fail("Unmapped fixture handle " + id)
  const id = (key: string) => [...fixtures].find((item) => item[1] === key)?.[0] ?? assert.fail(key)
  const current = () => agent<Reply>({ op: "resume", draft })
  const act = async (input: Body) => {
    const reply = await human({ draft, request: request(), expected: current().revision, ...input })
    assert.ok(!("error" in reply), JSON.stringify(reply))
  }
  const excludes = (state: Reply, protectedOnly = false) => Object.fromEntries(state.choices
    .filter((choice) => choice.action === "exclude" && (!protectedOnly || choice.protected))
    .map((choice) => [name(choice.id), choice.reason]))
  const dismissals = (state: Reply) => Object.fromEntries(state.dismissed.map((item) => [name(item.subject), item.reason]))
  const focused = (state: Reply) => name(state.focus?.ids[0] ?? assert.fail("Expected focus"))

  await runDraftJourney(fixture, async (action) => {
    switch (action.op) {
      case "open": {
        const opened = agent<Reply>({ op: "open", request: request(), goal: action.goal, intent: action.intent,
          base: action.base, target: action.target, collection: action.collection })
        draft = opened.draft
        openRevision = opened.revision
        for (const item of agent<Reply>({ op: "inspect", draft, ids: [...opened.selected, ...opened.whole] }).items) {
          fixtures.set(item.id, item.plugin ? `${item.plugin}/${item.name}` : item.name)
        }
        return { selected: opened.selected.map(name), whole: opened.whole.map(name) }
      }
      case "point": {
        const row = id(action.skill)
        const view = agent<Reply>({ op: "inspect", draft, ids: [row] }).view
        const result = await human({ op: "point", draft, request: request(), ids: [row], view })
        assert.ok("focus" in result && result.focus && "revision" in result)
        const resumed = current()
        assert.equal(result.revision, resumed.revision)
        if ("remember" in action) {
          oldFocus = result.focus!.token
          return { focus: focused(resumed), canUndo: resumed.canUndo }
        }
        return { focus: focused(resumed) }
      }
      case "remove": {
        if (action.actor === "agent") {
          const result = agent<Reply>({ op: "edit", draft, expected: current().revision, request: request(),
            changes: [{ op: "remove" }], reason: "Remove this.", focus: oldFocus })
          const state = current()
          return { error: result.error, written: result.written, selected: state.selected.map(name), focus: focused(state) }
        }
        await act({ op: "edit", changes: [{ op: "remove", id: id(action.skill) }], reason: action.reason })
        const state = current()
        return { selected: state.selected.map(name), protectedExclusions: excludes(state, true) }
      }
      case "propose": {
        const result = agent<Reply>({ op: "propose", draft, expected: openRevision, request: request(),
          changes: [{ op: "remove", id: id(action.remove) }], reason: action.reason })
        return { error: result.error, changed: result.changed.map(name), written: result.written }
      }
      case "resume-and-propose": {
        const result = agent<Reply>({ op: "propose", draft, expected: current().revision, request: request(),
          changes: [{ op: "remove", id: id(action.remove) }], reason: action.reason })
        proposal = result.proposal
        const state = current()
        const pending = state.proposals.find(({ id }) => id === proposal) ?? assert.fail("No proposal")
        return { selected: state.selected.map(name), proposed: { remove: name(pending.changes[0]!.id), reason: pending.reason } }
      }
      case "accept": {
        await act({ op: "accept", subject: proposal })
        const state = current()
        return { selected: state.selected.map(name), exclusions: excludes(state) }
      }
      case "compare": {
        const result = agent<Reply>({ op: "find", draft, query: action.query, scope: "candidate" })
        assert.equal(result.matches.length, 1)
        const candidate = result.matches[0]!
        fixtures.set(candidate.id, "catalog:wordsmith:skills/rhyme")
        assert.equal(current().revision, result.revision, "comparison leaves the draft unchanged")
        return { selected: current().selected.map(name), candidate: { id: name(candidate.id), summary: candidate.summary,
          review: candidate.review }, effects: effects() }
      }
      case "dismiss": {
        await act({ op: "dismiss", subject: id(action.candidate), reason: action.reason })
        const state = current()
        return { selected: state.selected.map(name), dismissed: dismissals(state) }
      }
      case "close-clients":
        // Neither adapter holds a writer or session between invocations.
        agent = simulatedAgent(fixture)
        return {}
      case "resume": {
        const state = current()
        assert.equal(state.collection, collectionId)
        return { goal: state.goal, base: state.base, target: state.target, collection: state.collection,
          selected: state.selected.map(name), exclusions: excludes(state), protectedExclusions: excludes(state, true),
          dismissed: dismissals(state), focus: focused(state), proposals: state.proposals, questions: state.questions }
      }
      case "undo":
      case "redo": {
        await act({ op: action.op })
        const state = current()
        return { selected: state.selected.map(name), exclusions: excludes(state), focus: focused(state), dismissed: dismissals(state) }
      }
      default:
        return assert.fail("Unexpected save action in the draft journey")
    }
  })
  assert.deepEqual(effects(), [])
})
