import { Schema } from "effect"

const pattern = (re: RegExp) => Schema.String.check(Schema.isPattern(re))
const short = (max: number) => Schema.String.check(Schema.isBetweenLength(1, max), Schema.isPattern(/\S/))
const Handle = pattern(/^[scgp][a-f0-9]{24}$/)
export const DraftId = pattern(/^d[a-f0-9]{24}$/)
const Instance = pattern(/^i[a-f0-9]{24}$/)
export const Digest = pattern(/^[a-f0-9]{64}$/)
const Name = pattern(/^[a-z0-9][a-z0-9._-]{0,79}$/)
const Token = pattern(/^[a-z0-9.]{1,100}$/)
const RequestId = pattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
export const Revision = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const Reason = short(300)
const Version = Schema.Literal(1)
const Handles = Schema.Array(Handle)
const ViewIds = Handles.check(Schema.isBetweenLength(1, 10))
const Position = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
const Intent = Schema.Literals(["new", "copy", "edit"])
export const Section = Schema.Literals(["selected", "baseline", "whole", "choices", "proposals", "dismissed", "history"])
export type Section = typeof Section.Type

const Change = Schema.Union([
  Schema.Struct({ op: Schema.Literals(["add", "remove"]), id: Schema.optionalKey(Handle) }),
  Schema.Struct({ op: Schema.Literals(["whole", "omit"]), id: Handle })
])
export type Change = typeof Change.Type

const version = { v: Version }
const draft = { ...version, draft: DraftId }
const keyed = { ...draft, request: RequestId }
const mutation = { ...keyed, expected: Revision }
const withChanges = {
  ...mutation, changes: Schema.Array(Change).check(Schema.isBetweenLength(1, 10)),
  reason: Reason, focus: Schema.optionalKey(Token)
}
export const Request = Schema.Union([
  Schema.Struct({ ...version, op: Schema.Literal("open"), request: RequestId, intent: Intent,
    collection: Name, goal: short(500), base: Schema.optionalKey(Name), target: Schema.optionalKey(Name) }),
  Schema.Struct({ ...version, op: Schema.Literal("list"), cursor: Schema.optionalKey(Token) }),
  Schema.Struct({ ...draft, op: Schema.Literal("resume"), section: Schema.optionalKey(Section), cursor: Schema.optionalKey(Token) }),
  Schema.Struct({ ...draft, op: Schema.Literal("find"), query: short(120),
    scope: Schema.optionalKey(Schema.Literals(["installed", "candidate"])), cursor: Schema.optionalKey(Token) }),
  Schema.Struct({ ...draft, op: Schema.Literal("inspect"), ids: ViewIds }),
  Schema.Struct({ ...keyed, op: Schema.Literal("point"), ids: ViewIds, view: Token,
    at: Schema.optionalKey(Schema.Union([Position, Schema.Array(Position).check(Schema.isBetweenLength(1, 10))])) }),
  Schema.Struct({ ...withChanges, op: Schema.Literal("propose"), replace: Schema.optionalKey(Handle) }),
  Schema.Struct({ ...withChanges, op: Schema.Literal("edit") }),
  Schema.Struct({ ...mutation, op: Schema.Literal("edit"), reason: Reason, details: Schema.Struct({
    goal: Schema.optionalKey(short(500)), target: Schema.optionalKey(Name)
  }) }),
  Schema.Struct({ ...mutation, op: Schema.Literals(["accept", "dismiss", "release"]), subject: Handle, reason: Schema.optionalKey(Reason) }),
  Schema.Struct({ ...mutation, op: Schema.Literals(["undo", "redo"]) }),
  Schema.Struct({ ...mutation, op: Schema.Literal("discard"), confirm: Schema.Literal(true) })
])
export type Request = typeof Request.Type
export type Actor = "human" | "agent"

const ErrorCode = Schema.Literals([
  "invalid", "forbidden", "not-found", "ambiguous", "wrong-collection", "stale", "stale-focus", "stale-view",
  "stale-proposal", "request-reused", "protected", "unavailable", "dismissed", "no-change", "limit",
  "busy", "storage", "catalog"
])
export type ErrorCode = typeof ErrorCode.Type

