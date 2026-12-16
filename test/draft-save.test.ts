import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, Option } from "effect"
import { Git } from "../src/acquisition/git.ts"
import { Secrets } from "../src/acquisition/secrets.ts"
import { executeSave, saveFailure } from "../src/draft/save.ts"
import { DraftStorage } from "../src/draft/storage.ts"
import { pluginServerDigest } from "../src/installation/server-review.ts"
import { Store } from "../src/store/store.ts"
import { collectionId, curationFixture, reviewPath, snapshotTree, succeeded } from "./support/curation-journey.ts"
import type { CurationFixture } from "./support/curation-journey.ts"
import { trustedClient } from "./support/draft-client.ts"
import { write } from "./support/fixtures.ts"
import { tmpDir } from "./support/helpers.ts"
import { interactionServer } from "./workspace/interaction/server.ts"
import { runSaveJourney } from "./workspace/journeys/collaborative-curation.ts"

function fixture(t: { after(f: () => void): void }) {
  const root = tmpDir("tbx-draft-save-")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { ...curationFixture(root), root }
}

async function open(f: CurationFixture, options: { target?: string; base?: string; intent?: "copy" | "edit"; remove?: number[] } = {}) {
  const human = trustedClient(f, "human")
  const target = options.target ?? "review"
  const result = await human({ op: "open", request: `open-${target}`, collection: collectionId, intent: options.intent ?? "copy",
    base: options.base ?? "design", target, goal: "Keep only the review skills." })
  assert.ok("draft" in result && "selected" in result && result.selected)
  let expected = result.revision
  for (const index of options.remove ?? [1, 3]) {
    const updated = await human({ op: "edit", draft: result.draft, expected, request: `edit-${index}`, reason: "Outside the review goal.",
      changes: [{ op: "remove", id: result.selected[index] }] })
    assert.ok("revision" in updated && !("error" in updated), JSON.stringify(updated))
    expected = updated.revision
  }
  return { v: 1, draft: result.draft, expected }
}

type Body = Record<string, unknown>
type FaultHook = NonNullable<Parameters<typeof executeSave>[2]>
const client = (f: CurationFixture, collection = f.collection) => (input: Body, capability: "preview" | "confirm" = "preview", hook?: FaultHook) =>
  Effect.runPromise(executeSave(input, capability, hook).pipe(
    Effect.provide(DraftStorage.layer), Effect.provide(Store.layer(collection ? Option.some(collection) : Option.none())),
    Effect.provide(Git.layer), Effect.provide(Secrets.layer), Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: f.env }))),
    Effect.provide(NodeServices.layer), Effect.catch((error) => Effect.succeed(saveFailure(error)))
  ))

type Client = ReturnType<typeof client>
async function preview(call: Client, head: Body, direction: "save" | "inverse" = "save") {
  const plan = await call({ ...head, op: "preview", direction }, direction === "inverse" ? "confirm" : "preview")
  assert.ok("writes" in plan, JSON.stringify(plan))
  return plan
}

const apply = (head: Body, plan: { plan: string }, direction: "save" | "inverse" = "save") =>
  ({ ...head, op: "apply", plan: plan.plan, direction })
const errorIs = (reply: object, error: string) => {
  assert.ok("error" in reply, JSON.stringify(reply))
  assert.equal(reply.error, error, JSON.stringify(reply))
  assert.ok("written" in reply && reply.written === false)
}

