import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import { stateDir } from "../acquisition/approvals.ts"
import { buildsDir } from "../acquisition/cache.ts"
import { readFolder } from "../acquisition/folder.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { sourceHead } from "../curation/edit.ts"
import { authorizeImport, inScope } from "../curation/gate.ts"
import { inspect } from "../packages/inspect.ts"
import { STRICT } from "../store/catalog-schema.ts"
import { accessOf } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import { digest, handle, readLibrary } from "./catalog.ts"
import { disk, readImage, SaveFault, textOf } from "./save-storage.ts"
import { Digest, DraftId, Revision } from "./schema.ts"
import type { LocalRecord } from "./schema.ts"
import { DraftStorage, privateFolder } from "./storage.ts"

const head = { v: Schema.Literal(1), draft: DraftId, expected: Revision,
  candidate: Schema.String.check(Schema.isPattern(/^c[a-f0-9]{24}$/)) }
const input = Schema.Union([
  Schema.Struct({ ...head, op: Schema.Literal("candidate") }),
  Schema.Struct({ ...head, op: Schema.Literal("request-review"), evidence: Digest })
])
const reviewRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ v: Schema.Literal(1), evidence: Digest })))

/** Private scratch state, independent of authorizations and of the collection. */
function reviewRequest(dir: string, key: string, evidence?: string) {
  if (!privateFolder(dir, evidence !== undefined)) return
  const file = path.join(dir, key + ".json")
  const previous = readImage(file, 1024)
  if (previous?.mode !== undefined && previous.mode !== 0o600) throw new SaveFault("storage", "Cannot read the private review request.")
  const recorded = previous && reviewRecord(textOf(previous), STRICT).evidence
  if (!evidence || recorded === evidence) return recorded
  const staged = file + "." + randomBytes(12).toString("hex")
  try {
    fs.writeFileSync(staged, JSON.stringify({ v: 1, evidence }) + "\n", { flag: "wx", mode: 0o600 })
    fs.renameSync(staged, file)
  } finally { fs.rmSync(staged, { force: true }) }
  return evidence
}

const sourceInput = Effect.fnUntraced(function*(source: string, part: string) {
  const head = yield* sourceHead(source, false)
  const cached = yield* readFolder(head.repo, head.head, part, { fetch: false })
  const parsed = inspect(cached.folder)
  const valid = parsed._tag === "Skill" && !parsed.problems.some((item) => item.severity === "error")
  return { commit: head.head, bytes: "git:" + cached.tree, valid }
})

