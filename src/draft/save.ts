import { Effect, Schema } from "effect"
import { STRICT } from "../store/catalog-schema.ts"
import { digest } from "./catalog.ts"
import { planSave, PreviewInput, previewSave, saveDraft, saveTarget } from "./save-plan.ts"
import type { Inverse } from "./save-plan.ts"
import { disk, publish, recoverSave, SaveFault, transaction } from "./save-storage.ts"
import { Digest, DraftFault, DraftId, Revision } from "./schema.ts"
import { DraftStorage, withLocalLock } from "./storage.ts"

const head = { v: Schema.Literal(1), draft: DraftId, expected: Revision }
const proposal = { ...head, direction: Schema.optionalKey(Schema.Literals(["save", "inverse"])) }
const request = Schema.Union([
  PreviewInput,
  Schema.Struct({ ...proposal, op: Schema.Literal("apply"), plan: Digest }),
  Schema.Struct({ ...head, op: Schema.Literal("recover") })
])
const decode = Schema.decodeUnknownEffect(request)
type FaultHook = NonNullable<Parameters<typeof publish>[3]>

const inverse: Inverse = ({ lockDir, file }, draft, current) => {
  const record = transaction(lockDir, file)
  const saved = record?.direction === "save" ? record.after : record?.before
  const reversible = record?.draft === draft.draft && (record.direction === "save" && record.status === "done" ||
    record.direction === "inverse" && record.status === "aborted")
  if (!reversible || !saved || digest(saved) !== digest(current)) {
    throw new SaveFault("inverse-unavailable", "The saved bytes changed, or this draft has no save to undo.")
  }
  return record.direction === "save" ? record.before : record.after
}

export function saveFailure(error: unknown) {
  if (error instanceof DraftFault) return error.reply()
  return { v: 1, error: error instanceof SaveFault ? error.code : "save-storage",
    message: error instanceof SaveFault ? error.message : "Could not read the inputs for this save.", written: false } as const
}

/** Transport binds the confirmation capability. Request data cannot grant it. */
export const executeSave = Effect.fnUntraced(function*(input: unknown, capability: "preview" | "human-preview" | "confirm", fault?: FaultHook) {
  const command = yield* decode(input, STRICT).pipe(Effect.mapError(() => new SaveFault("invalid", "Check the version and fields of the save request.")))
  if (command.op === "preview") return yield* previewSave(command, capability === "preview" ? undefined : inverse)
  if (capability !== "confirm") return yield* Effect.fail(new SaveFault("forbidden", "Use the human confirmation surface to save."))
  const storage = yield* DraftStorage
  const state = yield* storage.read(command.draft).pipe(Effect.flatMap((record) => disk(() => saveDraft(record, command.expected))))
  const target = yield* saveTarget(state)
  return yield* withLocalLock(target.lockDir, "collection", 0, storage.lockedRead(command.draft, (record) => Effect.gen(function*() {
    const current = yield* disk(() => saveDraft(record, command.expected))
    const locked = yield* saveTarget(current)
    if (locked.lockDir !== target.lockDir) return yield* Effect.fail(new SaveFault("wrong-collection", "The collection moved. Preview it again."))
    const { file, lockDir } = locked
    const previous = yield* disk(() => transaction(lockDir, file))
    if (command.op === "recover") {
      if (previous?.status !== "pending" || previous.draft !== command.draft) {
        return yield* Effect.fail(new SaveFault("no-recovery", "There is no interrupted save for this draft and toolbox."))
      }
      const recovered = yield* disk(() => recoverSave(lockDir, file, previous))
      return { v: 1, recovered, path: file.relative } as const
    }
    if (previous?.id === command.plan) {
      return yield* Effect.fail(new SaveFault(previous.status === "pending" ? "recovery-needed" : "replayed-plan",
        previous.status === "pending" ? "Recover the interrupted save before trying again." : "This confirmation was already used. Preview a new plan."))
    }
    const direction = command.direction ?? "save"
    const plan = yield* planSave(current, locked, direction === "inverse" ? inverse : undefined)
    if (plan.reply.plan !== command.plan || plan.reply.blockers.length) {
      return { v: 1, error: plan.reply.plan !== command.plan ? "stale-plan" : "blocked",
        message: "Review the current save preview.", preview: plan.reply, written: false } as const
    }
    yield* disk(() => publish(lockDir, file, {
      id: command.plan, draft: command.draft, direction, before: plan.before, after: plan.after
    }, fault))
    return { v: 1, written: [file.relative], plan: command.plan } as const
  })))
})