test("step 5 previews offline, confirms through the browser surface, and installs the saved selection", async (t) => {
  const f = fixture(t), head = await open(f)
  const session = await interactionServer(f, f.root)
  t.after(() => session.close())
  const { agent } = JSON.parse(fs.readFileSync(path.join(f.root, "agent.json"), "utf8")) as { agent: string }
  const [human, confirmation] = new URL(session.humanURL).hash.slice(1).split(".")
  const post = async (route: string, token: string, body: Body, origin = session.origin) => {
    const response = await fetch(session.origin + route, {
      method: "POST", headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body)
    })
    return { status: response.status, reply: await response.json() as Body }
  }
  let proposal: Body
  await runSaveJourney(f, async (action) => {
    if (action.op === "preview") {
      const request = { ...head, op: "preview" }
      const fromCLI = JSON.parse(succeeded(f.run(["draft", JSON.stringify(request), "--json"]), "preview from tbx")) as Body
      const fromAgent = await post("/agent", agent, request)
      assert.equal(fromAgent.status, 200)
      assert.deepEqual(fromAgent.reply, fromCLI)
      proposal = fromAgent.reply
      assert.equal(proposal.intent, "copy")
      const { collection, target, selected, servers, writes, blockers } = proposal
      return { collection, intent: "create", target, selected, servers, writes, blockers }
    }
    const request = { ...head, op: "apply", plan: proposal.plan }
    assert.equal((await post("/confirm", confirmation!, request)).status, 403, "agent preview does not authorize save")
    assert.equal((await post("/confirm", agent, request)).status, 403)
    assert.equal((await post("/confirm", human!, request)).status, 403)
    assert.equal((await post("/human", human!, request)).status, 403)
    assert.equal((await post("/confirm", confirmation!, request, "https://foreign.example")).status, 403)
    assert.equal(fs.existsSync(path.join(f.collection, reviewPath)), false)
    const seen = await post("/human", human!, { ...head, op: "preview" })
    assert.equal(seen.reply.plan, proposal.plan)
    const saved = await post("/confirm", confirmation!, request)
    assert.equal(saved.status, 200, JSON.stringify(saved.reply))
    assert.equal((await post("/confirm", confirmation!, request)).status, 403, "confirmation is single-use")
    return { written: saved.reply.written }
  })
})

test("input and approval drift require a fresh exact preview", async (t) => {
  const f = fixture(t), head = await open(f), call = client(f)
  const first = await preview(call, head)
  const file = path.join(f.collection, "plugins/shapes/plugin.json")
  const old = JSON.parse(fs.readFileSync(file, "utf8")) as Body
  write(f.collection, { "plugins/shapes/plugin.json": { ...old, version: "0.2.0" } })
  let before = snapshotTree(f.collection)
  const drift = await call(apply(head, first), "confirm")
  errorIs(drift, "stale-plan")
  assert.ok("preview" in drift && drift.preview.plan !== first.plan && drift.preview.blockers.length === 0)
  assert.deepEqual(snapshotTree(f.collection), before)
  const entry = JSON.parse(fs.readFileSync(path.join(f.collection, "catalog/geometry/entry.json"), "utf8"))
  delete entry.parts["skills/circle"].decision
  write(f.collection, { "catalog/geometry/entry.json": entry })
  before = snapshotTree(f.collection)
  const refused = await call(apply(head, drift.preview), "confirm")
  errorIs(refused, "stale-plan")
  assert.ok("preview" in refused && refused.preview.blockers.some((line) => /approv/.test(line)), JSON.stringify(refused))
  assert.deepEqual(snapshotTree(f.collection), before)
})

test("revoked server approval changes the preview without granting permission or enabling a server", async (t) => {
  const f = fixture(t), url = "https://example.test/kit.git"
  write(f.collection, {
    "toolbox-collection.json": { format: 1, id: collectionId, name: "Imported kit", from: { url, commit: "a" } },
    "toolboxes/measure.json": { name: "measure", plugins: ["geometry-server"] }
  })
  const server = { type: "stdio", command: "node", args: [] }
  const approvals = "toolbox/servers.json"
  write(f.env.XDG_STATE_HOME, { [approvals]: { approvals: { [url + " geometry-server/geometry"]: pluginServerDigest(server, "") } } })
  const head = await open(f, { base: "measure", remove: [] }), call = client(f)
  const first = await preview(call, head)
  assert.deepEqual(first.servers, ["geometry-server/geometry"])
  write(f.env.XDG_STATE_HOME, { [approvals]: { approvals: {} } })
  const approvalBytes = fs.readFileSync(path.join(f.env.XDG_STATE_HOME, approvals))
  const project = snapshotTree(f.project)
  const stale = await call(apply(head, first), "confirm")
  errorIs(stale, "stale-plan")
  assert.ok("preview" in stale)
  assert.deepEqual(stale.preview.servers, [])
  assert.deepEqual(stale.preview.packages[0]?.servers, [{ name: "geometry", state: "needs-approval" }])
  const saved = await call(apply(head, stale.preview), "confirm")
  assert.ok("written" in saved && Array.isArray(saved.written))
  assert.deepEqual(snapshotTree(f.project), project)
  assert.deepEqual(fs.readFileSync(path.join(f.env.XDG_STATE_HOME, approvals)), approvalBytes)
})

