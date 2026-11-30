// `tbx catalog`: the query over every listed collection's catalog, and the commands that write it
// (docs/design/catalog-listing.md): add, refresh, reviewed, allow, deny, tried.
import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { loadAdapter, vendorLines } from "../acquisition/adapter.ts"
import { cacheDir, cachedSource } from "../acquisition/cache.ts"
import { objectId, originIs, resolveCommit } from "../acquisition/git.ts"
import type { Write } from "../curation/settle.ts"
import { applyWrites } from "../curation/settle.ts"
import {
  acceptPublisher, approve, CatalogRefused, commitIn, deny, entryIn, entryWrite, expand, kindOf, observe, partsAt, recordReviews, sameFacts, takenFrom, today, upstreamWrite
} from "../curation/catalog.ts"
import type { Depth } from "../curation/gate.ts"
import type { PartFreshness } from "../curation/freshness.ts"
import { changedSince, freshnessOf } from "../curation/freshness.ts"
import { depthOf, partsOf } from "../curation/gate.ts"
import { probe, sourceIdFor } from "../curation/import-url.ts"
import type { CatalogEntry, CatalogRecord } from "../store/catalog-schema.ts"
import { SERVER_PART } from "../store/catalog-schema.ts"
import { lastSegment } from "../store/recipe.ts"
import { collectionNames } from "../store/names.ts"
import { ID_RE } from "../store/schema.ts"
import type { StoreApi } from "../store/store.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { inFlag, json, store, targetCollection, withCollection } from "./shared.ts"

const refuse = (reason: string) => new CatalogRefused({ reason })
const short = (sha: string | undefined) => (sha ? sha.replace(/^(\w+:)?(.{7}).*$/, "$1$2") : "")
const DEPTHS: ReadonlyArray<Depth> = ["listed", "read", "tried"]
const labelOf = (m: StoreApi) => (m.followed ? Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url }) : m.root)

// ---------- the query ----------

/** What a part line says about upstream: only changes (the doubts are in --json). */
const freshNote = (f: PartFreshness) => {
  const moved = (v: PartFreshness["listed"] | undefined) => v === "changed" || v === "removed"
  return moved(f.review) ? `  (${f.review} upstream since review)` : moved(f.listed) ? `  (${f.listed} upstream since listed)` : ""
}

interface PartRow {
  readonly path: string
  readonly depth: Depth
  readonly decision: "pending" | "allow" | "deny"
  readonly basis?: string
  readonly input?: string
  readonly summary?: string
  readonly flags: ReadonlyArray<string>
  readonly check?: { readonly errors: number; readonly warnings: number }
  readonly taken: ReadonlyArray<string>
  readonly freshness: PartFreshness
}
interface EntryRow {
  readonly collection: string
  readonly followed: boolean
  readonly id: string
  readonly title: string
  readonly kind: CatalogEntry["kind"]
  readonly categories: ReadonlyArray<string>
  readonly license?: string
  readonly maintainer?: string
  readonly access?: string
  readonly note?: string
  readonly denied: boolean
  readonly parts: ReadonlyArray<PartRow>
  readonly review?: string
}

