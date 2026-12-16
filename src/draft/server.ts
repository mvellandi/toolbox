import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { appendFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { Store } from "../store/store.ts"
import { DraftCatalog, readLibrary } from "./catalog.ts"
import { runDiscovery } from "./discovery.ts"
import { executeDraft } from "./operations.ts"
import { executeSave, saveFailure } from "./save.ts"
import { DraftFault } from "./schema.ts"
import type { Actor } from "./schema.ts"
import { DraftStorage } from "./storage.ts"
import { clearComparison, compareItems, draftImpact, failure, readComparison } from "./view-state.ts"

/** The view's files by URL path: body and content type. */
export type ViewAssets = ReadonlyMap<string, readonly [string, string]>

export interface ServerOptions {
  /** A collection folder instead of the configured collections. */
  readonly collection?: string | undefined
  /** Environment for configuration (HOME, XDG folders); the process environment when absent. */
  readonly env?: Record<string, string> | undefined
  readonly assets: ViewAssets
  /** Trial harness: an agent endpoint whose credential is written to `<root>/agent.json`, and friction metrics. */
  readonly trial?: { readonly root: string } | undefined
}

const operations = new Set(["open", "list", "resume", "find", "inspect", "point", "propose", "edit", "accept", "dismiss", "release", "undo", "redo", "discard", "compare", "impact",
  "preview", "apply", "recover", "candidate", "request-review"])
export const markers = new Set([
  "baseline-start", "baseline-finish", "assisted-start", "handoff", "resumed", "assisted-finish",
  "keyboard-blocked", "reference-unclear", "needed-hint", "repeated-explanation", "prediction-match", "prediction-mismatch",
  "effort-less", "effort-same", "effort-more"
])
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

/**
 * The local draft view: loopback only, one credential for the human page and a separate one for
 * confirming saves. Agents use `tbx draft` (or, in trials, the agent endpoint); the page reads the same draft files.
 */
export async function draftServer(options: ServerOptions) {
  const human = token(), confirm = token()
  // A single-use link for whoever opens the page on the person's behalf: the first claim wins.
  let claim: string | undefined = token()
  const agent = options.trial ? token() : undefined
  const previews = new Map<string, string>()
  const previewKey = (draft: unknown, revision: unknown, direction: unknown) => JSON.stringify([draft, revision, direction ?? "save"])
  function remember(draft: unknown, revision: unknown, direction: unknown, id: string) {
    if (previews.size >= 100) previews.delete(previews.keys().next().value!)
    previews.set(previewKey(draft, revision, direction), id)
  }
  const metrics = options.trial ? path.join(options.trial.root, "friction.ndjson") : undefined
  let metricsFailed = false
  function record(event: Record<string, string | number>) {
    if (!metrics) return false
    try {
      appendFileSync(metrics, JSON.stringify({ at: Date.now(), ...event }) + "\n", { mode: 0o600 })
      return true
    } catch {
      if (!metricsFailed) console.error("Trial metrics could not be written.")
      metricsFailed = true
      return false
    }
  }
  const config = options.env ? ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env })) : Layer.empty
  const collection = Store.layer(Option.fromNullishOr(options.collection))
  const read = readLibrary.pipe(Effect.provide(collection), Effect.provide(config), Effect.provide(NodeServices.layer),
    Effect.mapError((error) => error instanceof DraftFault ? error : new DraftFault({ error: "catalog" })))
  const services = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.provide(DraftStorage.layer), Effect.provideService(DraftCatalog, { read }), Effect.provide(collection),
    Effect.provide(Git.layer), Effect.provide(Secrets.layer), Effect.provide(config), Effect.provide(NodeServices.layer)
  ) as Effect.Effect<A, E, never>
  const draftReply = (error: unknown) => Effect.succeed(error instanceof DraftFault ? error.reply() : failure("storage"))
  const run = (input: unknown, actor: Actor) => Effect.runPromise(services(executeDraft(input, actor).pipe(Effect.catch(draftReply))))
  const save = (input: unknown, capability: "preview" | "human-preview" | "confirm") => Effect.runPromise(services(executeSave(input, capability).pipe(
    Effect.catch((error) => Effect.succeed(saveFailure(error))))))
  const discovery = (input: unknown) => Effect.runPromise(services(runDiscovery(input).pipe(Effect.catch((error) => Effect.succeed(saveFailure(error))))))
  const compare = (input: Record<string, unknown>, actor: Actor) => Effect.runPromise(services(compareItems(input, actor).pipe(Effect.catch(draftReply))))
  const impact = (draft: unknown, expected: unknown) => Effect.runPromise(services(draftImpact(draft, expected).pipe(
    Effect.catch((error) => Effect.succeed(error instanceof DraftFault ? error.reply() : failure("catalog"))))))
  const watch = (draft: unknown, actor: Actor) => Effect.runPromise(services(Effect.gen(function*() {
    const state = yield* executeDraft({ v: 1, op: "resume", draft }, actor)
    if (!("goal" in state) || typeof draft !== "string") return state
    const ids = yield* readComparison(draft)
    const inspected = ids?.length ? yield* executeDraft({ v: 1, op: "inspect", draft, ids }, actor).pipe(Effect.option) : Option.none()
    const compared = Option.isSome(inspected) && "items" in inspected.value && "view" in inspected.value && inspected.value.revision === state.revision
      ? inspected.value.items.filter((item) => typeof item === "object" && !Object.hasOwn(item, "dismissed")) : []
    return { ...state, compared }
  }).pipe(Effect.catch(draftReply))))

  let origin = ""
  const server = createServer({ requestTimeout: 10_000 }, async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    res.setHeader("X-Content-Type-Options", "nosniff")
    const json = (status: number, reply: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(reply))
    if ("http://" + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin)) return json(403, failure("forbidden"))
    const asset = options.assets.get(req.url ?? "")
    if (req.method === "GET" && asset) return res.writeHead(200, { "Content-Type": asset[1] }).end(asset[0])
    if (req.method === "POST" && req.url === "/claim") {
      if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json") return json(403, failure("forbidden"))
      const input = await readJson(req)
      if (!claim || !input || input.v !== 1 || input.code !== claim) return json(403, failure("forbidden"))
      claim = undefined
      return json(200, { v: 1, human, confirm })
    }
    const confirming = req.url === "/confirm"
    const actor = confirming || req.url === "/human" ? "human" : req.url === "/agent" && agent ? "agent" : undefined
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
      } else if (op === "compare") {
        reply = await compare(input, actor)
      } else if (op === "watch" && actor === "human" && keys("v", "op", "draft")) {
        reply = await watch(draft, actor)
      } else if (op === "impact" && input.v === 1 && keys("v", "op", "draft", "expected")) {
        reply = await impact(draft, input.expected)
      } else {
        reply = await run(input, actor)
        if (op === "discard" && typeof draft === "string" && "discarded" in reply) await Effect.runPromise(services(clearComparison(draft).pipe(Effect.ignore)))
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
  if (options.trial) writeFileSync(path.join(options.trial.root, "agent.json"), JSON.stringify({ origin, agent }), { mode: 0o600 })
  const claimURL = `${origin}/#claim=${claim}`
  return { origin, humanURL: `${origin}/#${human}.${confirm}`, claimURL, metrics, close: () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  }) }
}
