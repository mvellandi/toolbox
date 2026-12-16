import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { stateDir } from "../acquisition/approvals.ts"
import { STRICT } from "../store/catalog-schema.ts"
import { Store } from "../store/store.ts"
import { readLibrary } from "./catalog.ts"
import { readImage, textOf } from "./save-storage.ts"
import { DraftFault, DraftId } from "./schema.ts"
import type { Actor } from "./schema.ts"
import { DraftStorage, privateFolder } from "./storage.ts"
import { executeDraft } from "./operations.ts"

export const failure = (error: string) => ({ v: 1, error, written: false }) as const
const validDraft = Schema.is(DraftId)
const comparisonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  v: Schema.Literal(1), ids: Schema.Array(Schema.String).check(Schema.isMaxLength(10))
})))
const comparisons = Effect.map(stateDir, (dir) => path.join(dir, "draft-compare"))

/** Items placed beside a draft for comparison. Private local state, shared by the CLI and the view. */
function writeComparison(dir: string, draft: string, ids: ReadonlyArray<string>) {
  privateFolder(dir, true)
  const file = path.join(dir, draft + ".json")
  const staged = file + "." + randomBytes(12).toString("hex")
  try {
    fs.writeFileSync(staged, JSON.stringify({ v: 1, ids }) + "\n", { flag: "wx", mode: 0o600 })
    fs.renameSync(staged, file)
  } finally { fs.rmSync(staged, { force: true }) }
}

export const readComparison = Effect.fnUntraced(function*(draft: string) {
  if (!validDraft(draft)) return undefined
  const dir = yield* comparisons
  return yield* Effect.try({
    try: () => {
      if (!privateFolder(dir, false)) return undefined
      const image = readImage(path.join(dir, draft + ".json"), 4096)
      if (!image) return undefined
      if (image.mode !== undefined && image.mode !== 0o600) return undefined
      return comparisonRecord(textOf(image), STRICT).ids
    },
    catch: () => new DraftFault({ error: "storage" })
  })
})

export const clearComparison = Effect.fnUntraced(function*(draft: string) {
  if (!validDraft(draft)) return
  const dir = yield* comparisons
  yield* Effect.try({ try: () => fs.rmSync(path.join(dir, draft + ".json"), { force: true }), catch: () => new DraftFault({ error: "storage" }) })
})

/** "Compare these": inspect the items and place them beside the draft. Membership never changes. */
export const compareItems = Effect.fnUntraced(function*(input: Record<string, unknown>, actor: Actor) {
  const keys = Object.keys(input)
  if (!keys.every((key) => ["v", "op", "draft", "ids"].includes(key))) return failure("invalid")
  const { draft } = input
  const inspected = yield* executeDraft({ v: input.v, op: "inspect", draft, ids: input.ids }, actor)
  if (typeof draft !== "string" || !("items" in inspected) || !("view" in inspected) ||
    !inspected.items.every((item) => typeof item === "object" && "kind" in item)) return failure("invalid")
  const dir = yield* comparisons
  yield* Effect.try({
    try: () => writeComparison(dir, draft, inspected.items.map((item) => (item as { id: string }).id)),
    catch: () => new DraftFault({ error: "storage" })
  })
  return inspected
})

/** Read only a coherent revision. Draft impact is a selection summary, before the save-time checks. */
export const draftImpact = Effect.fnUntraced(function*(draft: unknown, expected: unknown) {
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
})
