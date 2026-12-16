import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, Option } from "effect"
import { Git } from "../../../src/acquisition/git.ts"
import { Secrets } from "../../../src/acquisition/secrets.ts"
import { DraftCatalog, readLibrary } from "../../../src/draft/catalog.ts"
import { runDiscovery } from "../../../src/draft/discovery.ts"
import { executeDraft } from "../../../src/draft/operations.ts"
import { executeSave, saveFailure } from "../../../src/draft/save.ts"
import { DraftFault } from "../../../src/draft/schema.ts"
import type { Actor } from "../../../src/draft/schema.ts"
import { DraftStorage } from "../../../src/draft/storage.ts"
import { Store } from "../../../src/store/store.ts"
import type { CurationFixture } from "../../support/curation-journey.ts"

export type Fixture = Partial<Pick<CurationFixture, "collection" | "env">>
const assets = new Map<string, readonly [string, string]>([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]]
] as const)
const operations = new Set(["open", "list", "resume", "find", "inspect", "point", "propose", "edit", "accept", "dismiss", "release", "undo", "redo", "discard", "compare", "impact",
  "preview", "apply", "recover", "candidate", "request-review"])
export const markers = new Set([
  "baseline-start", "baseline-finish", "assisted-start", "handoff", "resumed", "assisted-finish",
  "keyboard-blocked", "reference-unclear", "needed-hint", "repeated-explanation", "prediction-match", "prediction-mismatch",
  "effort-less", "effort-same", "effort-more"
])
const failure = (error: string) => ({ v: 1, error, written: false })
const token = () => randomBytes(32).toString("hex")

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > 16_384) return undefined
    chunks.push(chunk)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* malformed input */ }
  return undefined
}

