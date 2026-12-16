import { randomBytes } from "node:crypto"
import { Clock, Effect, Schema } from "effect"
import { STRICT } from "../store/catalog-schema.ts"
import { toolboxPluginName } from "../store/schema.ts"
import { DraftCatalog, digest, handle } from "./catalog.ts"
import type { Library } from "./catalog.ts"
import { baseline, changedContent, editContent, facts, groupsFor, transition } from "./content.ts"
import { DraftFault, HISTORY_LIMIT, Request, refuse } from "./schema.ts"
import type { Actor, Content, Delta, ExplicitChange, LocalRecord, SavedDraft } from "./schema.ts"
import { DraftStorage } from "./storage.ts"
import { activeFocus, baseInput, find, focusToken, inspect, PAGE_SIZE, page, resume, viewToken } from "./views.ts"

const decode = Schema.decodeUnknownEffect(Request)
const humanOnly = new Set(["accept", "dismiss", "release", "undo", "redo", "discard"])
const check = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => {
  if (e instanceof DraftFault) return e
  throw e
} })

type Open = Extract<Request, { op: "open" }>
type Mutation = Exclude<Request, { op: "open" | "list" | "resume" | "find" | "inspect" }>
type Edit = Extract<Mutation, { changes: unknown }>

function live(record: LocalRecord | undefined): SavedDraft {
  if (!record || "discarded" in record) refuse("not-found")
  return record
}

function member(library: Library, state: SavedDraft) {
  if (!library.collections.some((collection) => collection.instance === state.instance)) refuse("wrong-collection")
}

function makeDraft(library: Library, request: Open, id: string, signature: string, created: number, secret: () => string): SavedDraft {
  const members = library.collections.filter((item) => item.id === request.collection || item.instance === request.collection)
  if (members.length > 1) refuse("ambiguous")
  const collection = members[0] ?? refuse("wrong-collection")
  const { intent, goal, base, target } = request
  if (intent === "copy" && (!base || base === target)) refuse("invalid")
  if (intent === "edit" && (!target || (base && base !== target))) refuse("invalid")
  if (intent === "new" && base) refuse("invalid")
  const from = intent === "edit" ? target : base
  const boxes = from ? library.toolboxes.filter((box) => box.name === from) : []
  if (boxes.length > 1) refuse("ambiguous")
  const definition = boxes[0]?.definition
  if (from && !definition) refuse("not-found")
  if (intent === "edit" && boxes[0]?.instance !== collection.instance) refuse("wrong-collection")
  if (intent !== "edit" && target && library.toolboxes.some((box) => box.name === target)) refuse("invalid")
  const entries = definition?.plugins ?? []
  const names = entries.map(toolboxPluginName)
  if (boxes[0]?.invalidSelection || new Set(names).size !== names.length) refuse("invalid")

  const groups = groupsFor(library, names)
  const content = baseline(entries.map((entry, i) => ({ group: groups[i]!, ...(typeof entry !== "string" && { only: entry.only }) })), library, goal, target)
  const reply: Delta = { v: 1, draft: id, revision: 0,
    selected: content.selected.slice(0, PAGE_SIZE), whole: content.whole.slice(0, PAGE_SIZE) }
  return {
    v: 1, draft: id, revision: 0, opened: { signature, reply }, created, secret: secret(),
    collection: collection.id, instance: collection.instance, intent,
    ...(from && { base: from }),
    ...(definition && { baseDigest: baseInput(library, definition) }),
    baseline: content, content, focusGeneration: 0, undo: [], redo: [], proposals: [], dismissed: [], log: [], receipts: {}
  } satisfies SavedDraft
}

function stale(state: SavedDraft, expected: number): never {
  const entries = state.log.filter(({ revision }) => revision > expected)
  const changed = [...new Set(entries.flatMap(({ changed }) => changed))]
  const complete = entries[0]?.revision === expected + 1 && changed.length <= PAGE_SIZE
  throw new DraftFault({ error: "stale", revision: state.revision,
    ...(complete && changed.length > 0 && { changed }), retry: "resume" })
}

function checkFocus(library: Library, state: SavedDraft, token: string | undefined) {
  const focus = activeFocus(library, state)
  if (!focus || token !== focus.token) refuse("stale-focus")
  return focus
}

function resolve(library: Library, state: SavedDraft, request: Edit): ReadonlyArray<ExplicitChange> {
  const focus = request.focus ? checkFocus(library, state, request.focus) : undefined
  // A change without an id acts on everything the person pointed to ("remove 2 and 4").
  return request.changes.flatMap((change) => {
    if (change.id) return [{ ...change, id: change.id }]
    if (!focus) refuse("stale-focus")
    return focus.ids.map((id) => ({ op: change.op, id }))
  })
}

function pushContent(state: SavedDraft, content: Content) {
  return { ...state, content, undo: [...state.undo.slice(1 - HISTORY_LIMIT), state.content], redo: [] }
}

