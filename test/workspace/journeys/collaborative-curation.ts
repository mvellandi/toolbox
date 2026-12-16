import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { collectionId, installed, reviewDefinition, reviewPath, snapshotTree, succeeded } from "../../support/curation-journey.ts"
import type { CurationFixture } from "../../support/curation-journey.ts"

const goal = "Make a small review kit from design. Keep the existing toolbox."
const selected = ["words/edit", "shapes/circle"]
const all = ["words/edit", "words/voice", "shapes/circle", "shapes/square"]
const withVoice = ["words/edit", "words/voice", "shapes/circle"]
const squareReason = "Round examples are enough."
const voiceReason = "Voice coaching is outside the review goal."
const rhymeReason = "Rhyming is outside the review goal."
const rhyme = "catalog:wordsmith:skills/rhyme"
const exclusions = { "shapes/square": squareReason, "words/voice": voiceReason }

// The driver maps these fixture names to its IDs and keeps the original revision, proposal,
// focus token and plan ID where the script refers back to them. These are assertions over
// observations, with the driver free to use the terminal or the local view.
const draftSteps = [
  { action: { op: "open", actor: "agent", intent: "copy", collection: collectionId, base: "design", target: "review", goal },
    expect: { selected: all, whole: ["words", "shapes"] } },
  { action: { op: "point", actor: "human", skill: "shapes/square", remember: "old focus" },
    expect: { focus: "shapes/square", canUndo: false } },
  { action: { op: "remove", actor: "human", skill: "shapes/square", reason: squareReason },
    expect: { selected: withVoice, protectedExclusions: { "shapes/square": squareReason } } },
  { action: { op: "point", actor: "human", skill: "shapes/circle" },
    expect: { focus: "shapes/circle" } },
  { action: { op: "propose", actor: "agent", remove: "words/voice", reason: voiceReason, revision: "open" },
    expect: { error: "stale", changed: ["shapes/square"], written: false } },
  { action: { op: "remove", actor: "agent", focus: "old focus", revision: "current" },
    expect: { error: "stale-focus", written: false, selected: withVoice, focus: "shapes/circle" } },
  { action: { op: "resume-and-propose", actor: "agent", remove: "words/voice", reason: voiceReason },
    expect: { selected: withVoice, proposed: { remove: "words/voice", reason: voiceReason } } },
  { action: { op: "accept", actor: "human", proposal: "remove voice" },
    expect: { selected, exclusions } },
  { action: { op: "compare", actor: "agent", query: "rhyme" },
    expect: { selected, candidate: { id: rhyme, summary: "Rhymes.", review: "pending" }, effects: [] } },
  { action: { op: "dismiss", actor: "human", candidate: rhyme, reason: rhymeReason },
    expect: { selected, dismissed: { [rhyme]: rhymeReason } } },
  { action: { op: "close-clients" }, expect: {} },
  { action: { op: "resume", actor: "another agent" },
    expect: { goal, base: "design", target: "review", collection: collectionId, selected, exclusions,
      protectedExclusions: { "shapes/square": squareReason }, dismissed: { [rhyme]: rhymeReason },
      focus: "shapes/circle", proposals: [], questions: [] } },
  { action: { op: "undo", actor: "human", subject: "accept remove voice" },
    expect: { selected: withVoice, exclusions: { "shapes/square": squareReason }, focus: "shapes/circle", dismissed: { [rhyme]: rhymeReason } } },
  { action: { op: "redo", actor: "human", subject: "accept remove voice" },
    expect: { selected, exclusions, focus: "shapes/circle", dismissed: { [rhyme]: rhymeReason } } }
] as const

const preview = { op: "preview", actor: "agent" } as const
const apply = { op: "confirm-and-apply", actor: "human", plan: "preview" } as const
type Action = (typeof draftSteps)[number]["action"] | typeof preview | typeof apply

// Normalize only the fields at each checkpoint. For comparison, observe external effects
// (source fetch, review and approval) in the driver as well as checking the on-disk state.
type Drive = (action: Action) => Promise<unknown>

function outsideCollection(f: CurationFixture) {
  const state = snapshotTree(path.join(f.env.XDG_STATE_HOME, "toolbox"))
  return {
    project: snapshotTree(f.project), home: snapshotTree(f.env.HOME), cache: snapshotTree(f.env.XDG_CACHE_HOME),
    approvals: state["approvals.json"], serverApprovals: state["servers.json"]
  }
}

/** Steps 1–4, using scripted human and agent actions against a real draft adapter. */
export async function runDraftJourney(f: CurationFixture, drive: Drive) {
  const collection = snapshotTree(f.collection)
  const outside = outsideCollection(f)
  for (const { action, expect } of draftSteps) {
    assert.deepEqual(await drive(action), expect, action.op)
    assert.deepEqual(snapshotTree(f.collection), collection, `${action.op}: collection`)
    assert.deepEqual(outsideCollection(f), outside, `${action.op}: project, cache and approvals`)
  }
}

/** Step 5, starting from the draft left by runDraftJourney. */
export async function runSaveJourney(f: CurationFixture, drive: Drive) {
  const collection = snapshotTree(f.collection)
  const outside = outsideCollection(f)
  assert.deepEqual(await drive(preview), {
    collection: collectionId, intent: "create", target: "review", selected,
    servers: [], writes: [reviewPath], blockers: []
  })
  assert.deepEqual(snapshotTree(f.collection), collection)
  assert.deepEqual(outsideCollection(f), outside)

  assert.deepEqual(await drive(apply), { written: [reviewPath] })
  const after = snapshotTree(f.collection)
  assert.ok(after[reviewPath], "the new toolbox exists")
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.collection, reviewPath), "utf8")), reviewDefinition)
  delete after[reviewPath]
  assert.deepEqual(after, collection)
  assert.deepEqual(outsideCollection(f), outside)

  for (const [toolboxes, words] of [
    [["review"], ["edit"]],
    [["review", "writing"], ["edit", "voice"]],
    [["review"], ["edit"]]
  ] as const) {
    succeeded(f.install(["use", ...toolboxes, "--complete"]), `use ${toolboxes.join(" + ")}`)
    const result = installed(f.project)
    assert.deepEqual(result.toolboxes, toolboxes)
    assert.deepEqual(result.plugins, [
      { name: "words", skills: words, servers: [] },
      { name: "shapes", skills: ["circle"], servers: [] }
    ])
    assert.deepEqual(Object.values(result.servers).flatMap((owner) => Object.values(owner).flat()), [])
    assert.deepEqual(result.leftOut, [])
  }
}
