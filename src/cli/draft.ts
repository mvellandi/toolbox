import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { DraftCatalog, readLibrary } from "../draft/catalog.ts"
import { runDiscovery } from "../draft/discovery.ts"
import { maintenanceFailure, previewMaintenance } from "../draft/maintenance.ts"
import { executeDraft } from "../draft/operations.ts"
import { previewSave } from "../draft/save-plan.ts"
import { SaveFault } from "../draft/save-storage.ts"
import { DraftFault } from "../draft/schema.ts"
import type { ErrorCode } from "../draft/schema.ts"
import { DraftStorage } from "../draft/storage.ts"
import { draftServer } from "../draft/server.ts"
import { viewAssets } from "../draft/view-assets.ts"
import { clearComparison, compareItems, draftImpact } from "../draft/view-state.ts"
import { Store } from "../store/store.ts"
import { json, store, withCollection } from "./shared.ts"

const messages: Record<ErrorCode, string> = {
  invalid: "Check the version and fields of the draft request.",
  forbidden: "This action requires the human client.",
  "not-found": "The draft or requested item could not be found.",
  ambiguous: "Several collections own that name. Choose the owning collection explicitly.",
  "wrong-collection": "Open the collection instance associated with this draft.",
  stale: "The draft changed. Resume it and review the current revision.",
  "stale-focus": "Focus changed. Point to the intended skill again.",
  "stale-view": "The results changed. Open the current results before using a reference.",
  "stale-proposal": "The proposed skills changed. Review them and revise the proposal.",
  "request-reused": "This request ID is already bound to different input.",
  protected: "The person already made a choice about a requested skill.",
  unavailable: "This catalog candidate can be compared before it becomes selectable.",
  dismissed: "The person already dismissed this suggestion.",
  "no-change": "There is no change to make.",
  limit: "The local draft reached its size or proposal limit.",
  busy: "The draft is busy. Retry the same request.",
  storage: "Could not access or save the local draft.",
  catalog: "Could not read the collection for this draft."
}

type Reply = Effect.Success<ReturnType<typeof executeDraft>>
const clean = (line: string) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
function render(reply: Reply): string {
  if ("drafts" in reply) return reply.drafts.map((item) => clean(`${item.draft} r${item.revision}  ${item.goal}`)).join("\n") || "No local drafts."
  const title = `Draft ${reply.draft}, revision ${reply.revision}`
  if ("discarded" in reply) return `${title} discarded.`
  if ("matches" in reply) return [title, ...reply.matches.map((item) => clean(`${item.id}  ${item.name}  ${item.summary}`))].join("\n")
  if ("goal" in reply) {
    const names: Record<string, string> = "names" in reply && reply.names ? reply.names : {}
    const named = (id: string) => names[id] ? `${names[id]} (${id})` : id
    return [title, clean(reply.goal), clean(`Selected: ${(reply.selected ?? []).map(named).join(", ")}`),
    ...(reply.choices ?? []).map((choice) => clean(`${named(choice.id)}  ${choice.action}  ${choice.reason}`)),
    ...(reply.proposals ?? []).map((proposal) => clean(`${proposal.id}  ${proposal.reason}`)),
    ...(reply.questions ?? [])].join("\n")
  }
  if ("items" in reply) return [title, ...reply.items.map((item) => clean(typeof item === "string" ? item : JSON.stringify(item)))].join("\n")
  if ("proposal" in reply) return `${title}. Proposal ${reply.proposal}.`
  if ("focus" in reply && reply.focus) return `${title}. Pointing to ${reply.focus.ids.join(", ")}.`
  if ("changed" in reply && reply.changed?.length) return `${title}. Changed ${reply.changed.join(", ")}.`
  return title + "."
}

/** Opens the page in the default browser without printing its credentials. */
function openBrowser(url: string) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]] : ["xdg-open", [url]]
  try {
    const child = spawn(command, args as string[], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
    return true
  } catch { return false }
}

/**
 * The local draft view until interrupted. A terminal gets the person's link. Anything else (an agent)
 * gets a single-use claim link to open in the person's browser: once claimed, it grants nothing.
 */
const serveView = (store: Option.Option<string>, open: boolean) => Effect.scoped(Effect.gen(function*() {
  const session = yield* Effect.acquireRelease(
    Effect.promise(() => draftServer({ collection: Option.getOrUndefined(store), assets: viewAssets })),
    (session) => Effect.promise(() => session.close()))
  const terminal = process.stdout.isTTY === true
  // Tests receive the links through a private file instead of a browser.
  const linkFile = process.env.TBX_VIEW_LINK_FILE
  if (linkFile) yield* Effect.sync(() => writeFileSync(linkFile, JSON.stringify({ human: session.humanURL, claim: session.claimURL }), { mode: 0o600, flag: "wx" }))
  const opened = open && !linkFile && openBrowser(session.claimURL)
  if (terminal) yield* Console.log(opened ? `Opened the draft view in the browser (${session.origin}). Press Ctrl-C to stop.`
    : `Draft view  ${session.humanURL}\nKeep this link private: it can confirm saves. Press Ctrl-C to stop.`)
  else if (opened) yield* Console.log(`Opened the draft view in the person's browser (${session.origin}). Stop this process to close it.`)
  else yield* Console.log(`Draft view  ${session.claimURL}\nSingle use: open it once in the person's browser, then it grants nothing. Stop this process to close the view.`)
  return yield* Effect.never
}))