function dismiss(library: Library, state: SavedDraft, subject: string, reason: string | undefined) {
  const proposal = state.proposals.find((proposal) => proposal.id === subject)
  const candidate = library.skills.get(subject)
  if (!proposal && (!candidate || candidate.group)) refuse("not-found")
  const signature = proposal?.signature ?? candidate!.input
  if (state.dismissed.some((item) => item.subject === subject && item.signature === signature)) refuse("no-change")
  return { ...state, proposals: state.proposals.filter((item) => item.id !== subject),
    dismissed: [...state.dismissed.filter((item) => item.subject !== subject), { subject, signature,
      reason: reason ?? "Dismissed from this draft." }] }
}

function change(library: Library, state: SavedDraft, request: Exclude<Mutation, { op: "point" | "discard" }>, actor: Actor) {
  switch (request.op) {
    case "edit": {
      if ("changes" in request) {
        return pushContent(state, editContent(library, state.content, resolve(library, state, request), request.reason, actor))
      }
      const { goal, target } = request.details
      if (target !== undefined && target !== state.content.target &&
        (state.intent === "edit" || library.toolboxes.some((box) => box.name === target))) refuse("invalid")
      if ((goal === undefined || goal === state.content.goal) && (target === undefined || target === state.content.target)) refuse("no-change")
      return pushContent(state, { ...state.content, ...(goal && { goal }), ...(target && { target }), detailsReason: request.reason })
    }
    case "propose": {
      const changes = resolve(library, state, request)
      editContent(library, state.content, changes, request.reason, "agent")
      const precondition = facts(library, state, changes)
      const signature = digest([changes.toSorted((a, b) => a.id.localeCompare(b.id)), precondition])
      if (state.dismissed.some((item) => item.signature === signature)) refuse("dismissed")
      if (request.replace && !state.proposals.some((item) => item.id === request.replace)) refuse("not-found")
      const proposals = state.proposals.filter((item) => item.id !== request.replace)
      if (proposals.some((item) => item.signature === signature)) refuse("no-change")
      if (proposals.length >= 30) refuse("limit")
      const id = handle("p", [state.draft, actor, request.request])
      const proposal = { id, changes, reason: request.reason, precondition, signature, ...(request.focus && { focus: request.focus }) }
      return { ...state, proposals: [...proposals, proposal] }
    }
    case "accept": {
      const proposal = state.proposals.find(({ id }) => id === request.subject) ?? refuse("not-found")
      if (proposal.focus) checkFocus(library, state, proposal.focus)
      if (proposal.precondition !== facts(library, state, proposal.changes)) refuse("stale-proposal")
      // Accepting is the person's decision: it protects the choices as if they made them directly (release undoes that).
      const content = editContent(library, state.content, proposal.changes, request.reason ?? proposal.reason, "human")
      return pushContent({ ...state, proposals: state.proposals.filter(({ id }) => id !== request.subject) }, content)
    }
    case "dismiss":
      return dismiss(library, state, request.subject, request.reason)
    case "release": {
      const choice = state.content.choices[request.subject]
      if (!choice?.protected) refuse("no-change")
      return pushContent(state, { ...state.content, choices: { ...state.content.choices,
        [request.subject]: { ...choice, protected: false, reason: request.reason ?? choice.reason } } })
    }
    case "undo":
    case "redo":
      return { ...state, ...transition(state, request.op) }
  }
}

function mutate(library: Library, state: SavedDraft, request: Exclude<Mutation, { op: "discard" }>, actor: Actor, signature: string): { value: Delta; next?: LocalRecord } {
  const prior = Object.hasOwn(state.receipts, request.request) ? state.receipts[request.request] : undefined
  if (prior) return { value: replay(prior, signature) }
  const reply = { v: 1, draft: state.draft, revision: state.revision } as const
  if (request.op === "point") {
    if (request.view !== viewToken(library, state, request.ids)) refuse("stale-view")
    if (new Set(request.ids).size !== request.ids.length || request.ids.some((id) => !library.skills.has(id))) refuse("invalid")
    const positions = request.at === undefined ? undefined : typeof request.at === "number" ? [request.at] : request.at
    if (positions && new Set(positions).size !== positions.length) refuse("invalid")
    const ids = positions ? positions.map((at) => request.ids[at - 1] ?? refuse("invalid")) : request.ids
    const next = { ...state, focusGeneration: state.focusGeneration + 1 }
    const focus = { ids, token: focusToken(library, next, ids) }
    const value = { ...reply, focus }
    return { value, next: { ...next, focus, receipts: { ...state.receipts, [request.request]: { signature, reply: value } } } }
  }

  if (request.expected !== state.revision) stale(state, request.expected)

  const next = change(library, state, request, actor)
  const contentChanges = changedContent(state.content, next.content)
  const revision = state.revision + 1
  const proposal = request.op === "propose" ? next.proposals.at(-1) : undefined
  const changed = [...new Set([
    ...contentChanges,
    ...(proposal?.changes.map(({ id }) => id) ?? []),
    ...(request.op === "dismiss" ? [request.subject] : [])
  ])]
  const focus = activeFocus(library, next)
  const lostSelection = focus?.ids.some((id) => state.content.selected.includes(id) && !next.content.selected.includes(id))
  const { focus: _focus, ...rest } = next
  const actions: Delta["actions"] = proposal ? ["accept", "dismiss", "propose"] : [
    "resume", ...(next.undo.length ? ["undo"] as const : []), ...(next.redo.length ? ["redo"] as const : [])
  ]
  const value = { ...reply, revision, changed: changed.slice(0, PAGE_SIZE), actions, ...(proposal && { proposal: proposal.id }),
    ...(digest(state.content.whole) !== digest(next.content.whole) && { whole: next.content.whole.slice(0, PAGE_SIZE) }) }
  return {
    value, next: { ...rest, revision, ...(focus && !lostSelection && { focus }),
      log: [...state.log.slice(1 - HISTORY_LIMIT), { revision, changed, op: request.op }],
      receipts: { ...state.receipts, [request.request]: { signature, reply: value } } }
  }
}