const entryRows = Effect.fnUntraced(function*(m: StoreApi, id: string, r: CatalogRecord) {
  const e = r.entry
  const taken = yield* takenFrom(m, id)
  const fresh = yield* freshnessOf(m, r)
  const parts = partsOf(r).map((path): PartRow => {
    const p = e.parts[path]
    const d = p?.decision
    const up = r.upstream?.parts[path]
    return {
      path,
      depth: depthOf(e, path),
      decision: e.decision ? "deny" : d?.state ?? "pending",
      ...(d?.basis && { basis: d.basis }),
      ...(d?.input && { input: d.input }),
      ...(p?.summary && { summary: p.summary }),
      flags: p?.flags ?? [],
      ...(up && { check: up.check }),
      taken: [
        ...taken.parts.filter((t) => t.path === path).map((t) => `${t.plugin}${lastSegment(t.local) === lastSegment(path) ? "" : ` as ${lastSegment(t.local)}`}`),
        ...(path === SERVER_PART && taken.server ? [taken.server] : [])
      ],
      freshness: fresh.get(path) ?? { listed: "unknown" }
    }
  })
  return {
    collection: labelOf(m),
    followed: m.followed,
    id,
    title: e.title,
    kind: e.kind,
    categories: e.categories,
    ...(e.license && { license: e.license }),
    ...(e.maintainer && { maintainer: e.maintainer }),
    ...(e.access && { access: e.access }),
    ...(e.listed.note && { note: e.listed.note }),
    denied: e.decision?.state === "deny",
    parts,
    ...(r.review && { review: r.review })
  } satisfies EntryRow
})

const optional = (name: string, description: string) => Flag.String(name).pipe(Flag.withDescription(description), Flag.optional)
const has = <A>(o: Option.Option<A>, test: (a: A) => boolean) => Option.isNone(o) || test(o.value)

const query = {
  words: Argument.String("words").pipe(Argument.withDescription("Words that every entry shown contains (titles, ids, paths, summaries, notes, review.md)"), Argument.variadic()),
  category: optional("category", "Entries in this category"),
  depth: Flag.Literals("depth", ["listed", "read", "tried"]).pipe(Flag.withDescription("Parts at this depth"), Flag.optional),
  minDepth: Flag.Literals("min-depth", ["listed", "read", "tried"]).pipe(Flag.withDescription("Parts at this depth or deeper"), Flag.optional),
  decision: Flag.Literals("decision", ["pending", "allow", "deny"]).pipe(Flag.withDescription("Parts with this decision"), Flag.optional),
  basis: Flag.Literals("basis", ["review", "upgrade"]).pipe(Flag.withDescription("Allowed parts on this basis (upgrade: approved without reading)"), Flag.optional),
  kind: Flag.Literals("kind", ["skills", "plugin", "collection", "mcp-server", "tool"]).pipe(Flag.withDescription("Entries of this kind"), Flag.optional),
  license: optional("license", "Entries with this license"),
  maintainer: optional("maintainer", "Entries whose maintainer contains this"),
  flag: Flag.Literals("flag", ["scripts", "network", "paid-api", "writes-outside-project", "credentials", "unpinned-dependency"]).pipe(Flag.withDescription("Parts with this risk flag"), Flag.optional),
  check: Flag.Literals("check", ["pass", "fail"]).pipe(Flag.withDescription("Parts whose package check (in upstream.json) passes or fails"), Flag.optional),
  changedSince: Flag.Literals("changed-since", ["listed", "review"]).pipe(Flag.withDescription("Parts that changed upstream (in the source cache; `tbx update` fetches) since the listing or since their review"), Flag.optional),
  taken: Flag.Boolean("taken").pipe(Flag.withDescription("Parts the collection takes (a recipe or its server)"), Flag.withDefault(false)),
  notTaken: Flag.Boolean("not-taken").pipe(Flag.withDescription("Parts it does not take"), Flag.withDefault(false)),
  collection: optional("collection", "Entries of this listed collection (its folder, folder name or URL)"),
  parts: Flag.Boolean("parts").pipe(Flag.withDescription("One row per matching part"), Flag.withDefault(false)),
  full: Flag.Boolean("full").pipe(Flag.withDescription("Whole entries: parts, summaries and review.md"), Flag.withDefault(false)),
  overlaps: Flag.Boolean("overlaps").pipe(Flag.withDescription("The overlap comparisons instead of entries"), Flag.withDefault(false)),
  json,
  store
}

