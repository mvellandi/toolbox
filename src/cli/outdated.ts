import { Console, Effect } from "effect"
import { Command } from "effect/cli"
import type { AddedRow, ApprovalRow, CatalogRow, FollowRow, ManifestRow, Row, ServerRow, SkillRow } from "../curation/outdated.ts"
import { outdatedRows } from "../curation/outdated.ts"
import { json, store, perCollection } from "./shared.ts"

const CLASS_WORD: Record<string, string> = { ready: "ready", review: "needs review", kept: "kept", current: "up to date" }
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1)

const nameList = (dirs: ReadonlyArray<string>, max = 6) => {
  const names = dirs.map(basename)
  return names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", ")
}

export const skillNotes = (r: SkillRow) => {
  const adjustments = `the recipe of ${r.plugin}`
  const notes: Array<string> = []
  if (r.upstream === "unchanged") notes.push(`newer commit, this ${r.part.startsWith("skills/") ? "skill" : "part"} unchanged`)
  if (r.upstream === "removed") notes.push("removed upstream; kept as it is (`tbx drop` if wanted)")
  if (r.upstream === "no-base") notes.push("imported version not in the cache; contents are compared")
  if (r.codeChanged) notes.push(`files other than Markdown changed: ${r.codeChanged.join(", ")}`)
  if (r.licenseChanged) notes.push(`license file changed: ${r.licenseChanged.join(", ")}`)
  if (r.adaptStale) notes.push(`description changed upstream: check ${r.adaptStale.join(" and ")} in ${adjustments}`)
  if (r.adaptUnreadable) notes.push(`upstream description not in the cache: read it before keeping ${r.adaptUnreadable.join(" and ")} in ${adjustments}`)
  if (r.upstream === "changed" && !notes.length) notes.push("text only")
  return notes
}

export const addedNote = (r: AddedRow) => `new upstream at ${r.path}; not in ${r.plugin} yet`
export const manifestNote = (r: ManifestRow) => `plugin description changed upstream: ${JSON.stringify(r.from)} -> ${JSON.stringify(r.to)}`
const followNote = (r: FollowRow) =>
  r.state === "gone" ? `${r.path} is gone upstream; its parts show as removed` : r.state === "not-a-plugin" ? `${r.path} is no longer a plugin folder upstream` : `files of ${r.path} are not in the cache: run \`tbx update\``

export const serverNote = (r: ServerRow) =>
  r.state === "unknown" ? "npm not checked (`tbx update`)" : r.state === "current" ? "up to date" : `${r.latest}, published ${r.latestAgeDays ?? "?"} days ago; new package code, which tbx does not show`

/** Why every newer server version needs review (decision of 2026-11-27). */
export const SERVER_WHY = "A new version is new code that runs on the user's machine with the server's access, so it always needs review."

/** A pending change by the path the user sees: plugin/part, or servers/<id>.json. */
export const pendingKey = (r: SkillRow | AddedRow | ManifestRow | ServerRow) =>
  r.kind === "server" ? `servers/${r.id}.json` : r.kind === "added" ? `${r.plugin}/${r.to}` : r.kind === "manifest" ? `${r.plugin}/plugin.json` : `${r.plugin}/${r.part}`

/** What needs review, and the commands that read it and apply it by name (`upgrade` takes plugin and server names). */
export const reviewHint = (rows: ReadonlyArray<SkillRow | AddedRow | ManifestRow | ServerRow>, { read = true, listed = false } = {}) => {
  const names = [...new Set(rows.map((r) => (r.kind === "server" ? r.id : r.plugin)))]
  const keys = rows.map(pendingKey)
  const shown = keys.length > 4 ? `${keys.slice(0, 4).join(", ")} and ${keys.length - 4} more` : keys.join(", ")
  const lead = listed ? (read ? "Read what needs review (listed above): `tbx upgrade --preview --diff`; then apply" : "Apply") : `Needs review: ${shown}. ${read ? "Read it: `tbx upgrade --preview --diff`; then apply" : "Apply"}`
  return `${lead} what you approve, by plugin or server name: \`tbx upgrade --reviewed ${names.join(" ")}\`.`
}

const catalogNote = (r: CatalogRow) => {
  if (r.state === "no-entry") return "not in the catalog"
  if (r.state === "no-commit") return "the entry has no listing (upstream.json) and no review with a commit"
  if (r.state === "no-base") return `commit ${r.reviewed} is not in the source cache`
  if (r.state === "unknown") return "cannot tell: git could not compare the commits"
  const drift = r.reviewDrift?.length ? `; ${r.reviewDrift.length} read ${r.reviewDrift.length === 1 ? "part" : "parts"} changed since the review (${nameList(r.reviewDrift)})` : ""
  if (r.state === "current") return `entry looked at the newest commit${drift}`
  if (r.state === "unchanged") return `newer commit, no file changed${r.scope ? ` in ${r.scope}/` : ""}${drift}`
  const notes: Array<string> = []
  if (r.added?.length) notes.push(`${r.added.length} skills added (${nameList(r.added)})`)
  if (r.removed?.length) notes.push(`${r.removed.length} removed (${nameList(r.removed)})`)
  if (r.changed?.length) notes.push(`${r.changed.length} changed (${nameList(r.changed)})`)
  if (r.license?.length) notes.push(`license file changed (${r.license.join(", ")})`)
  if (r.otherFiles) notes.push(`${r.otherFiles} other files changed`)
  return `${notes.join("; ")}${drift}; the review pass re-reads what matters (\`tbx catalog refresh\`, \`tbx catalog reviewed\`)`
}

