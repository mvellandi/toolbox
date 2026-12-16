// The page's only I/O: the local draft server's JSON endpoints, with this tab's credentials.
import { Context, Effect, Layer, Predicate, Schema } from "effect"

const Str = Schema.String
const Strings = Schema.Array(Str)
const opt = Schema.optionalKey

/** A reply with `error`, a failed connection, or a reply the page cannot read. */
const refusalFields = { error: Str, message: opt(Str) }
export class Refused extends Schema.TaggedError<Refused>()("Refused", refusalFields) {}
const Refusal = Schema.Struct(refusalFields)

export const Item = Schema.Struct({
  id: Str, name: Str, summary: opt(Str), source: opt(Str), plugin: opt(Str),
  access: Str, review: Str, state: Str, kind: Str
})
export type Item = typeof Item.Type

const Change = Schema.Struct({ op: Str, id: Str })
export const Proposal = Schema.Struct({ id: Str, changes: Schema.Array(Change), reason: Str })
export type Proposal = typeof Proposal.Type

export const DraftState = Schema.Struct({
  goal: Str, intent: Str, base: opt(Str), target: opt(Str), collection: Str, revision: Schema.Number,
  selected: Strings, view: Str, focus: opt(Schema.Struct({ ids: Strings })),
  canUndo: Schema.Boolean, canRedo: Schema.Boolean, proposals: Schema.Array(Proposal),
  choices: Schema.Array(Schema.Struct({ id: Str, action: Str, reason: Str, protected: Schema.Boolean })),
  dismissed: Schema.Array(Schema.Struct({ subject: Str, reason: Str })),
  compared: Schema.Array(Item)
})
export type DraftState = typeof DraftState.Type

export const Named = Schema.Struct({ id: Str, name: opt(Str), summary: opt(Str) })
export const Inspected = Schema.Struct({ revision: Schema.Number, items: Schema.Array(Named) })

export const DraftList = Schema.Struct({ drafts: Schema.Array(Schema.Struct({ draft: Str, target: opt(Str) })) })

export const FoundPage = Schema.Struct({ revision: Schema.Number, matches: Schema.Array(Item), next: opt(Str), view: Str })

export const Impact = Schema.Struct({
  selected: Strings, added: Strings, removed: Strings,
  packages: Schema.Array(Schema.Struct({ name: Str, mode: Str, servers: opt(Strings) }))
})
export type Impact = typeof Impact.Type

export const Candidate = Schema.Struct({
  collection: Str, source: Str, path: Str, origin: Str, access: Str, reason: Str, evidence: Str,
  commit: opt(Str), input: opt(Str), reviewedInput: opt(Str), approvedInput: opt(Str),
  reviewRequest: Str, canRequestReview: Schema.Boolean
})
export type Candidate = typeof Candidate.Type

export const Plan = Schema.Struct({
  draft: Str, revision: Schema.Number, plan: Str, direction: Schema.Literals(["save", "inverse"]), intent: Str,
  collectionName: Str, writes: Strings, selected: Strings, added: Strings, removed: Strings,
  servers: Strings, addedServers: Strings, removedServers: Strings, removedPackages: Strings,
  relatedToolboxes: Strings, dependencies: Strings, unknowns: Strings, blockers: Strings,
  accessGaps: Schema.Array(Schema.Struct({ plugin: Str, to: Str, reason: Str })),
  packages: Schema.Array(Schema.Struct({
    name: Str, mode: Str, descriptionChars: Schema.NullOr(Schema.Number), skipped: Schema.Boolean,
    servers: Schema.Array(Schema.Struct({ name: Str, state: Str }))
  }))
})
export type Plan = typeof Plan.Type

/** A refused save may carry the current plan to show instead. */
export const SaveRefusal = Schema.Struct({ error: Str, message: opt(Str), preview: opt(Plan) })
export const Saved = Schema.Struct({ written: Strings })
export const Recovered = Schema.Struct({ recovered: Schema.Literals(["finished", "untouched", "external-edit"]) })
export const Done = Schema.Struct({})

const Claimed = Schema.Struct({ human: Str, confirm: Str })
const readClaim = Schema.decodeUnknownOption(Claimed)

interface Keys { readonly human: string; readonly confirm: string }

const post = (url: string, body: unknown, bearer?: string) =>
  Effect.tryPromise({
    try: (signal) => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer && { authorization: `Bearer ${bearer}` }) },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    }).then((response) => response.json() as Promise<unknown>),
    catch: () => new Refused({ error: "connection" })
  })

// A `#claim=` link is single use: it is exchanged once for this tab's credentials, so whoever
// passed the link on (such as an agent opening it in a built-in browser) holds a spent code.
const credentials = Effect.gen(function*() {
  const fragment = location.hash.slice(1)
  history.replaceState(null, "", location.pathname)
  const remember = (keys: Keys) => {
    sessionStorage.setItem("draft-key", `${keys.human}.${keys.confirm}`)
    return keys
  }
  if (fragment.startsWith("claim=")) {
    const reply = yield* post("/claim", { v: 1, code: fragment.slice(6) }).pipe(Effect.option)
    const claimed = reply._tag === "Some" ? readClaim(reply.value) : undefined
    if (claimed?._tag === "Some") return remember(claimed.value)
  } else if (fragment.includes(".")) {
    const [human = "", confirm = ""] = fragment.split(".")
    return remember({ human, confirm })
  }
  const [human = "", confirm = ""] = (sessionStorage.getItem("draft-key") ?? "").split(".")
  return { human, confirm }
})

export class DraftApi extends Context.Service<DraftApi, {
  /** One operation on the human endpoint, or on the confirm endpoint for saving. */
  call<A>(op: string, fields: Record<string, unknown>, reply: Schema.Codec<A, unknown>, options?: { readonly confirm?: boolean }): Effect.Effect<A, Refused>
  /** Like `call`, but a refusal keeps the reply's fields (a refused save carries the current plan). */
  attempt<A, B>(op: string, fields: Record<string, unknown>, reply: Schema.Codec<A, unknown>, refusal: Schema.Codec<B, unknown>, options?: { readonly confirm?: boolean }): Effect.Effect<A, B | Refused>
}>()("toolbox/draft-view/DraftApi") {
  static readonly layer = Layer.effect(DraftApi, Effect.gen(function*() {
    const keys = yield* credentials
    const send = (op: string, fields: Record<string, unknown>, confirm: boolean) =>
      post(confirm ? "/confirm" : "/human", { v: 1, op, ...fields }, confirm ? keys.confirm : keys.human)
    const decode = <A>(schema: Schema.Codec<A, unknown>, value: unknown) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(() => new Refused({ error: "unreadable" })))
    const isRefusal = (value: unknown): value is { error: unknown } => Predicate.isObject(value) && "error" in value
    const refusal = (value: { error: unknown }) => decode(Refusal, value).pipe(
      Effect.flatMap((fields) => Effect.fail(new Refused(fields))))
    return DraftApi.of({
      call: (op, fields, reply, options) => send(op, fields, options?.confirm ?? false).pipe(
        Effect.flatMap((value) => isRefusal(value) ? refusal(value) : decode(reply, value))),
      attempt: (op, fields, reply, refused, options) => send(op, fields, options?.confirm ?? false).pipe(
        Effect.flatMap((value) => isRefusal(value)
          ? decode(refused, value).pipe(Effect.flatMap((fields) => Effect.fail(fields)))
          : decode(reply, value)))
    })
  }))
}