const runQuery = Effect.fnUntraced(function*(q: { readonly [K in keyof typeof query]: (typeof query)[K] extends Flag.Flag<infer A> ? A : (typeof query)[K] extends Argument.Argument<infer A> ? A : never }) {
  const u = yield* Store
  const terms = q.words.map((w) => w.toLowerCase())
  const matches = (text: string) => terms.every((t) => text.toLowerCase().includes(t))

  if (q.overlaps) {
    const out: Array<{ collection: string; job: string; title: string; parts: ReadonlyArray<string>; others: ReadonlyArray<string>; note?: string }> = []
    for (const m of u.members) {
      for (const [job, o] of (yield* m.catalog).overlaps) {
        const row = { collection: labelOf(m), job, title: o.title, parts: o.parts, others: o.others ?? [], ...(o.note && { note: o.note }) }
        if (matches(JSON.stringify(row))) out.push(row)
      }
    }
    if (q.json) return yield* Console.log(JSON.stringify({ schema: 1, rows: out }, null, 2))
    if (!out.length) return yield* Console.log(`No overlap matches${q.words.length ? `: ${q.words.join(" ")}` : ""}.`)
    for (const o of out) yield* Console.log(`${o.title} (${o.job})\n    ${[...o.parts, ...o.others].join(", ")}${o.note ? `\n    ${o.note}` : ""}`)
    return
  }

  const partOk = (p: PartRow) =>
    has(q.depth, (d) => p.depth === d) &&
    has(q.minDepth, (d) => DEPTHS.indexOf(p.depth) >= DEPTHS.indexOf(d)) &&
    has(q.decision, (d) => p.decision === d) &&
    has(q.basis, (b) => p.decision === "allow" && p.basis === b) &&
    has(q.flag, (f) => p.flags.includes(f)) &&
    has(q.check, (c) => p.check !== undefined && (c === "pass") === (p.check.errors === 0)) &&
    has(q.changedSince, (c) => changedSince(p.freshness, c)) &&
    (!q.taken || p.taken.length > 0) &&
    (!q.notTaken || p.taken.length === 0)
  const partFiltered = Option.isSome(q.depth) || Option.isSome(q.minDepth) || Option.isSome(q.decision) || Option.isSome(q.basis) || Option.isSome(q.flag) || Option.isSome(q.check) || Option.isSome(q.changedSince) || q.taken || q.notTaken

  const rows: Array<EntryRow> = []
  let total = 0
  for (const m of u.members) {
    if (Option.isSome(q.collection) && ![m.root, m.root.split("/").at(-1), labelOf(m)].includes(q.collection.value)) continue
    for (const [id, r] of [...(yield* m.catalog).entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
      total++
      const row = yield* entryRows(m, id, r)
      if (!has(q.category, (c) => row.categories.includes(c)) || !has(q.kind, (k) => row.kind === k) || !has(q.license, (l) => row.license === l)) continue
      if (!has(q.maintainer, (t) => (row.maintainer ?? "").toLowerCase().includes(t.toLowerCase()))) continue
      const parts = row.parts.filter(partOk)
      if (partFiltered && !parts.length) continue
      if (!matches([row.id, row.title, row.note ?? "", row.review ?? "", ...row.parts.flatMap((p) => [p.path, p.summary ?? ""])].join("\n"))) continue
      rows.push({ ...row, parts: partFiltered ? parts : row.parts })
    }
  }

  if (q.json) {
    const strip = ({ review: _, ...r }: EntryRow) => r
    const out = q.parts
      ? rows.flatMap((r) => r.parts.map((p) => ({ collection: r.collection, id: r.id, categories: r.categories, license: r.license ?? null, maintainer: r.maintainer ?? null, ...p })))
      : rows.map(strip)
    return yield* Console.log(JSON.stringify({ schema: 1, rows: out }, null, 2))
  }
  if (!rows.length) return yield* Console.log(`No catalog entry matches${q.words.length ? `: ${q.words.join(" ")}` : ""}.`)
  const qualified = (r: EntryRow) => (r.followed ? `${r.collection.split("/").at(-1)}:${r.id}` : r.id)
  const partLine = (p: PartRow) =>
    `${p.path}  ${p.depth}  ${p.decision}${p.basis === "upgrade" ? " (approved without reading)" : ""}${p.taken.length ? `  in ${p.taken.join(", ")}` : ""}${p.check && p.check.errors ? `  check: ${p.check.errors} error(s)` : ""}${freshNote(p.freshness)}${q.full && p.summary ? `\n        ${p.summary}` : ""}${q.full && p.flags.length ? `\n        flags: ${p.flags.join(", ")}` : ""}`
  for (const r of rows) {
    if (q.parts) {
      for (const p of r.parts) yield* Console.log(`${qualified(r)}:${partLine(p)}`)
      continue
    }
    const counts = DEPTHS.map((d) => [d, r.parts.filter((p) => p.depth === d).length] as const).filter(([, n]) => n).map(([d, n]) => `${n} ${d}`).join(", ")
    const allowed = r.parts.filter((p) => p.decision === "allow").length
    yield* Console.log(`${qualified(r)}  ${r.title}  [${r.kind}; ${r.categories.join(", ") || "no category"}]  ${counts}${r.denied ? "; denied" : allowed ? `; ${allowed} allowed` : ""}`)
    if (r.note) yield* Console.log(`    ${r.note}`)
    if (q.full || partFiltered) for (const p of r.parts) yield* Console.log(`    ${partLine(p)}`)
    if (q.full && r.review) yield* Console.log(`\n${r.review.trimEnd()}\n`)
  }
  yield* Console.log(`\n${rows.length} of ${total} entries${q.words.length ? ` match "${q.words.join(" ")}"` : ""}.${q.full ? "" : " Parts and reviews: add --full."}`)
})

// ---------- the writing commands ----------

const write = Effect.fnUntraced(function*(m: StoreApi, writes: ReadonlyArray<Write>) {
  yield* applyWrites(m.root, writes)
})

/** Where the content of an entry is read: its source cache, at the head or `--at`; undefined for an entry with nothing to fetch. */
const cacheOf = Effect.fnUntraced(function*(m: StoreApi, e: CatalogEntry, at: Option.Option<string>) {
  if (!("git" in e.locator) && !("api" in e.locator)) {
    if (Option.isSome(at)) return yield* refuse(`${e.id} has nothing tbx can fetch: --at does not apply`)
    return undefined
  }
  const src = (yield* m.sources)[e.id]
  if (!src) return yield* refuse(`${e.id} has nothing tbx can fetch`)
  const cached = yield* cachedSource(e.id, src)
  if (Option.isNone(cached)) return yield* refuse(`${e.id} is not in the source cache: run \`tbx update\``)
  const commit = Option.isSome(at) ? yield* commitIn(cached.value.repo, at.value) : cached.value.head
  return { repo: cached.value.repo, commit }
})

const add = Command.make(
  "add",
  {
    url: Argument.String("git-url").pipe(Argument.withDescription("The repository (or --api for a paid source)"), Argument.optional),
    api: optional("api", "A vendor adapter, for a paid source without a repository (with --id)"),
    license: optional("license", "The terms, as you conclude them (default: what tbx detects; proprietary with --api)"),
    path: optional("path", "Only this folder of the repository (the entry's scope)"),
    category: Flag.String("category").pipe(Flag.withDescription("A category slug from catalog/categories.json")),
    note: optional("note", "Why it is listed"),
    title: optional("title", "The entry's title (default: its id)"),
    id: optional("id", "The entry and source id (default: from the URL)"),
    ref: optional("ref", "The branch to follow (default: the repository's default)"),
    kind: Flag.Literals("kind", ["skills", "plugin", "collection"]).pipe(Flag.withDescription("Default: from what the scope holds"), Flag.optional),
    access: Flag.Literals("access", ["public", "premium", "private"]).pipe(Flag.withDescription("Who can fetch it (default public)"), Flag.optional),
    in: inFlag,
    store
  },
  Effect.fn("catalog add")(function*(a) {
    const u = yield* Store
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const m = yield* targetCollection(a.in)
    const catalog = yield* m.catalog
    if (!(a.category in catalog.categories)) return yield* refuse(`unknown category ${a.category}: add it to catalog/categories.json in ${m.root} first`)
    if (Option.isSome(a.url) === Option.isSome(a.api)) return yield* refuse("usage: tbx catalog add <git-url> --category <id> [...], or tbx catalog add --api <adapter> --id <id> --category <id> [...]")
    const unique = Effect.fnUntraced(function*(id: string) {
      if (!ID_RE.test(id)) return yield* refuse(`invalid id ${id}: lowercase letters, digits, dots, hyphens or underscores, starting with a letter or digit`)
      for (const other of u.members.filter((x) => !x.followed)) {
        if ((yield* other.catalog).entries.has(id)) return yield* refuse(`${id} is already in the catalog of ${other.root}`)
      }
      if ((yield* collectionNames).includes(id)) yield* Console.error(`warning: ${id} is also a collection name; \`tbx import ${id}\` imports from this source, not the collection`)
    })

    // A paid source: no repository to observe until a token fetches a snapshot.
    if (Option.isSome(a.api)) {
      if (Option.isNone(a.id)) return yield* refuse("--api needs --id: the entry and source id")
      const id = a.id.value
      yield* unique(id)
      const { adapter } = yield* loadAdapter(a.api.value, collectionRoot(m))
      const entry: CatalogEntry = {
        id,
        title: Option.getOrElse(a.title, () => id),
        kind: Option.getOrElse(a.kind, () => "collection" as const),
        locator: { api: a.api.value },
        ...(Option.isSome(a.access) && a.access.value !== "premium" ? { access: a.access.value } : { access: "premium" as const }),
        license: Option.getOrElse(a.license, () => "proprietary"),
        categories: [a.category],
        listed: { date: yield* today, ...(Option.isSome(a.note) && { note: a.note.value }) },
        parts: {}
      }
      yield* write(m, [entryWrite(entry)])
      yield* Console.log(`Listed paid source ${id} (adapter ${a.api.value}) in ${m.root}. Wrote catalog/${id}/entry.json; nothing is approved.`)
      for (const l of vendorLines(adapter)) yield* Console.log(l)
      yield* Console.log(`Next: \`tbx source token ${id}\`, \`tbx source fetch ${id}\`, \`tbx catalog refresh ${id}\`; read what you want, then \`tbx catalog reviewed ${id} <path>...\` and \`tbx catalog allow ${id} <path>...\`.`)
      return
    }
    const scope = Option.map(a.path, (p) => p.replace(/^\/+|\/+$/g, "")).pipe(Option.filter((p) => p.length > 0))
    if (Option.isSome(scope) && scope.value.split("/").some((x) => x === ".." || x === ".")) return yield* refuse(`invalid --path ${scope.value}`)

    // Fetch first (the network step); the probe becomes the source's cache.
    const p = yield* probe(Option.getOrThrow(a.url), true)
    const url = p.url
    if (p.collection) return yield* refuse(`${url} is a collection: follow it (\`tbx collection add\`) or copy it (\`tbx import\`), not a catalog entry`)
    const label = Option.isSome(a.id) ? { id: a.id.value, known: false } : sourceIdFor(url, yield* m.sources)
    if (typeof label === "string") return yield* refuse(`${label}; or pass --id`)
    const id = label.id
    yield* unique(id)
    const within = (a: string | undefined, b: string | undefined) => !a || !b || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
    for (const [other, r] of catalog.entries) {
      const l = r.entry.locator
      if ("git" in l && l.git === url && within(l.scope, Option.getOrUndefined(scope))) return yield* refuse(`${url}${Option.getOrElse(Option.map(scope, (x) => ` ${x}`), () => "")} overlaps entry ${other}${l.scope ? ` (scope ${l.scope})` : ""}; one folder is listed once`)
    }
    const cache = path.join(yield* cacheDir, `${id}.git`)
    if ((yield* fs.exists(cache)) && !(yield* originIs(cache, url).pipe(Effect.orElseSucceed(() => false)))) yield* fs.remove(cache, { recursive: true })
    if (!(yield* fs.exists(cache))) yield* fs.rename(p.repo, cache)
    let head = p.head
    if (Option.isSome(a.ref)) {
      const c = yield* resolveCommit(cache, a.ref.value)
      if (Option.isNone(c)) return yield* refuse(`no branch ${a.ref.value} in ${url}`)
      head = c.value
    }

    const upstream = yield* observe(cache, head, Option.getOrUndefined(scope), true)
    if (Option.isSome(scope) && Option.isNone(yield* objectId(cache, head, scope.value))) return yield* refuse(`${url} has no ${scope.value} at ${head.slice(0, 7)}`)
    const date = yield* today
    const entry: CatalogEntry = {
      id,
      title: Option.getOrElse(a.title, () => id),
      kind: Option.getOrElse(a.kind, () => kindOf(upstream, Option.getOrUndefined(scope))),
      locator: { git: url, ...(Option.isSome(a.ref) && { ref: a.ref.value }), ...(Option.isSome(scope) && { scope: scope.value }) },
      ...(Option.isSome(a.access) && a.access.value !== "public" && { access: a.access.value }),
      ...(Option.isSome(a.license) ? { license: a.license.value } : upstream.license?.spdx ? { license: upstream.license.spdx } : {}),
      categories: [a.category],
      listed: { date, ...(Option.isSome(a.note) && { note: a.note.value }) },
      parts: {}
    }
    const writes: Array<Write> = [entryWrite(entry), upstreamWrite(id, upstream)]
    yield* write(m, writes)
    const n = Object.keys(upstream.parts).length
    yield* Console.log(`Listed ${id} (${entry.kind}) in ${m.root}: ${n} part(s) at ${head.slice(0, 7)}${upstream.license?.spdx ? `, ${upstream.license.spdx}` : ", license not recognized"}.`)
    yield* Console.log(`Wrote ${writes.map((w) => w.path).join(", ")}. Nothing is approved: read what you want, write catalog/${id}/review.md, then \`tbx catalog reviewed ${id} <path>...\` and \`tbx catalog allow ${id} <path>...\`.`)
  }, withCollection)
).pipe(Command.withDescription("List a source in the catalog: a git repository (fetched; what tbx observes goes to upstream.json) or, with --api, a paid source; approves nothing. The entry is the source recipes take parts from"))

const refresh = Command.make(
  "refresh",
  { id: Argument.String("id"), offline: Flag.Boolean("offline").pipe(Flag.withDescription("Use only the source cache; download no file contents"), Flag.withDefault(false)), store },
  Effect.fn("catalog refresh")(function*({ id, offline }) {
    const { member, record } = yield* entryIn(yield* Store, id)
    const at = yield* cacheOf(member, record.entry, Option.none())
    if (!at) return yield* refuse(`${id} has nothing tbx can fetch: no upstream.json`)
    const upstream = yield* observe(at.repo, at.commit, "git" in record.entry.locator ? record.entry.locator.scope : undefined, !offline)
    if (sameFacts(record.upstream, upstream)) return yield* Console.log(`${id}: unchanged at ${at.commit.slice(0, 7)}; nothing written.`)
    yield* write(member, [upstreamWrite(id, upstream)])
    const before = new Set(Object.keys(record.upstream?.parts ?? {})), after = Object.keys(upstream.parts)
    const added = after.filter((p) => !before.has(p)), removed = [...before].filter((p) => !(p in upstream.parts))
    const changed = after.filter((p) => before.has(p) && record.upstream!.parts[p]!.input !== upstream.parts[p]!.input)
    const what = ([[added, "added"], [removed, "removed"], [changed, "changed"]] as const).filter(([l]) => l.length).map(([l, w]) => `${l.length} ${w} (${l.join(", ")})`)
    yield* Console.log(`${id}: observed at ${at.commit.slice(0, 7)}; ${what.join("; ") || "facts changed"}. Wrote catalog/${id}/upstream.json.`)
  }, withCollection)
).pipe(Command.withDescription("Record what tbx observes of a source now (upstream.json), from the source cache (`tbx update` fetches it)"))

const reviewed = Command.make(
  "reviewed",
  {
    id: Argument.String("id"),
    paths: Argument.String("path").pipe(Argument.withDescription("Parts read (a plugin folder: each of its parts; `server` for a server; `.` for a tool)"), Argument.variadic({ min: 1 })),
    at: optional("at", "The commit that was read (default: the cached head)"),
    store
  },
  Effect.fn("catalog reviewed")(function*({ id, paths, at }) {
    const { member, record } = yield* entryIn(yield* Store, id)
    const cache = yield* cacheOf(member, record.entry, at)
    const parts = yield* partsAt(member, record, paths, cache && { repo: cache.repo, commit: cache.commit })
    const missing = parts.filter((p) => cache && p.input === undefined)
    if (missing.length) return yield* refuse(`not at ${cache!.commit.slice(0, 7)}: ${missing.map((p) => p.path).join(", ")}`)
    const entry = recordReviews(record.entry, parts, cache?.commit, yield* today)
    yield* write(member, [entryWrite(entry)])
    for (const p of parts) yield* Console.log(`${id}:${p.path}: read${cache ? ` at ${cache.commit.slice(0, 7)}` : ""}${p.input ? ` (${short(p.input)})` : ""}`)
    yield* Console.log(`Wrote catalog/${id}/entry.json. The prose goes in catalog/${id}/review.md; approve with \`tbx catalog allow ${id} ${paths.join(" ")}\`.`)
  }, withCollection)
).pipe(Command.withDescription("Record that parts were read, at their inputs (the review itself goes in review.md)"))

const allow = Command.make(
  "allow",
  {
    id: Argument.String("id"),
    paths: Argument.String("path").pipe(Argument.withDescription("Parts to approve (a plugin folder: each reviewed part in it)"), Argument.variadic()),
    publisher: Flag.Boolean("publisher").pipe(Flag.withDescription("Accept a copied collection's approvals of these parts"), Flag.withDefault(false)),
    all: Flag.Boolean("all").pipe(Flag.withDescription("With --publisher: every part the publisher approved"), Flag.withDefault(false)),
    store
  },
  Effect.fn("catalog allow")(function*({ id, paths, publisher, all }) {
    const { member, record } = yield* entryIn(yield* Store, id)
    const e = record.entry
    if (e.decision?.state === "deny") return yield* refuse(`${id} is denied as a whole; edit catalog/${id}/entry.json to lift it`)
    if (all && !publisher) return yield* refuse("--all goes with --publisher")
    if (!paths.length && !all) return yield* refuse(`name the parts to approve: tbx catalog allow ${id} <path>...`)
    const known = partsOf(record)
    const named = all ? known.filter((p) => e.parts[p]?.decision?.publisher?.state === "allow") : paths.flatMap((p) => expand(known, p))
    const unknown = paths.filter((p) => !expand(known, p).length)
    if (unknown.length) return yield* refuse(`${id} has no part ${unknown.join(", ")} (see \`tbx catalog ${id} --full\`)`)
    const next = (publisher ? acceptPublisher : approve)(e, [...new Set(named)], yield* today)
    if (typeof next === "string") return yield* refuse(next)
    yield* write(member, [entryWrite(next)])
    for (const p of [...new Set(named)]) yield* Console.log(`${id}:${p}: allow at ${short(next.parts[p]!.decision!.input) || "(no input)"}`)
    yield* Console.log(`Wrote catalog/${id}/entry.json.`)
  }, withCollection)
).pipe(Command.withDescription("Approve parts at the input that was reviewed: what `tbx import`, builds and project servers may take"))

const denyCommand = Command.make(
  "deny",
  { id: Argument.String("id"), paths: Argument.String("path").pipe(Argument.withDescription("Parts to deny (none: the whole entry)"), Argument.variadic()), store },
  Effect.fn("catalog deny")(function*({ id, paths }) {
    const { member, record } = yield* entryIn(yield* Store, id)
    const known = partsOf(record)
    const named = [...new Set(paths.flatMap((p) => expand(known, p)))]
    const unknown = paths.filter((p) => !expand(known, p).length)
    if (unknown.length) return yield* refuse(`${id} has no part ${unknown.join(", ")}`)
    // A denied part is never in use: drop it first.
    const taken = yield* takenFrom(member, id)
    const inUse = [
      ...taken.parts.filter((t) => !paths.length || named.includes(t.path)).map((t) => `${t.path}: in ${t.plugin} (\`tbx drop ${t.plugin} ${lastSegment(t.local)}\`)`),
      ...(taken.server && (!paths.length || named.includes(SERVER_PART)) ? [`${SERVER_PART}: ${taken.server} (remove it; projects: \`tbx mcp remove ${id}\`)`] : [])
    ]
    if (inUse.length) return yield* refuse(`nothing denied: the collection takes these parts; drop them first\n  ${inUse.join("\n  ")}`)
    yield* write(member, [entryWrite(deny(record.entry, named, yield* today))])
    yield* Console.log(`${paths.length ? named.map((p) => `${id}:${p}`).join(", ") : id}: denied. Wrote catalog/${id}/entry.json.`)
  }, withCollection)
).pipe(Command.withDescription("Deny parts, or a whole entry: nothing denied can be imported (refused while the collection takes it)"))

const tried = Command.make(
  "tried",
  {
    id: Argument.String("id"),
    paths: Argument.String("path").pipe(Argument.variadic({ min: 1 })),
    harness: Flag.String("harness").pipe(Flag.withDescription("Where it was tried, such as claude-code")),
    store
  },
  Effect.fn("catalog tried")(function*({ id, paths, harness }) {
    const { member, record } = yield* entryIn(yield* Store, id)
    const known = partsOf(record)
    const named = [...new Set(paths.flatMap((p) => expand(known, p)))]
    const unknown = paths.filter((p) => !expand(known, p).length)
    if (unknown.length) return yield* refuse(`${id} has no part ${unknown.join(", ")}`)
    const unread = named.filter((p) => depthOf(record.entry, p) === "listed")
    if (unread.length) return yield* refuse(`not reviewed yet: ${unread.join(", ")} (a trial counts on a part that was read)`)
    const commit = named.map((p) => record.entry.parts[p]?.decision?.commit ?? record.entry.parts[p]?.review?.commit).find(Boolean)
    const trial = { date: yield* today, parts: named, ...(commit && { commit }), harness }
    yield* write(member, [entryWrite({ ...record.entry, trials: [...(record.entry.trials ?? []), trial] })])
    yield* Console.log(`${id}: trial recorded for ${named.join(", ")} (${harness}). Observations go in catalog/${id}/review.md, under ## Trials.`)
  }, withCollection)
).pipe(Command.withDescription("Record a dated trial of parts that were read"))

export const catalog = Command.make("catalog", query, Effect.fn("catalog")(function*(q) {
  yield* runQuery(q)
}, withCollection)).pipe(
  Command.withDescription("Query the catalog (sources, their parts, depth and decisions; what the collection takes), and record listings, reviews and decisions"),
  Command.withSubcommands([add, refresh, reviewed, allow, denyCommand, tried])
)