export async function interactionServer(fixture: Fixture, root: string) {
  const human = token(), agent = token(), confirm = token()
  const previews = new Map<string, string>()
  const previewKey = (draft: unknown, revision: unknown, direction: unknown) => JSON.stringify([draft, revision, direction ?? "save"])
  function remember(draft: unknown, revision: unknown, direction: unknown, id: string) {
    if (previews.size >= 100) previews.delete(previews.keys().next().value!)
    previews.set(previewKey(draft, revision, direction), id)
  }
  const comparisons = new Map<string, ReadonlyArray<string>>()
  const metrics = path.join(root, "friction.ndjson")
  let metricsFailed = false
  function record(event: Record<string, string | number>) {
    try {
      appendFileSync(metrics, JSON.stringify({ at: Date.now(), ...event }) + "\n", { mode: 0o600 })
      return true
    } catch {
      if (!metricsFailed) console.error("Trial metrics could not be written.")
      metricsFailed = true
      return false
    }
  }
  const config = ConfigProvider.layer(ConfigProvider.fromEnv({ env: fixture.env }))
  const collection = Store.layer(Option.fromNullishOr(fixture.collection))
  const read = readLibrary.pipe(Effect.provide(collection), Effect.provide(config), Effect.provide(NodeServices.layer),
    Effect.mapError((error) => error instanceof DraftFault ? error : new DraftFault({ error: "catalog" })))
  const run = (input: unknown, actor: Actor) => Effect.runPromise(executeDraft(input, actor).pipe(
    Effect.provide(DraftStorage.layer),
    Effect.provideService(DraftCatalog, { read }),
    Effect.provide(config),
    Effect.provide(NodeServices.layer),
    Effect.catch((error) => Effect.succeed(error instanceof DraftFault ? error.reply() : failure("storage")))
  ))
  const save = (input: unknown, capability: "preview" | "human-preview" | "confirm") => Effect.runPromise(executeSave(input, capability).pipe(
    Effect.provide(DraftStorage.layer), Effect.provide(collection), Effect.provide(Git.layer), Effect.provide(Secrets.layer),
    Effect.provide(config), Effect.provide(NodeServices.layer), Effect.catch((error) => Effect.succeed(saveFailure(error)))
  ))
  const discovery = (input: unknown) => Effect.runPromise(runDiscovery(input).pipe(
    Effect.provide(DraftStorage.layer), Effect.provide(collection), Effect.provide(Git.layer), Effect.provide(Secrets.layer),
    Effect.provide(config), Effect.provide(NodeServices.layer), Effect.catch((error) => Effect.succeed(saveFailure(error)))
  ))

  // Read only a coherent revision. Draft impact is a selection summary, before the save-time checks.
  const impact = (draft: unknown, expected: unknown) => Effect.runPromise(Effect.gen(function*() {
    if (!Number.isSafeInteger(expected) || typeof draft !== "string") return failure("invalid")
    const state = yield* (yield* DraftStorage).read(draft)
    if (!state || "discarded" in state) return failure("not-found")
    if (expected !== state.revision) return failure("stale")
    const lib = yield* readLibrary
    if (!lib.collections.some(({ instance }) => instance === state.instance)) return failure("wrong-collection")
    const { baseline, content } = state
    const name = (id: string) => lib.skills.get(id)?.name ?? "Missing skill"
    const groupIds = [...new Set([...content.whole, ...content.selected.flatMap((id) => content.owners[id] ?? [])])]
    const store = yield* Store
    const packages = yield* Effect.forEach(groupIds, (id) => Effect.gen(function*() {
      const group = lib.groups.get(id)
      const whole = content.whole.includes(id)
      const root = lib.collections.find(({ instance }) => instance === group?.instance)?.root
      const member = store.members.find((member) => member.root === root)
      const resolved = whole && group && member ? yield* member.plugin(group.name).pipe(Effect.option, Effect.map(Option.flatten)) : Option.none()
      return { name: group?.name ?? "Missing plugin", mode: whole ? "whole" : "fixed",
        servers: whole && Option.isSome(resolved) ? resolved.value.servers : undefined }
    }))
    return { v: 1, draft, revision: state.revision, intent: state.intent, base: state.base, target: content.target,
      collection: state.collection, selected: content.selected.map(name),
      added: content.selected.filter((id) => !baseline.selected.includes(id)).map(name),
      removed: baseline.selected.filter((id) => !content.selected.includes(id)).map(name), packages }
  }).pipe(
    Effect.provide(DraftStorage.layer), Effect.provide(collection), Effect.provide(config), Effect.provide(NodeServices.layer),
    Effect.catch((error) => Effect.succeed(error instanceof DraftFault ? error.reply() : failure("catalog")))
  ))

  let origin = ""
  const server = createServer({ requestTimeout: 10_000 }, async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    res.setHeader("X-Content-Type-Options", "nosniff")
    const json = (status: number, reply: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(reply))
    if ("http://" + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin)) return json(403, failure("forbidden"))
    const asset = assets.get(req.url ?? "")
    if (req.method === "GET" && asset) return res.writeHead(200, { "Content-Type": asset[1] }).end(readFileSync(path.join(import.meta.dirname, asset[0])))
    const confirming = req.url === "/confirm"
    const actor = confirming || req.url === "/human" ? "human" : req.url === "/agent" ? "agent" : undefined
    if (req.method !== "POST" || !actor) return json(404, failure("not-found"))
    if (req.headers.authorization !== "Bearer " + (confirming ? confirm : actor === "human" ? human : agent) ||
      (actor === "human" && req.headers.origin !== origin)) return json(403, failure("forbidden"))
    if (req.headers["content-type"] !== "application/json") return json(400, failure("invalid"))
    try {
      const input = await readJson(req)
      if (!input) return json(400, failure("invalid"))
      const at = performance.now()
      const { op, draft } = input
      const keys = (...allowed: string[]) => Object.keys(input).every((key) => allowed.includes(key))
      if (op === "mark" && actor === "agent" && keys("v", "op", "marker") && input.v === 1 && typeof input.marker === "string" && markers.has(input.marker)) {
        return record({ marker: input.marker }) ? json(200, { v: 1, recorded: true }) : json(500, failure("metrics"))
      }
      let reply: object
      if (confirming) {
        if (op !== "apply" && op !== "recover") return json(403, failure("forbidden"))
        const key = previewKey(draft, input.expected, input.direction)
        if (op === "apply" && (typeof input.plan !== "string" || previews.get(key) !== input.plan)) return json(403, failure("confirmation-required"))
        if (op === "apply") previews.delete(key)
        const result = await save(input, "confirm")
        if ("preview" in result) remember(draft, result.preview.revision, result.preview.direction, result.preview.plan)
        reply = result
      } else if (op === "preview") {
        const result = await save(input, actor === "human" ? "human-preview" : "preview")
        if (actor === "human" && "writes" in result) remember(draft, result.revision, result.direction, result.plan)
        reply = result
      } else if (op === "apply" || op === "recover") {
        return json(403, failure("forbidden"))
      } else if (op === "candidate" || op === "request-review") {
        reply = await discovery(input)
      } else if (op === "compare" && keys("v", "op", "draft", "ids")) {
        const inspected = await run({ v: input.v, op: "inspect", draft, ids: input.ids }, actor)
        if (typeof draft === "string" && "items" in inspected && "view" in inspected && inspected.items.every((item) => typeof item === "object" && "kind" in item)) {
          comparisons.set(draft, inspected.items.map((item) => (item as { id: string }).id))
          reply = inspected
        } else reply = "error" in inspected ? inspected : failure("invalid")
      } else if (op === "watch" && actor === "human" && keys("v", "op", "draft")) {
        const state = await run({ v: input.v, op: "resume", draft }, actor)
        const ids = typeof draft === "string" ? comparisons.get(draft) : undefined
        const inspected = ids ? await run({ v: 1, op: "inspect", draft, ids }, actor) : undefined
        const compared = "goal" in state && inspected && "items" in inspected && "view" in inspected && inspected.revision === state.revision
          ? inspected.items.filter((item) => typeof item === "object" && !Object.hasOwn(item, "dismissed")) : []
        reply = "goal" in state ? { ...state, compared } : state
      } else if (op === "impact" && input.v === 1 && keys("v", "op", "draft", "expected")) {
        reply = await impact(draft, input.expected)
      } else {
        reply = await run(input, actor)
        if (op === "discard" && typeof draft === "string" && "discarded" in reply) comparisons.delete(draft)
      }
      if (op !== "watch") record({ actor, op: typeof op === "string" && operations.has(op) ? op : "invalid",
        result: "error" in reply ? String(reply.error) : "ok", bytes: Buffer.byteLength(JSON.stringify(reply)), ms: Math.round(performance.now() - at) })
      return json("error" in reply ? 409 : 200, reply)
    } catch {
      return json(500, failure("storage"))
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a loopback address")
  origin = `http://127.0.0.1:${address.port}`
  writeFileSync(path.join(root, "agent.json"), JSON.stringify({ origin, agent }), { mode: 0o600 })
  return { origin, humanURL: `${origin}/#${human}.${confirm}`, metrics, close: () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  }) }
}