export class DraftFault extends Schema.TaggedError<DraftFault>()("DraftFault", {
  error: ErrorCode, revision: Schema.optionalKey(Revision), changed: Schema.optionalKey(ViewIds),
  retry: Schema.optionalKey(Schema.Literals(["resume", "retry"]))
}) {
  reply() {
    return { v: 1, error: this.error, ...(this.revision !== undefined && { revision: this.revision }),
      ...(this.changed && { changed: this.changed }), ...(this.retry && { retry: this.retry }), written: false } as const
  }
}

export function refuse(error: ErrorCode): never {
  throw new DraftFault({ error })
}

const ExplicitChange = Schema.Struct({ op: Schema.Literals(["add", "remove", "whole", "omit"]), id: Handle })
export type ExplicitChange = typeof ExplicitChange.Type
const Choice = Schema.Struct({ action: Schema.Literals(["include", "exclude"]), reason: Reason, protected: Schema.Boolean })
const Choices = Schema.Record(Handle, Choice)
export const Content = Schema.Struct({
  goal: short(500), target: Schema.optionalKey(Name), detailsReason: Schema.optionalKey(Reason),
  selected: Handles, whole: Handles, choices: Choices, inputs: Schema.Record(Handle, Digest),
  owners: Schema.Record(Handle, Handle)
})
export type Content = typeof Content.Type
const Focus = Schema.Struct({ ids: ViewIds, token: Token })
const Proposal = Schema.Struct({
  id: Handle, changes: Schema.Array(ExplicitChange).check(Schema.isBetweenLength(1, 10)), reason: Reason,
  precondition: Digest, signature: Digest, focus: Schema.optionalKey(Token)
})
export type Proposal = typeof Proposal.Type
const Dismissal = Schema.Struct({ subject: Handle, reason: Reason, signature: Digest })
const LogEntry = Schema.Struct({
  revision: Revision, op: Schema.Literals(["edit", "propose", "accept", "dismiss", "release", "undo", "redo"]),
  changed: Handles
})
const Delta = Schema.Struct({
  ...draft, revision: Revision, changed: Schema.optionalKey(Handles),
  proposal: Schema.optionalKey(Handle), focus: Schema.optionalKey(Focus),
  discarded: Schema.optionalKey(Schema.Literal(true)),
  selected: Schema.optionalKey(Handles), whole: Schema.optionalKey(Handles),
  actions: Schema.optionalKey(Schema.Array(Schema.Literals(["resume", "accept", "dismiss", "propose", "undo", "redo"])))
})
export type Delta = typeof Delta.Type
const Receipt = Schema.Struct({ signature: Digest, reply: Delta })
export const HISTORY_LIMIT = 30
const History = Schema.Array(Content).check(Schema.isMaxLength(HISTORY_LIMIT))
export const SavedDraft = Schema.Struct({
  ...draft, opened: Receipt, secret: Digest, created: Revision,
  collection: Name, instance: Instance, intent: Intent,
  base: Schema.optionalKey(Name), baseDigest: Schema.optionalKey(Digest),
  revision: Revision, focusGeneration: Revision, focus: Schema.optionalKey(Focus),
  baseline: Content, content: Content, undo: History, redo: History,
  proposals: Schema.Array(Proposal).check(Schema.isMaxLength(30)),
  dismissed: Schema.Array(Dismissal),
  log: Schema.Array(LogEntry).check(Schema.isMaxLength(HISTORY_LIMIT)),
  receipts: Schema.Record(RequestId, Receipt)
})
export type SavedDraft = typeof SavedDraft.Type

// A discard keeps only an idempotency receipt. The goal, choices and history are removed.
const Discarded = Schema.Struct({ ...draft, discarded: Receipt })
export const LocalRecord = Schema.Union([SavedDraft, Discarded])
export type LocalRecord = typeof LocalRecord.Type
