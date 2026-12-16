import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { collectionId, curationFixture, snapshotTree } from "./support/curation-journey.ts"
import { agentProcess, command, draftDir, simulatedAgent, trustedClient } from "./support/draft-client.ts"
import { tbx, tmpDir } from "./support/helpers.ts"

interface Head {
  readonly draft: string
  readonly revision: number
  readonly baseline?: ReadonlyArray<string>
  readonly selected: ReadonlyArray<string>
  readonly whole: ReadonlyArray<string>
  readonly view: string
  readonly error?: string
  readonly proposal?: string
  readonly changed: ReadonlyArray<string>
  readonly focus?: { readonly ids: ReadonlyArray<string>; readonly token: string }
  readonly drift?: { readonly base: boolean; readonly total: number }
  readonly next?: { readonly choices?: string }
}

const open = { op: "open", request: "start", goal: "Review work", collection: collectionId,
  intent: "copy", base: "design", target: "review" } as const
const reason = "The review can omit this."

function setup(t: TestContext) {
  const root = tmpDir("tbx-draft-test-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const fixture = curationFixture(root)
  const agent = simulatedAgent(fixture)
  const human = trustedClient(fixture, "human")
  const opened = agent<Head>(open)
  assert.equal(opened.revision, 0)
  assert.equal(opened.selected.length, 4)
  const { draft, selected: [edit, voice, circle, square] } = opened
  const resume = () => agent<Head>({ op: "resume", draft })
  const file = path.join(draftDir(fixture), draft + ".json")
  const remove = (id: string, request: string, expected = 0) =>
    ({ op: "edit", draft, request, expected, changes: [{ op: "remove", id }], reason })
  return { root, fixture, agent, human, opened, draft, resume, file, edit: edit!, voice: voice!, circle: circle!, square: square!, remove }
}

test("actual concurrent CLI writers serialize, one becomes stale, and replay cannot duplicate a change", async (t) => {
  const { fixture, agent, opened, draft, resume, file, voice, square, remove } = setup(t)
  const before = snapshotTree(fixture.collection)
  const lock = new DatabaseSync(path.join(draftDir(fixture), draft + ".lock"))
  lock.exec("BEGIN EXCLUSIVE")
  t.after(() => lock.close())
  const requests = [remove(voice, "drop-voice"), remove(square, "drop-square")]
  const contenders = requests.map((request) => agentProcess<Head>(fixture, request))
  // While another process holds the lock, both writers must refuse rather than save.
  for (const result of await Promise.all(contenders)) {
    assert.equal(result.error, "busy")
  }
  assert.equal(resume().revision, 0)
  lock.exec("ROLLBACK")

  const replies = await Promise.all(requests.map((request) => agentProcess<Head>(fixture, request)))
  const winner = replies.findIndex((reply) => !reply.error)
  assert.ok(winner >= 0)
  const loser = 1 - winner
  assert.deepEqual(replies[loser], { v: 1, error: "stale", revision: 1, changed: replies[winner]!.changed,
    retry: "resume", written: false })
  assert.equal(resume().selected.length, 3)

  const retried = { ...requests[loser], expected: 1 }
  assert.equal(agent<Head>(retried).revision, 2)
  const bytes = fs.readFileSync(file)
  assert.deepEqual(agent(requests[winner]!), replies[winner])
  assert.deepEqual(agent(open), opened)
  assert.deepEqual(fs.readFileSync(file), bytes)
  assert.equal(agent<Head>({ ...requests[winner], reason: "Changed input." }).error, "request-reused")
  assert.equal(resume().revision, 2)
  assert.deepEqual(resume().selected, opened.selected.filter((id) => id !== square && id !== voice))
  assert.deepEqual(snapshotTree(fixture.collection), before)
})

test("invalid batches, spoofed human requests and a failed replacement preserve the prior file", async (t) => {
  const { fixture, agent, file, voice, square, draft, remove, resume } = setup(t)
  const request = remove(voice, "retry-me")
  const bytes = fs.readFileSync(file)
  assert.equal(agent<Head>({ ...request, changes: [...request.changes, { op: "remove", id: "s" + "0".repeat(24) }] }).error, "not-found")
  assert.equal(agent<Head>({ ...request, changes: [{ op: "remove", id: voice, tyop: 1 }] }).error, "invalid")
  assert.equal(agent<Head>({ ...request, actor: "human" }).error, "invalid")
  assert.equal(agent<Head>({ op: "undo", draft, request: "human-only", expected: 0 }).error, "forbidden")
  assert.equal(agent<Head>({ op: "edit", request: "no-implicit-draft", expected: 0, changes: [{ op: "remove", id: square }], reason }).error, "invalid")
  assert.equal(command(fixture, request, "--human").status, 1)
  const failed = trustedClient(fixture, "agent", () => { throw new Error("Injected rename-boundary error") })
  assert.deepEqual(await failed(request), { v: 1, error: "storage", written: false })
  assert.deepEqual(fs.readFileSync(file), bytes)
  assert.equal(fs.readdirSync(draftDir(fixture)).filter((name) => name.startsWith(".")).length, 0)
  assert.equal(agent<Head>(request).revision, 1)
  assert.deepEqual(resume().selected, resume().baseline?.filter((id) => id !== voice))
  assert.equal(fs.statSync(draftDir(fixture)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const data = JSON.parse(fs.readFileSync(file, "utf8"))
  fs.writeFileSync(file, JSON.stringify({ ...data, unknown: true }))
  assert.equal(resume().error, "storage")
})

test("killing a writer before rename releases the lock and leaves its request retryable", async (t) => {
  const { fixture, file, voice, remove, resume, agent } = setup(t)
  const request = remove(voice, "killed-writer")
  const before = fs.readFileSync(file)
  const module = new URL("./support/draft-client.ts", import.meta.url).href
  const script = `
    import { writeSync } from "node:fs"
    import { trustedClient } from ${JSON.stringify(module)}
    const run = trustedClient(JSON.parse(process.argv[1]), "agent", () => {
      writeSync(1, "locked")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    })
    await run(JSON.parse(process.argv[2]))
  `
  const writer = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(fixture), JSON.stringify(request)])
  t.after(() => writer.kill("SIGKILL"))
  const exited = once(writer, "exit")
  await Promise.race([
    once(writer.stdout, "data").then(([data]) => assert.equal(data.toString(), "locked")),
    exited.then(() => assert.fail("Writer exited before the replacement boundary"))
  ])
  assert.equal(resume().revision, 0)
  writer.kill("SIGKILL")
  assert.deepEqual(await exited, [null, "SIGKILL"])
  assert.deepEqual(fs.readFileSync(file), before)
  assert.equal(agent<Head>(request).revision, 1)
  assert.equal(fs.readdirSync(draftDir(fixture)).filter((name) => name.startsWith(".")).length, 0)
})

test("protected choices, proposal preconditions and candidate dismissal are checked independently", async (t) => {
  const { agent, human, draft, resume, voice, square, circle, remove } = setup(t)
  const propose = (id: string, request: string, expected: number) => agent<Head>({
    op: "propose", draft, request, expected, changes: [{ op: "remove", id }], reason
  })
  const first = propose(voice, "proposal-to-accept", 0)
  assert.ok(first.proposal)
  const pin = { ...remove(square, "human-square", 1), changes: [{ op: "add", id: square }] }
  assert.ok(!("error" in await human(pin)))
  assert.equal(agent<Head>(remove(square, "protected-square", 2)).error, "protected")
  assert.ok(!("error" in await human({ op: "accept", draft, expected: 2, request: "accept-voice", subject: first.proposal })))
  assert.equal(resume().revision, 3)
  assert.ok(!resume().selected.includes(voice))

  const second = propose(circle, "proposal-to-stale", 3)
  assert.ok(second.proposal)
  assert.ok(!("error" in await human({ ...remove(circle, "human-circle", 4), changes: [{ op: "add", id: circle }] })))
  assert.deepEqual(await human({ op: "accept", draft, expected: 5, request: "accept-circle", subject: second.proposal }),
    { v: 1, error: "stale-proposal", written: false })
  assert.ok(!("error" in await human({ op: "release", draft, expected: 5, request: "release-circle", subject: circle })))
  assert.equal(agent<Head>(remove(circle, "now-unprotected", 6)).revision, 7)

  const pending = propose(square, "blocked-suggestion", 7)
  assert.equal(pending.error, "protected")
  assert.ok(!("error" in await human({ op: "release", draft, expected: 7, request: "release-square", subject: square })))
  const third = propose(square, "proposal-to-dismiss", 8)
  assert.ok(third.proposal)
  assert.ok(!("error" in await human({ op: "dismiss", draft, expected: 9, request: "dismiss-square",
    subject: third.proposal, reason: "Keep it this time." })))
  assert.equal(propose(square, "repeated-suggestion", 10).error, "dismissed")
  assert.equal(resume().revision, 10)
})

test("focus tokens bind displayed order, survive unrelated edits, and clear after removal", async (t) => {
  const { agent, human, draft, resume, voice, circle, square, remove } = setup(t)
  const rows = [circle, square]
  const inspect = agent<Head>({ op: "inspect", draft, ids: rows })
  const point = { op: "point", draft, request: "point-to-second", ids: rows, view: inspect.view, at: 2 }
  assert.deepEqual(await human({ ...point, ids: [...rows].reverse() }), { v: 1, error: "stale-view", written: false })
  const pointed = await human(point)
  assert.ok("focus" in pointed && pointed.focus)
  assert.deepEqual(pointed.focus.ids, [square])
  const prior = pointed.focus.token
  assert.equal(resume().revision, 0)
  assert.equal(agent<Head>(remove(voice, "unrelated")).revision, 1)
  assert.equal(resume().focus?.token, prior)
  assert.equal(agent<Head>({ op: "edit", draft, request: "remove-this", expected: 1, focus: prior,
    changes: [{ op: "remove" }], reason }).revision, 2)
  assert.equal(resume().focus, undefined)
  assert.ok(!("error" in await human({ op: "undo", draft, request: "undo-removal", expected: 2 })))
  assert.ok(resume().selected.includes(square))
  assert.equal(resume().focus, undefined)
})

test("history is bounded, stale revisions require resume, and new edits clear redo", async (t) => {
  const { agent, human, draft, resume, square, remove } = setup(t)
  const first = remove(square, "history-0")
  const original = await human(first)
  for (let i = 1; i < 32; i++) {
    const reply = await human({ ...remove(square, "history-" + i, i),
      changes: [{ op: i % 2 === 0 ? "remove" : "add", id: square }] })
    assert.ok(!("error" in reply), JSON.stringify(reply))
  }
  assert.deepEqual(agent(remove(square, "stale-outside-history")), {
    v: 1, error: "stale", revision: 32, retry: "resume", written: false
  })
  assert.deepEqual(await human(first), original)
  for (let i = 0; i < 30; i++) {
    assert.ok(!("error" in await human({ op: "undo", draft, request: "undo-" + i, expected: 32 + i })))
  }
  assert.deepEqual(await human({ op: "undo", draft, request: "undo-expired", expected: 62 }),
    { v: 1, error: "no-change", written: false })
  assert.ok(!("error" in await human({ op: "redo", draft, request: "redo-one", expected: 62 })))
  assert.ok(!("error" in await human({ ...remove(square, "branch-after-redo", 63), changes: [{ op: "add", id: square }] })))
  assert.deepEqual(await human({ op: "redo", draft, request: "redo-cleared", expected: 64 }),
    { v: 1, error: "no-change", written: false })
  assert.equal(resume().revision, 64)
})

test("canonical collection bindings preserve the baseline and refuse a different clone", async (t) => {
  const { root, fixture, agent, opened, draft, resume, voice, remove } = setup(t)
  const alias = path.join(root, "alias")
  const clone = path.join(root, "clone")
  fs.symlinkSync(fixture.collection, alias, "dir")
  fs.cpSync(fixture.collection, clone, { recursive: true })
  assert.equal((await agentProcess<Head>({ ...fixture, collection: alias }, { op: "resume", draft })).revision, 0)
  assert.equal((await agentProcess<Head>({ ...fixture, collection: clone }, { op: "resume", draft })).error, "wrong-collection")

  const recipe = path.join(fixture.collection, "plugins", "words", "recipe.json")
  const updated = JSON.parse(fs.readFileSync(recipe, "utf8"))
  updated.parts = updated.parts.filter((part: { to: string }) => part.to !== "skills/voice")
  fs.writeFileSync(recipe, JSON.stringify(updated))
  assert.deepEqual(resume().baseline, opened.selected)
  assert.deepEqual(resume().selected, opened.selected)
  assert.equal(resume().drift?.base, true)
  assert.equal(resume().drift?.total, 1)
  assert.equal(agent<Head>(remove(voice, "drop-missing-voice")).revision, 1)
  assert.equal(resume().whole.length, 1)
})

test("paging binds results to the revision and discard removes the draft contents", async (t) => {
  const { fixture, agent, human, file, draft, voice, remove } = setup(t)
  const entryFile = path.join(fixture.collection, "catalog", "wordsmith", "entry.json")
  const entry = JSON.parse(fs.readFileSync(entryFile, "utf8"))
  for (let i = 0; i < 12; i++) entry.parts["skills/synthetic-" + i] = { summary: "A synthetic candidate." }
  fs.writeFileSync(entryFile, JSON.stringify(entry))
  const query = { op: "find", draft, scope: "candidate", query: "synthetic" }
  const first = agent<{ matches: ReadonlyArray<{ id: string }>; next: string }>(query)
  assert.equal(first.matches.length, 10)
  const second = agent<{ matches: ReadonlyArray<{ id: string }> }>({ ...query, cursor: first.next })
  assert.equal(second.matches.length, 2)
  assert.ok(!second.matches.some(({ id }) => first.matches.some((item) => item.id === id)))
  assert.equal(agent<Head>(remove(voice, "change-page")).revision, 1)
  assert.equal(agent<Head>({ ...query, cursor: first.next }).error, "stale-view")

  const discard = { op: "discard", draft, request: "discard-draft", expected: 1, confirm: true }
  assert.equal(agent<Head>(discard).error, "forbidden")
  assert.equal(agent<{ drafts: unknown[] }>({ op: "list" }).drafts.length, 1)
  const discarded = await human(discard)
  assert.ok("discarded" in discarded)
  assert.deepEqual(await human(discard), discarded)
  assert.equal(agent<Head>({ op: "resume", draft }).error, "not-found")
  assert.equal(agent<{ drafts: unknown[] }>({ op: "list" }).drafts.length, 0)
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(), ["discarded", "draft", "v"])
})