test("changing a draft revision invalidates its outstanding confirmation", async (t) => {
  const f = fixture(t), head = await open(f), call = client(f), plan = await preview(call, head)
  const before = snapshotTree(f.collection)
  const edited = await trustedClient(f, "human")({ ...head, op: "edit", request: "change-goal",
    details: { goal: "Keep it small." }, reason: "Refined goal." })
  assert.ok("revision" in edited && edited.revision === head.expected + 1)
  errorIs(await call(apply(head, plan), "confirm"), "stale")
  assert.deepEqual(snapshotTree(f.collection), before)
})

test("save and inverse are guarded against competing editors and replay", async (t) => {
  const f = fixture(t), head = await open(f), call = client(f), plan = await preview(call, head)
  const before = snapshotTree(f.collection)
  errorIs(await call(apply(head, plan)), "forbidden")
  const parallel = await Promise.all([call(apply(head, plan), "confirm"), call(apply(head, plan), "confirm")])
  assert.equal(parallel.filter((result) => "written" in result && Array.isArray(result.written)).length, 1)
  errorIs(await call(apply(head, plan), "confirm"), "replayed-plan")
  const back = await preview(call, head, "inverse")
  const saved = fs.readFileSync(path.join(f.collection, reviewPath))
  write(f.collection, { [reviewPath]: { name: "review", plugins: ["words"] } })
  const external = snapshotTree(f.collection)
  errorIs(await call(apply(head, back, "inverse"), "confirm"), "inverse-unavailable")
  assert.deepEqual(snapshotTree(f.collection), external)
  fs.writeFileSync(path.join(f.collection, reviewPath), saved)
  const undone = await call(apply(head, back, "inverse"), "confirm")
  assert.ok("written" in undone)
  assert.deepEqual(undone.written, [reviewPath])
  assert.deepEqual(snapshotTree(f.collection), before)
  errorIs(await call(apply(head, plan), "confirm"), "stale-plan")
})

test("targets are bound to an editable collection, including when a followed cache is named directly", async (t) => {
  const f = fixture(t), head = await open(f)
  const other = path.join(f.root, "copy")
  fs.cpSync(f.collection, other, { recursive: true })
  const before = snapshotTree(other)
  errorIs(await client(f, other)({ ...head, op: "preview" }), "wrong-collection")
  assert.deepEqual(snapshotTree(other), before)
  const url = "https://example.test/collection.git"
  const name = createHash("sha256").update(url).digest("hex").slice(0, 16)
  const followed = path.join(f.env.XDG_CACHE_HOME, "toolbox", "collections", name)
  fs.mkdirSync(path.dirname(followed), { recursive: true })
  fs.cpSync(f.collection, followed, { recursive: true })
  const remoteDraft = await open({ ...f, collection: followed }, { target: "remote-review" })
  write(f.env.XDG_CONFIG_HOME, { "toolbox/config.json": { collections: [url] } })
  for (const source of ["", followed]) errorIs(await client(f, source)({ ...remoteDraft, op: "preview" }), "read-only-target")
  assert.deepEqual(snapshotTree(followed), before)
})

test("an external editor winning the publish race is preserved by recovery", async (t) => {
  const f = fixture(t), head = await open(f), call = client(f), plan = await preview(call, head)
  const other = { name: "review", plugins: ["words"] }
  const refusal = await call(apply(head, plan), "confirm", (step) => {
    if (step === "staged") write(f.collection, { [reviewPath]: other })
  })
  errorIs(refusal, "external-change")
  errorIs(await call({ ...head, op: "preview" }), "recovery-needed")
  const recovered = await call({ ...head, op: "recover" }, "confirm")
  assert.ok("recovered" in recovered && recovered.recovered === "external-edit")
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.collection, reviewPath), "utf8")), other)
  assert.ok(!fs.readdirSync(path.join(f.collection, "toolboxes")).some((name) => name.startsWith(".tbx-save-")))
})

test("private parts require an explicitly private target, and access gaps stay visible", async (t) => {
  const f = fixture(t), head = await open(f, { base: "supplement", remove: [] }), call = client(f)
  const meta = JSON.parse(fs.readFileSync(path.join(f.collection, "toolbox-collection.json"), "utf8")) as Body
  for (const visibility of [undefined, "public", "private"] as const) {
    write(f.collection, { "toolbox-collection.json": { ...meta, visibility } })
    const before = snapshotTree(f.collection)
    const plan = await preview(call, head)
    assert.ok(plan.accessGaps.some((gap) => gap.source === "private-notes" && gap.access === "private"))
    assert.deepEqual(plan.servers, ["geometry-server/geometry"])
    if (visibility !== "private") {
      assert.ok(plan.blockers.some((blocker) => blocker.includes("private references")))
      errorIs(await call(apply(head, plan), "confirm"), "blocked")
    } else assert.deepEqual(plan.blockers, [])
    assert.deepEqual(snapshotTree(f.collection), before)
  }
})

