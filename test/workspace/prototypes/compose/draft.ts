import { randomBytes } from "node:crypto"
import { Effect, Schema, SynchronizedRef } from "effect"
import { STRICT } from "../../../../src/store/catalog-schema.ts"
import type { Library } from "./library.ts"

const Ids = Schema.Array(Schema.String)
const Draft = Schema.Struct({
  name: Schema.String, base: Schema.String, selected: Ids, excluded: Ids, kept: Ids,
  reasons: Schema.Record(Schema.String, Schema.String), last: Schema.String, focus: Schema.optionalKey(Schema.String)
})
type Draft = typeof Draft.Type
export const Saved = Schema.Struct({ current: Draft, history: Schema.Array(Draft) })
export type Saved = typeof Saved.Type
const empty = (base = "", selected: string[] = []): Draft => ({
  name: base ? base + "-copy" : "Untitled toolbox", base, selected, excluded: [], kept: [], reasons: {},
  last: base ? "Started from " + base : "Started an empty draft"
})
export const initial: Saved = { current: empty(), history: [] }
const revision = () => randomBytes(6).toString("hex")
const version = { revision: Schema.String }
const Edit = Schema.Union([
  Schema.Struct({ ...version, action: Schema.Literal("start"), base: Schema.String }),
  Schema.Struct({ ...version, action: Schema.Literal("rename"), name: Schema.String }),
  Schema.Struct({ ...version, action: Schema.Literal("focus"), id: Schema.String }),
  Schema.Struct({ ...version, action: Schema.Literal("undo") }),
  Schema.Struct({ ...version, action: Schema.Literals(["add", "remove"]), ids: Ids, reason: Schema.optionalKey(Schema.String) })
])
type Edit = typeof Edit.Type

class Refusal extends Schema.TaggedError<Refusal>()("DraftRefused", { message: Schema.String, status: Schema.Number }) {}
const refuse = (message: string, status = 400) => new Refusal({ message, status })
const fromBase = (library: Library, base: string) => {
  const box = library.toolboxes.find(t => t.name === base)
  return library.skills.filter(s => s.plugin && box?.plugins.includes(s.plugin)).map(s => s.id)
}

function change(library: Library, current: Draft, edit: Exclude<Edit, { action: "undo" }>, agent: boolean) {
  if (edit.action === "start") {
    if (edit.base && !library.toolboxes.some(t => t.name === edit.base)) return refuse("Unknown toolbox")
    return empty(edit.base, fromBase(library, edit.base))
  }
  if (edit.action === "rename") {
    const name = edit.name.trim()
    return !name || name.length > 80 ? refuse("Choose a name of 1 to 80 characters") : { ...current, name, last: "Renamed the draft" }
  }
  if (edit.action === "focus") {
    if (edit.id && !library.skills.some(s => s.id === edit.id)) return refuse("Unknown skill")
    return { ...current, focus: edit.id }
  }
  const ids = [...new Set(edit.ids)]
  const add = edit.action === "add"
  const reason = edit.reason?.trim()
  if (!ids.length || (agent && !reason) || (reason && reason.length > 300)) return refuse("Select skills and give agent edits a short reason (up to 300 characters)")
  const selected = new Set(current.selected), excluded = new Set(current.excluded), kept = new Set(current.kept)
  const reasons = { ...current.reasons }
  for (const id of ids) {
    if (!library.skills.some(s => s.id === id) && !(selected.has(id) && !add)) return refuse("Unknown skill " + id)
    if (agent && (add ? excluded : kept).has(id)) return refuse("You already made a choice about " + id + ". Agent edit skipped.", 409)
    if (selected.has(id) === add) return refuse(id + (add ? " is already selected" : " is not selected"))
    if (add) selected.add(id)
    else selected.delete(id)
    if (!agent) {
      if (add) { excluded.delete(id); kept.add(id) }
      else { excluded.add(id); kept.delete(id) }
    }
    if (agent && reason) reasons[id] = reason
    else delete reasons[id]
  }
  const last = (agent ? "Agent " : "You ") + (add ? "added " : "removed ") + (ids.length === 1 ? ids[0]!.split("/").at(-1) : ids.length + " skills")
  return { ...current, selected: [...selected], kept: [...kept], excluded: [...excluded], reasons, last }
}

export function preview(library: Library, draft: Draft) {
  const chosen = library.skills.filter(s => draft.selected.includes(s.id))
  const original = fromBase(library, draft.base)
  const groups = library.plugins.flatMap(p => {
    const skills = library.skills.filter(s => s.plugin === p.name)
    const count = skills.filter(s => draft.selected.includes(s.id)).length
    if (!count) return []
    const shared = library.toolboxes.filter(t => t.plugins.includes(p.name)).map(t => t.name)
    return [{ ...p, count, total: skills.length, shared }]
  })
  const overlaps = chosen.flatMap(s => s.overlap)
  return {
    groups,
    added: draft.selected.filter(id => !original.includes(id)),
    removed: original.filter(id => !draft.selected.includes(id)),
    missing: draft.selected.filter(id => !chosen.some(s => s.id === id)),
    candidates: chosen.filter(s => !s.plugin).map(s => s.id),
    overlaps: [...new Set(overlaps.filter((o, i) => overlaps.indexOf(o) !== i))],
    duplicates: [...new Set(chosen.filter((s, i) => chosen.findIndex(a => a.name === s.name) !== i).map(s => s.name))]
  }
}

// A single local process owns this draft. Check the revision and persist inside the same critical section.
export const openDraft = Effect.fnUntraced(function*(library: Library, saved: Saved, save: (next: Saved) => Effect.Effect<void, Error>) {
  const ref = yield* SynchronizedRef.make({ ...saved, revision: revision() })
  const view = (s: Saved & { revision: string }) => ({
    ...s.current, revision: s.revision, canUndo: !!s.history.length, preview: preview(library, s.current)
  })
  const read = SynchronizedRef.get(ref).pipe(Effect.map(view))
  const edit = Effect.fnUntraced(function*(input: unknown, agent: boolean) {
    const request = yield* Schema.decodeUnknownEffect(Edit)(input, STRICT).pipe(Effect.mapError(() => refuse("Invalid draft edit")))
    return yield* SynchronizedRef.modifyEffect(ref, Effect.fnUntraced(function*(before) {
      if (request.revision !== before.revision) return yield* refuse("Draft changed. Review the latest draft before trying again.", 409)
      if (agent && request.action !== "add" && request.action !== "remove") return yield* refuse("Agents can add or remove skills only")
      const undo = request.action === "undo"
      const current = undo ? before.history.at(-1) : change(library, before.current, request, agent)
      if (!current) return yield* refuse("Nothing to undo")
      if (current instanceof Refusal) return yield* current
      const history = undo ? before.history.slice(0, -1)
        : request.action === "focus" ? before.history : [...before.history.slice(-29), before.current]
      yield* save({ current, history }).pipe(Effect.mapError(() => refuse("Could not save. Draft unchanged.", 500)))
      const after = { current, history, revision: revision() }
      return [view(after), after] as const
    }))
  })
  return { read, edit }
})
