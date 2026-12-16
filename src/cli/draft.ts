import { Console, Effect, FileSystem, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { DraftCatalog, readLibrary } from "../draft/catalog.ts"
import { executeDraft } from "../draft/operations.ts"
import { previewSave } from "../draft/save-plan.ts"
import { SaveFault } from "../draft/save-storage.ts"
import { DraftFault } from "../draft/schema.ts"
import type { ErrorCode } from "../draft/schema.ts"
import { DraftStorage } from "../draft/storage.ts"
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
  if ("goal" in reply) return [title, clean(reply.goal), `Selected: ${(reply.selected ?? []).join(", ")}`,
    ...(reply.choices ?? []).map((choice) => clean(`${choice.id}  ${choice.action}  ${choice.reason}`)),
    ...(reply.proposals ?? []).map((proposal) => clean(`${proposal.id}  ${proposal.reason}`)),
    ...(reply.questions ?? [])].join("\n")
  if ("items" in reply) return [title, ...reply.items.map((item) => clean(typeof item === "string" ? item : JSON.stringify(item)))].join("\n")
  if ("proposal" in reply) return `${title}. Proposal ${reply.proposal}.`
  if ("focus" in reply && reply.focus) return `${title}. Pointing to ${reply.focus.ids.join(", ")}.`
  if ("changed" in reply && reply.changed?.length) return `${title}. Changed ${reply.changed.join(", ")}.`
  return title + "."
}

export const draft = Command.make("draft", {
  request: Argument.String("request").pipe(Argument.withDescription("A version 1 JSON request, such as '{\"v\":1,\"op\":\"list\"}'")),
  human: Flag.Boolean("human").pipe(Flag.withDescription("Use human draft actions from an interactive terminal"), Flag.withDefault(false)),
  json,
  store
}, Effect.fn("draft")(function*({ request, human, json, store }) {
  const filesystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const operation = Effect.gen(function*() {
    if (human && (!process.stdin.isTTY || !process.stdout.isTTY)) return yield* new DraftFault({ error: "forbidden" })
    const input = yield* Effect.try({
      try: () => JSON.parse(request) as unknown,
      catch: () => new DraftFault({ error: "invalid" })
    })
    if (input && typeof input === "object" && "op" in input && input.op === "preview") {
      return yield* withCollection(previewSave(input), { store })
    }
    return yield* executeDraft(input, human ? "human" : "agent")
  }).pipe(
    Effect.provide(DraftStorage.layer),
    Effect.provideService(DraftCatalog, { read: readLibrary.pipe(Effect.provide(Store.layer(store)),
      Effect.provideService(FileSystem.FileSystem, filesystem), Effect.provideService(Path.Path, path),
      Effect.mapError((e) => e instanceof DraftFault ? e : new DraftFault({ error: "catalog" }))) })
  )
  yield* operation.pipe(Effect.matchEffect({
    onSuccess: (reply) => Console.log(json || "writes" in reply ? JSON.stringify(reply) : render(reply)),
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
})).pipe(Command.withDescription("Read and revise private local curation drafts"))
