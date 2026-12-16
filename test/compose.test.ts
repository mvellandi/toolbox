import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"
import { Effect, Option, Schema } from "effect"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Store } from "../src/store/store.ts"
import { storeFiles, tree } from "./support/helpers.ts"
import { snapshot } from "./workspace/prototypes/compose/library.ts"
import { initial, openDraft, Saved } from "./workspace/prototypes/compose/draft.ts"

const load = () => {
  const root = tree(storeFiles("https://example.test/words", "test"))
  return Effect.runPromise(snapshot.pipe(Effect.provide(Store.layer(Option.some(root))), Effect.provide(NodeServices.layer)))
}

test("composer reads unbuilt recipe metadata, catalog candidates and authored skills without copying skill descriptions", async () => {
  const library = await load()
  assert.equal(library.skills.find(s => s.id === "words/edit")?.summary, "Edit prose, one line")
  assert.equal(library.skills.find(s => s.name === "rhyme")?.review, "Needs review")
  assert.ok(!JSON.stringify(library).includes("Draw circles"))
  assert.ok(library.skills.some(s => s.id === "shapes/circle"))
  assert.deepEqual(library.plugins.find(p => p.name === "shapes")?.servers, ["shapes-geometry"])
  const draft = await Effect.runPromise(openDraft(library, initial, () => Effect.void))
  const { revision } = await Effect.runPromise(draft.read)
  const copy = await Effect.runPromise(draft.edit({ revision, action: "start", base: "writing" }, false))
  assert.deepEqual(copy.preview.overlaps, ["Editing"])
  assert.deepEqual(copy.preview.added, [])
  const less = await Effect.runPromise(draft.edit({ revision: copy.revision, action: "remove", ids: ["words/voice"] }, false))
  assert.deepEqual(less.preview.removed, ["words/voice"])
  assert.deepEqual(less.preview.groups, [{ name: "words", servers: null, count: 1, total: 2, shared: ["design", "writing"] }])
})

test("one concurrent edit wins, retry respects human choices, undo survives a restart", async () => {
  const library = await load()
  let disk = initial
  const draft = await Effect.runPromise(openDraft(library, initial, s => Effect.sync(() => { disk = s })))
  const { revision } = await Effect.runPromise(draft.read)
  const add = { action: "add", ids: ["words/edit"], revision }
  const results = await Promise.allSettled([add, { ...add, ids: ["shapes/circle"] }].map(e => Effect.runPromise(draft.edit(e, false))))
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  const current = await Effect.runPromise(draft.read)
  assert.equal(current.selected.length, 1)
  const remove = { action: "remove", ids: current.selected, reason: "Too broad", revision: current.revision }
  await assert.rejects(Effect.runPromise(draft.edit(remove, true)), /already made a choice/)
  const less = await Effect.runPromise(draft.edit(remove, false))
  await assert.rejects(Effect.runPromise(draft.edit({ ...add, ids: ["words/voice", ...current.selected], reason: "Include both", revision: less.revision }, true)), /already made a choice/)
  assert.deepEqual((await Effect.runPromise(draft.read)).selected, [])
  const restored = await Effect.runPromise(openDraft(library, Schema.decodeUnknownSync(Saved)(JSON.parse(JSON.stringify(disk))), () => Effect.void))
  await assert.rejects(Effect.runPromise(restored.edit({ revision: less.revision, action: "undo" }, false)), /Draft changed/)
  const next = await Effect.runPromise(restored.read)
  const undone = await Effect.runPromise(restored.edit({ revision: next.revision, action: "undo" }, false))
  assert.deepEqual(undone.selected, current.selected)
  assert.deepEqual(undone.excluded, [])
})

test("invalid batches, unauthorized operations and a failed save leave the draft unchanged", async () => {
  const draft = await Effect.runPromise(openDraft(await load(), initial, () => Effect.fail(new Error("disk full"))))
  const before = await Effect.runPromise(draft.read)
  const add = { action: "add", ids: ["words/edit"], reason: "For prose", revision: before.revision }
  await assert.rejects(Effect.runPromise(draft.edit({ ...add, extra: true }, true)), /Invalid draft edit/)
  await assert.rejects(Effect.runPromise(draft.edit({ ...add, ids: ["words/edit", "bad"] }, true)), /Unknown skill/)
  await assert.rejects(Effect.runPromise(draft.edit({ revision: before.revision, action: "undo" }, true)), /Agents can/)
  await assert.rejects(Effect.runPromise(draft.edit(add, true)), /Could not save/)
  assert.deepEqual(await Effect.runPromise(draft.read), before)
})

test("pointing identifies one skill for the agent and invalidates a stale instruction without consuming undo", async () => {
  const draft = await Effect.runPromise(openDraft(await load(), initial, () => Effect.void))
  const { revision } = await Effect.runPromise(draft.read)
  const point = await Effect.runPromise(draft.edit({ revision, action: "focus", id: "words/edit" }, false))
  assert.equal(point.focus, "words/edit")
  assert.equal(point.canUndo, false)
  const add = { revision, action: "add", ids: [point.focus], reason: "Revise the copy" }
  await assert.rejects(Effect.runPromise(draft.edit(add, true)), /Draft changed/)
  const added = await Effect.runPromise(draft.edit({ ...add, revision: point.revision }, true))
  assert.equal(added.reasons["words/edit"], add.reason)
  assert.deepEqual(added.selected, ["words/edit"])
})

test("the disposable composer and agent client share focus, reasons and revision checks", { timeout: 10000 }, async t => {
  const dir = path.join(import.meta.dirname, "workspace/prototypes/compose")
  const env = { ...process.env, TBX_COMPOSE_DEMO_PORT: "0", TOOLBOX_COLLECTION: "/missing-collection" }
  const server = spawn(process.execPath, [path.join(dir, "serve.ts"), "--demo"], { env })
  t.after(() => { server.kill() })
  const output = await Promise.race([
    once(server.stdout, "data").then(([chunk]) => String(chunk)),
    once(server, "exit").then(() => { throw new Error("Demo failed to start: " + server.stderr.read()) })
  ])
  const port = output.match(/127\.0\.0\.1:(\d+)/)?.[1]
  assert.ok(port)
  env.TBX_COMPOSE_DEMO_PORT = port
  const client = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [path.join(dir, "agent.mjs"), "--demo", ...args],
    { env, encoding: "utf8", stdio: "pipe" }))
  const before = client("show")
  assert.deepEqual(before.selected, ["words/edit", "words/voice"])
  const id = client("find", "circle").matches[0][0]
  assert.equal(id, "shapes/circle")
  const response = await fetch("http://127.0.0.1:" + port + "/draft", {
    method: "POST", headers: { "X-Tbx-Draft": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ revision: before.revision, action: "focus", id })
  })
  assert.equal(response.status, 200)
  assert.throws(() => client("add", before.revision, "Draw", id), /Draft changed/)
  const context = client("context")
  assert.equal(context.pointedSkill.id, id)
  assert.equal(context.base, "writing")
  client("add", context.revision, "Draw", id)
  assert.equal(client("context").reasons[id], "Draw")
})