const details = Effect.fnUntraced(function*(record: LocalRecord | undefined, candidate: typeof input.Type) {
  if (!record || "discarded" in record) return yield* Effect.fail(new SaveFault("not-found", "Open the draft first."))
  if (candidate.expected !== record.revision) return yield* Effect.fail(new SaveFault("stale", "Open the current draft revision."))
  const library = yield* readLibrary
  if (!library.collections.some((member) => member.instance === record.instance)) {
    return yield* Effect.fail(new SaveFault("wrong-collection", "Open the draft's collection."))
  }
  const item = library.skills.get(candidate.candidate)
  if (!item || item.group || !item.source || !item.upstreamPath) {
    return yield* Effect.fail(new SaveFault("not-found", "This unimported candidate is no longer in the catalog."))
  }
  const { source, upstreamPath } = item
  const store = yield* Store
  const cache = path.join(path.dirname(yield* buildsDir), "collections")
  const members = yield* disk(() => store.members.map((member) => ({ member, root: fs.realpathSync(member.root) }))
    .filter(({ member, root }) => handle("i", [member.id, root]) === item.instance))
  const owner = members[0]
  if (!owner) return yield* Effect.fail(new SaveFault("wrong-collection", "Open the candidate's collection."))
  const { member, root } = owner
  const catalog = yield* member.catalog
  const entry = catalog.entries.get(source)?.entry
  if (!entry || !inScope(entry, upstreamPath)) return yield* Effect.fail(new SaveFault("not-found", "This candidate is outside its catalog source."))
  const part = entry.parts[upstreamPath]
  const src = (yield* member.sources)[source]
  const access = src ? accessOf(src) : entry.access ?? "unknown"
  const locator = entry.locator
  const origin = "git" in locator ? "git" : "api" in locator ? "vendor" : "remote" in locator ? "remote" : "manual"
  const cachedRoot = yield* disk(() => fs.existsSync(cache) ? fs.realpathSync(cache) : cache)
  const readOnly = members.some(({ member }) => member.followed) || root.startsWith(cachedRoot + path.sep)
  let status: "denied" | "unavailable" | "needs-review" | "needs-approval" | "approved" | "read-only"
  let reason: string
  let observed: Effect.Success<ReturnType<typeof sourceInput>> | undefined
  if (entry.decision?.state === "deny" || part?.decision?.state === "deny") {
    status = "denied"
    reason = "The catalog denied this candidate."
  } else if (readOnly) {
    status = "read-only"
    reason = "Review it upstream or in an editable copy of this collection."
  } else if (!src) {
    status = "unavailable"
    reason = "The catalog has no source tbx can import."
  } else {
    const secrets = yield* Secrets
    const canRead = access !== "premium" || (yield* secrets.has(source).pipe(Effect.orElseSucceed(() => false)))
    if (canRead) {
      observed = yield* sourceInput(source, upstreamPath).pipe(Effect.provideService(Store, member), Effect.orElseSucceed(() => undefined))
    }
    if (!observed?.valid) {
      status = "unavailable"
      reason = !canRead ? "This premium source needs local access before review."
        : observed ? "The cached part is not a valid skill."
        : "The skill is unavailable in the matching local source cache. Fetch explicitly, then inspect again."
    } else if (!authorizeImport(catalog, source, [{ path: upstreamPath, input: observed.bytes }]).length) {
      status = "approved"
      reason = "The catalog approves this exact cached input. Import it separately with tbx, then reopen the draft to select it."
    } else if (part?.review?.input === observed.bytes) {
      status = "needs-approval"
      reason = "This exact input was reviewed and still needs catalog approval."
    } else {
      status = "needs-review"
      reason = part?.decision?.state === "allow" ? "The catalog approval covers a different input. Review this cached input before importing it."
        : "This cached input is waiting for review."
    }
  }
  const evidence = digest([item.input, observed?.commit, observed?.bytes])
  // A review request follows the exact content across catalog review transitions, even though
  // those transitions invalidate an outstanding request button's evidence.
  const requestId = digest([item.instance, locator, observed?.bytes])
  const directory = path.join(yield* stateDir, "draft-reviews")
  const key = record.draft + "-" + item.id
  if (candidate.op === "request-review") {
    if (candidate.evidence !== evidence) return yield* Effect.fail(new SaveFault("stale-candidate", "The candidate changed. Inspect it again."))
    if (status !== "needs-review") return yield* Effect.fail(new SaveFault(status, reason))
  }
  const requested = yield* disk(() => reviewRequest(directory, key, candidate.op === "request-review" ? requestId : undefined))
  return { v: 1, draft: record.draft, revision: record.revision, candidate: item.id, name: item.name, summary: item.summary,
    collection: member.id, source, path: upstreamPath, origin, access, status, reason, evidence,
    input: observed?.bytes, commit: observed?.commit, reviewedInput: part?.review?.input, approvedInput: part?.decision?.input,
    reviewRequest: requested ? requested !== requestId ? "previous-input"
      : status === "needs-approval" || status === "approved" ? "reviewed" : "pending" : "none",
    canRequestReview: status === "needs-review" && requested !== requestId } as const
})

/** A request records intent only. Existing catalog and import commands retain sole authority. */
export const runDiscovery = Effect.fnUntraced(function*(raw: unknown) {
  const request = yield* Schema.decodeUnknownEffect(input)(raw, STRICT).pipe(
    Effect.mapError(() => new SaveFault("invalid", "Check the candidate request fields.")))
  const drafts = yield* DraftStorage
  return request.op === "candidate" ? yield* details(yield* drafts.read(request.draft), request)
    : yield* drafts.lockedRead(request.draft, (record) => details(record, request))
})