function replay(receipt: SavedDraft["opened"], signature: string): Delta {
  if (receipt.signature !== signature) refuse("request-reused")
  return receipt.reply
}

const newSecret = () => randomBytes(32).toString("hex")

/** Bind actor in the transport. Client input is decoded separately and cannot choose an actor. */
export const executeDraft = Effect.fnUntraced(function*(input: unknown, actor: Actor, secret = newSecret) {
  const request = yield* decode(input, STRICT).pipe(Effect.mapError(() => new DraftFault({ error: "invalid" })))
  if (actor !== "human" && humanOnly.has(request.op)) return yield* new DraftFault({ error: "forbidden" })
  const storage = yield* DraftStorage
  if (request.op === "list") {
    const ids = yield* storage.ids
    const records = yield* Effect.forEach(ids, storage.read)
    const available = records.filter((record): record is SavedDraft => record !== undefined && !("discarded" in record))
      .toSorted((a, b) => b.created - a.created || a.draft.localeCompare(b.draft))
    const { items, next } = yield* check(() => page(available, request.cursor, "draft-list",
      available.map(({ draft, revision }) => [draft, revision])))
    return { v: 1, drafts: items.map(({ draft, content: { goal, target }, collection, revision }) => ({ draft, goal, target, collection, revision })), next } as const
  }

  const signature = digest([actor, request])
  const id = request.op === "open" ? handle("d", [actor, request.request]) : request.draft
  // An atomic read also makes a missing draft refusal read-only.
  const snapshot = yield* storage.read(id)
  if (request.op !== "open" && !snapshot) return yield* new DraftFault({ error: "not-found" })
  if (request.op === "discard") return yield* storage.update(id, (record) => {
    if (record && "discarded" in record) return { value: replay(record.discarded, signature) }
    const state = live(record)
    if (request.expected !== state.revision) stale(state, request.expected)
    const value = { v: 1, draft: id, revision: state.revision, discarded: true } as const
    return { value, next: { v: 1, draft: id, discarded: { signature, reply: value } } }
  })

  // Mutations reread the snapshot under the writer lock before they save.
  if (snapshot && "discarded" in snapshot) return yield* new DraftFault({ error: "not-found" })
  if (request.op === "open" && snapshot) return yield* check(() => replay(snapshot.opened, signature))
  if (snapshot && "request" in request && Object.hasOwn(snapshot.receipts, request.request)) {
    return yield* check(() => replay(snapshot.receipts[request.request]!, signature))
  }
  const reader = yield* DraftCatalog
  const library = yield* reader.read
  if (request.op === "open") {
    const created = yield* Clock.currentTimeMillis
    return yield* storage.update(id, (record) => {
      if (record && "discarded" in record) refuse("not-found")
      if (record) return { value: replay(record.opened, signature) }
      const next = makeDraft(library, request, id, signature, created, secret)
      return { value: next.opened.reply, next }
    })
  }
  if (request.op === "resume" || request.op === "find" || request.op === "inspect") {
    return yield* check(() => {
      const state = live(snapshot)
      member(library, state)
      const head = { v: 1, draft: state.draft, revision: state.revision } as const
      if (request.op === "resume") return { ...head, ...resume(library, state, request) }
      if (request.op === "find") return { ...head, ...find(library, state, request) }
      return { ...head, ...inspect(library, state, request.ids) }
    })
  }
  return yield* storage.update(id, (record) => {
    const state = live(record)
    member(library, state)
    return mutate(library, state, request, actor, signature)
  })
})