/** Operations beyond the draft itself: they read the collection, its catalog and the source cache. */
const collectionOps = new Set(["preview", "compare", "impact", "candidate", "request-review", "maintenance"])

export const draft = Command.make("draft", {
  request: Argument.String("request").pipe(Argument.withDescription("A version 1 JSON request, such as '{\"v\":1,\"op\":\"list\"}'"), Argument.optional),
  view: Flag.Boolean("view").pipe(Flag.withDescription("Serve the local draft view for the person (loopback only) until stopped"), Flag.withDefault(false)),
  open: Flag.Boolean("open").pipe(Flag.withDescription("With --view: open it in the default browser"), Flag.withDefault(false)),
  human: Flag.Boolean("human").pipe(Flag.withDescription("Use human draft actions from an interactive terminal"), Flag.withDefault(false)),
  json,
  store
}, Effect.fn("draft")(function*({ request, view, open, human, json, store }) {
  if (view) {
    if (Option.isSome(request)) {
      yield* Console.error("tbx draft: --view takes no request.")
      process.exitCode = 1
      return
    }
    return yield* serveView(store, open)
  }
  if (Option.isNone(request)) {
    yield* Console.error("tbx draft: pass a JSON request, such as '{\"v\":1,\"op\":\"list\"}', or --view.")
    process.exitCode = 1
    return
  }
  const filesystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const actor = human ? "human" : "agent"
  const operation = Effect.gen(function*() {
    if (human && (!process.stdin.isTTY || !process.stdout.isTTY)) return yield* new DraftFault({ error: "forbidden" })
    const input = yield* Effect.try({
      try: () => JSON.parse(request.value) as unknown,
      catch: () => new DraftFault({ error: "invalid" })
    })
    const op = input && typeof input === "object" && !Array.isArray(input) && "op" in input ? input.op : undefined
    if (typeof op === "string" && collectionOps.has(op)) {
      const fields = input as Record<string, unknown>
      if (op === "preview") return yield* withCollection(previewSave(input), { store })
      if (op === "compare") return yield* withCollection(compareItems(fields, actor), { store })
      if (op === "impact") return yield* withCollection(draftImpact(fields.draft, fields.expected), { store })
      if (op === "maintenance") return yield* withCollection(previewMaintenance(input).pipe(
        Effect.catch((error) => Effect.succeed(maintenanceFailure(error)))), { store })
      return yield* withCollection(runDiscovery(input), { store })
    }
    const reply = yield* executeDraft(input, actor)
    if (op === "discard" && "discarded" in reply) yield* clearComparison(reply.draft).pipe(Effect.ignore)
    return reply
  }).pipe(
    Effect.provide(DraftStorage.layer),
    Effect.provideService(DraftCatalog, { read: readLibrary.pipe(Effect.provide(Store.layer(store)),
      Effect.provideService(FileSystem.FileSystem, filesystem), Effect.provideService(Path.Path, path),
      Effect.mapError((e) => e instanceof DraftFault ? e : new DraftFault({ error: "catalog" }))) })
  )
  yield* operation.pipe(Effect.matchEffect({
    onSuccess: (reply) => Effect.gen(function*() {
      if ("error" in reply) {
        process.exitCode = 1
        const message = "message" in reply && typeof reply.message === "string" ? reply.message : messages[reply.error as ErrorCode] ?? reply.error
        return yield* json ? Console.log(JSON.stringify(reply)) : Console.error(`tbx draft: ${message}`)
      }
      const plain = "drafts" in reply || "matches" in reply || "goal" in reply || "proposal" in reply || "focus" in reply || "changed" in reply || "discarded" in reply
      yield* Console.log(json || !plain || "writes" in reply ? JSON.stringify(reply) : render(reply as Reply))
    }),
    onFailure: (error) => Effect.gen(function*() {
      if (error instanceof SaveFault) {
        yield* json ? Console.log(JSON.stringify({ v: 1, error: error.code, message: error.message, written: false }))
          : Console.error(`tbx draft: ${error.message}`)
        process.exitCode = 1
        return
      }
      const fault = error instanceof DraftFault ? error : new DraftFault({ error: "storage" })
      yield* json ? Console.log(JSON.stringify(fault.reply())) : Console.error(`tbx draft: ${messages[fault.error]}`)
      process.exitCode = 1
    })
  }))
})).pipe(Command.withDescription("Read and revise private local curation drafts, or serve the local draft view (--view)"))