test("late target naming is reversible and duplicate owners are refused before selecting a base", async (t) => {
  const { fixture, human, agent } = setup(t)
  const opened = agent<Head>({ ...open, request: "untargeted", target: undefined })
  const { draft } = opened
  const resume = () => agent<{ goal: string; target?: string; blockers: string[] }>({ op: "resume", draft })
  assert.deepEqual(resume().blockers, ["missing-target"])
  assert.ok(!("error" in await human({ op: "edit", draft, expected: 0, request: "name-draft", reason,
    details: { goal: "Review geometry.", target: "geometry-review" } })))
  assert.equal(resume().target, "geometry-review")
  assert.equal(resume().goal, "Review geometry.")
  assert.deepEqual(resume().blockers, [])
  assert.ok(!("error" in await human({ op: "undo", draft, expected: 1, request: "undo-naming" })))
  assert.equal(resume().target, undefined)
  assert.equal(resume().goal, open.goal)

  fixture.enableDuplicate()
  const request = JSON.stringify({ ...open, v: 1, request: "duplicate-owner" })
  // An explicit Store would hide the second owner, so use the fixture's configured union.
  const union = tbx(["draft", request, "--json"], fixture.env)
  assert.equal(union.status, 1)
  assert.equal(JSON.parse(union.stdout).error, "ambiguous")
})