test("the first save can create the toolbox directory but refuses symlink escapes", async (t) => {
  const f = fixture(t), head = await open(f), call = client(f)
  const directory = path.join(f.collection, "toolboxes")
  const outside = path.join(f.root, "outside")
  fs.renameSync(directory, outside)
  const external = snapshotTree(outside)
  fs.symlinkSync(outside, directory)
  errorIs(await call({ ...head, op: "preview" }), "unsafe-target")
  fs.unlinkSync(directory)
  fs.mkdirSync(directory)
  fs.symlinkSync(path.join(outside, "design.json"), path.join(f.collection, reviewPath))
  errorIs(await call({ ...head, op: "preview" }), "unsafe-target")
  fs.unlinkSync(path.join(f.collection, reviewPath))
  fs.rmdirSync(directory)
  const before = snapshotTree(f.collection)
  const plan = await preview(call, head)
  assert.deepEqual(snapshotTree(f.collection), before)
  const saved = await call(apply(head, plan), "confirm")
  assert.ok("written" in saved && Array.isArray(saved.written))
  assert.deepEqual(fs.readdirSync(directory), ["review.json"])
  assert.deepEqual(snapshotTree(outside), external)
})

test("editing and undoing a save preserve original bytes and mode", async (t) => {
  const f = fixture(t)
  const target = "design"
  const file = path.join(f.collection, "toolboxes/design.json")
  fs.writeFileSync(file, '{ "name": "design", "description": "Review and design", "plugins": ["words", "shapes"] }\n')
  fs.chmodSync(file, 0o640)
  const before = snapshotTree(f.collection)
  const head = await open(f, { target, base: target, intent: "edit" }), call = client(f)
  const plan = await preview(call, head)
  assert.deepEqual(plan.added, [])
  assert.deepEqual(plan.removed, ["words/voice", "shapes/square"])
  const saved = await call(apply(head, plan), "confirm")
  assert.ok("written" in saved && Array.isArray(saved.written))
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).description, "Review and design")
  assert.equal(fs.statSync(file).mode & 0o777, 0o640)
  const inverse = await preview(call, head, "inverse")
  const restored = await call(apply(head, inverse, "inverse"), "confirm")
  assert.ok("written" in restored && Array.isArray(restored.written))
  assert.deepEqual(snapshotTree(f.collection), before)
})

for (const stage of ["staged", "linked", "published"] as const) {
  test(`recovery after a writer dies at ${stage}`, async (t) => {
    const f = fixture(t), head = await open(f), call = client(f), plan = await preview(call, head)
    const program = `
      import * as NodeServices from "@effect/platform-node/NodeServices"
      import { Effect, Option } from "effect"
      import { Git } from "./src/acquisition/git.ts"
      import { Secrets } from "./src/acquisition/secrets.ts"
      import { executeSave } from "./src/draft/save.ts"
      import { DraftStorage } from "./src/draft/storage.ts"
      import { Store } from "./src/store/store.ts"
      await Effect.runPromise(executeSave(JSON.parse(process.argv[2]), "confirm", (step) => {
        if (step === process.argv[3]) process.kill(process.pid, "SIGKILL")
      }).pipe(Effect.provide(DraftStorage.layer), Effect.provide(Store.layer(Option.some(process.argv[1]))),
        Effect.provide(Git.layer), Effect.provide(Secrets.layer), Effect.provide(NodeServices.layer)))
    `
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, f.collection, JSON.stringify(apply(head, plan)), stage], {
      cwd: path.join(import.meta.dirname, ".."), env: { ...process.env, ...f.env }, stdio: ["ignore", "ignore", "pipe"]
    })
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
    const [exit, signal] = await once(child, "close")
    assert.equal(signal, "SIGKILL", `exit ${exit}: ${stderr}`)
    const recovered = await call({ ...head, op: "recover" }, "confirm")
    assert.ok("recovered" in recovered)
    assert.equal(recovered.recovered, stage === "staged" ? "untouched" : "finished")
    assert.equal(fs.existsSync(path.join(f.collection, reviewPath)), stage !== "staged")
    assert.ok(!fs.readdirSync(path.join(f.collection, "toolboxes")).some((name) => name.startsWith(".tbx-save-")))
  })
}