const approvalNote = (r: ApprovalRow) =>
  `approved ${r.approved}${r.approvedCommit ? ` at ${r.approvedCommit}` : ""}; ${r.reviewed ? `last read ${r.reviewed}${r.reviewedCommit ? ` at ${r.reviewedCommit}` : ""}` : "never read"}`

const printRows = (rows: ReadonlyArray<Row>) =>
  Effect.gen(function*() {
    const of = <K extends Row["kind"]>(k: K) => rows.filter((r): r is Extract<Row, { kind: K }> => r.kind === k)
    const skills = of("skill")
    for (const r of skills.filter((r) => r.class !== "current")) {
      yield* Console.log(`${CLASS_WORD[r.class]!.padEnd(12)} ${r.plugin}/${r.part}\t${r.source} ${r.commit}${r.upstream === "current" ? "" : `..${r.latest}`}\t${skillNotes(r).join("; ")}`)
    }
    for (const r of of("added")) yield* Console.log(`${CLASS_WORD[r.class]!.padEnd(12)} ${r.plugin}/${r.to}\t${r.source} ${r.latest}\t${addedNote(r)}`)
    for (const r of of("manifest")) yield* Console.log(`${CLASS_WORD[r.class]!.padEnd(12)} ${r.plugin}/plugin.json\t${r.source} ${r.revision}..${r.latest}\t${manifestNote(r)}`)
    for (const r of of("follow")) yield* Console.log(`follows      ${r.plugin}\t${r.source} ${r.path}\t${followNote(r)}`)
    for (const r of of("server").filter((r) => r.state !== "current")) {
      yield* Console.log(`${CLASS_WORD[r.class === "unknown" ? "current" : r.class]!.padEnd(12)} servers/${r.id}.json\t${r.package}@${r.pinned}\t${serverNote(r)}`)
    }
    for (const r of of("source")) yield* Console.log(`not fetched  ${r.source}\trun \`tbx update\``)
    for (const r of of("adapter").filter((r) => r.state !== "current")) {
      const note = r.state === "newer" ? `newer installer: ${r.latest}; re-read it and update the adapter` : r.state === "current" ? "installer unchanged" : "npm not checked"
      yield* Console.log(`adapter      ${r.source}\t${r.package}@${r.readVersion}\t${note}`)
    }
  })

/** Catalog notes for the review pass, after the upgrade summary: an upgrade never needs them. */
const printCuration = (rows: ReadonlyArray<Row>) =>
  Effect.gen(function*() {
    const catalog = rows.filter((r): r is CatalogRow => r.kind === "catalog" && (r.state !== "current" || !!r.reviewDrift?.length))
    const approvals = rows.filter((r): r is ApprovalRow => r.kind === "approval")
    if (!catalog.length && !approvals.length) return
    yield* Console.log(`\n${CURATION}:`)
    for (const r of catalog) yield* Console.log(`catalog      ${r.source}\t${r.reviewed ?? ""}${r.latest && r.state !== "current" ? `..${r.latest}` : ""}\t${catalogNote(r)}`)
    if (approvals.length) yield* Console.log("Approved without reading (an upgrade moved the approval; the review pass reads them and records it with `tbx catalog reviewed` and `tbx catalog allow`):")
    for (const r of approvals) yield* Console.log(`  ${r.source}:${r.path}\t${approvalNote(r)}`)
  })

const CURATION = "For the catalog review pass (upgrades do not need it)"
const APPLY_READY = "Apply what is ready: `tbx upgrade` (it asks first; `--yes` once the user approved)."

/** The outcome and the next commands. `details` adds the pointer to `tbx outdated` and the catalog notes `update` would otherwise hide. */
export const summary = (rows: ReadonlyArray<Row>, details = true) => {
  const pending = rows.filter((r): r is SkillRow | AddedRow | ManifestRow | ServerRow => r.kind === "skill" || r.kind === "server" || r.kind === "added" || r.kind === "manifest")
  const toReview = pending.filter((r) => r.class === "review")
  const ready = pending.filter((r) => r.class === "ready").length, review = toReview.length
  const parts = ([[ready, "ready"], [review, review === 1 ? "needs review" : "need review"]] as const).filter(([n]) => n)
  const out = [parts.length ? `Upgradable: ${parts.map(([n, w]) => `${n} ${w}`).join(", ")}.${details ? " Details: `tbx outdated`." : ""}` : "The collection is up to date with upstream."]
  if (ready) out.push(APPLY_READY)
  if (review) out.push(reviewHint(toReview))
  const adapters = rows.filter((r) => r.kind === "adapter" && r.state === "newer")
  if (adapters.length) out.push(`Vendor installers changed: ${adapters.map((r) => (r as { package: string }).package).join(", ")}; re-read them and update the adapters.`)
  if (details) {
    const stale = rows.filter((r) => r.kind === "catalog" && r.state === "newer").length
    const unread = rows.filter((r) => r.kind === "approval").length
    const notes = [stale && `${stale} ${stale === 1 ? "entry" : "entries"} older than upstream`, unread && `${unread} ${unread === 1 ? "part" : "parts"} approved without reading`].filter(Boolean)
    if (notes.length) out.push(`${CURATION}: ${notes.join(", ")} (\`tbx outdated\`).`)
  }
  return out.join("\n")
}

export const outdated = Command.make(
  "outdated",
  { json, store },
  Effect.fn("outdated")(function*({ json }) {
    const rows = yield* outdatedRows()
    if (json) {
      yield* Console.log(JSON.stringify(rows, null, 2))
      return
    }
    yield* printRows(rows)
    yield* Console.log(summary(rows, false))
    yield* printCuration(rows)
  }, perCollection({ writable: true }))
).pipe(Command.withDescription("What changed upstream since each import, from the source cache (no network)"))
