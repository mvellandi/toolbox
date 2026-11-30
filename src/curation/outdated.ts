// What `outdated` reports, from the source cache only (no network). Every change is classified
// with fixed rules, so that only some need reading:
//   ready    a text-only change of a skill (or a newer commit that leaves it as it is), or a newer
//            server version
//   review   new code in a skill (a non-Markdown file), a license file, an upstream description that
//            the recipe replaces (or one that cannot be read from the cache), or an imported version
//            that is no longer in the cache
//   kept     removed upstream; nothing to apply
import { Clock, Effect, Option } from "effect"
import { loadAdapter } from "../acquisition/adapter.ts"
import { cachedSource, readNpmCache } from "../acquisition/cache.ts"
import type { NpmCache } from "../acquisition/cache.ts"
import { readFolder } from "../acquisition/folder.ts"
import { changedPaths, fileAt, listFiles, objectExists, objectId, resolveCommit } from "../acquisition/git.ts"
import { inspect, pluginDescription, pluginParts } from "../packages/inspect.ts"
import type { PluginRecipe } from "../store/recipe.ts"
import type { UpstreamPart } from "../store/schema.ts"
import { frontmatter } from "../store/frontmatter.ts"
import { collectionRoot, Store } from "../store/store.ts"
import type { PartFreshness } from "./freshness.ts"
import { changedSince, freshnessOf } from "./freshness.ts"
import type { CatalogRecord } from "../store/catalog-schema.ts"

const short = (sha: string) => sha.slice(0, 7)
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1)
const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".")
const LICENSE_RE = /(^|\/)(LICEN[CS]E|COPYING|NOTICE)([.-][^/]*)?$/i

export type Class = "ready" | "review" | "kept" | "current"

export interface SkillRow {
  readonly kind: "skill"
  readonly plugin: string
  readonly part: string
  readonly source: string
  readonly commit: string
  readonly latest: string
  readonly upstream: "current" | "no-base" | "removed" | "unchanged" | "changed"
  readonly adaptStale?: ReadonlyArray<string>
  /** Recipe keys (descriptions, summaries) whose upstream description could not be read from the cache. */
  readonly adaptUnreadable?: ReadonlyArray<string>
  readonly codeChanged?: ReadonlyArray<string>
  readonly licenseChanged?: ReadonlyArray<string>
  readonly needsReview: boolean
  readonly class: Class
}
export interface SourceRow { readonly kind: "source"; readonly source: string; readonly state: "not-fetched" }
export interface ServerRow {
  readonly kind: "server"
  readonly id: string
  readonly package: string
  readonly pinned: string
  readonly latest: string | null
  readonly latestAgeDays: number | null
  readonly state: "unknown" | "current" | "newer"
  /** A newer package version is new code: it needs review (decision of 2026-11-27). */
  readonly class: "unknown" | "current" | "ready" | "review"
}
export interface CatalogRow {
  readonly kind: "catalog"
  readonly source: string
  readonly reviewed?: string
  readonly latest?: string
  readonly scope?: string
  readonly state: "no-entry" | "no-commit" | "no-base" | "unknown" | "current" | "unchanged" | "newer"
  readonly added?: ReadonlyArray<string>
  readonly removed?: ReadonlyArray<string>
  readonly changed?: ReadonlyArray<string>
  readonly license?: ReadonlyArray<string>
  readonly otherFiles?: number
  /** Parts read at an input that upstream has since changed or removed (review drift). */
  readonly reviewDrift?: ReadonlyArray<string>
}
export interface AdapterRow {
  readonly kind: "adapter"
  readonly source: string
  readonly package: string
  readonly readVersion: string
  readonly latest: string | null
  readonly state: "unknown" | "current" | "newer"
}
/** A folder or skill added upstream to a plugin that a recipe follows (imported whole). */
export interface AddedRow {
  readonly kind: "added"
  readonly plugin: string
  readonly source: string
  /** The upstream path, and where it would go in the plugin. */
  readonly path: string
  readonly to: string
  readonly latest: string
  readonly class: "review"
}
/** The followed plugin's own description changed upstream. */
export interface ManifestRow {
  readonly kind: "manifest"
  readonly plugin: string
  readonly source: string
  readonly path: string
  readonly revision: string
  readonly latest: string
  readonly from: string | null
  readonly to: string | null
  readonly class: "review"
}
/** A followed plugin that cannot be compared. */
export interface FollowRow {
  readonly kind: "follow"
  readonly plugin: string
  readonly source: string
  readonly path: string
  readonly state: "not-in-cache" | "gone" | "not-a-plugin"
}
/** A part whose approval an upgrade moved past an input nobody read (`basis: upgrade`). */
export interface ApprovalRow {
  readonly kind: "approval"
  readonly source: string
  readonly path: string
  /** When it was last reviewed, and at which commit; absent when never. */
  readonly reviewed?: string
  readonly reviewedCommit?: string
  readonly approved: string
  readonly approvedCommit?: string
}
export type Row = SkillRow | SourceRow | ServerRow | CatalogRow | AdapterRow | AddedRow | ManifestRow | FollowRow | ApprovalRow

const upstreamState = Effect.fnUntraced(function*(repo: string, part: UpstreamPart, head: string) {
  if (part.commit === head) return "current" as const
  if (!(yield* objectExists(repo, `${part.commit}^{commit}`))) return "no-base" as const
  const after = yield* objectId(repo, head, part.path)
  if (Option.isNone(after)) return "removed" as const
  // Trees are content-addressed: the same id means the same files. Needs no file contents.
  const before = yield* objectId(repo, part.commit, part.path)
  return Option.isSome(before) && before.value === after.value ? "unchanged" as const : "changed" as const
})

const upstreamDescription = Effect.fnUntraced(function*(repo: string, part: UpstreamPart, commit: string) {
  const text = yield* fileAt(repo, commit, `${part.path}/SKILL.md`)
  return Option.map(text, (t) => frontmatter(t).description ?? "")
})

const partStatus = Effect.fnUntraced(function*(repo: string, head: string, plugin: string, part: UpstreamPart) {
  const store = yield* Store
  const upstream = yield* upstreamState(repo, part, head)
  const extra: { adaptStale?: Array<string>; adaptUnreadable?: Array<string>; codeChanged?: Array<string>; licenseChanged?: Array<string> } = {}
  if (upstream === "changed") {
    // The recipe replaces this skill's description or summary: a change of purpose upstream would stay hidden.
    const adapt = yield* store.adapt(plugin)
    const keys = (["descriptions", "shorts"] as const).filter((k) => adapt[k][basename(part.local)])
    if (keys.length) {
      const before = yield* upstreamDescription(repo, part, part.commit), after = yield* upstreamDescription(repo, part, head)
      if (Option.isNone(before) || Option.isNone(after)) extra.adaptUnreadable = keys
      else if (before.value !== after.value) extra.adaptStale = keys
    }
    const files = yield* changedPaths(repo, part.commit, head)
    if (Option.isSome(files)) {
      const above = (f: string) => { const d = dirname(f); return d === "." || part.path.startsWith(d + "/") }
      const code = files.value.filter((f) => f.startsWith(part.path + "/") && !/\.md$/i.test(f)).map((f) => f.slice(part.path.length + 1))
      const license = files.value.filter((f) => LICENSE_RE.test(f) && (f.startsWith(part.path + "/") || above(f)))
      if (code.length) extra.codeChanged = code
      if (license.length) extra.licenseChanged = license
    }
  }
  const needsReview = upstream === "no-base" || Boolean(extra.codeChanged || extra.licenseChanged || extra.adaptStale || extra.adaptUnreadable)
  const cls: Class = upstream === "current" ? "current"
    : upstream === "removed" ? "kept"
    : upstream === "unchanged" ? "ready"
    : needsReview ? "review" : "ready"
  return {
    kind: "skill", plugin, part: part.local, source: part.source, commit: short(part.commit), latest: short(head),
    upstream, ...extra, needsReview, class: cls
  } satisfies SkillRow
})

/** The commit an entry was last looked at: its listing (upstream.json), else its newest review. */
const lookedAt = (r: CatalogRecord | undefined) => {
  if (r?.upstream) return r.upstream.observed.commit
  const reviews = Object.values(r?.entry.parts ?? {}).flatMap((p) => (p.review?.commit ? [p.review] : [])).sort((a, b) => (a.date < b.date ? 1 : -1))
  return reviews[0]?.commit
}

/** The catalog describes a source at a commit: what changed upstream since then. */
const catalogFreshness = Effect.fnUntraced(function*(id: string, repo: string, head: string, record: CatalogRecord | undefined) {
  const row = { kind: "catalog" as const, source: id }
  if (!record) return { ...row, state: "no-entry" } satisfies CatalogRow
  const commit = lookedAt(record)
  if (!commit) return { ...row, state: "no-commit" } satisfies CatalogRow
  const entry = { scope: "git" in record.entry.locator ? record.entry.locator.scope : undefined }
  const base = yield* resolveCommit(repo, commit)
  if (Option.isNone(base)) return { ...row, reviewed: short(commit), state: "no-base" } satisfies CatalogRow
  const at = { ...row, reviewed: short(base.value), latest: short(head) }
  if (base.value === head) return { ...at, state: "current" } satisfies CatalogRow
  const scope = entry.scope
  const inScope = (f: string) => !scope || f.startsWith(scope + "/")
  const above = (f: string) => { const d = dirname(f); return d === "." || (scope ?? "").startsWith(d + "/") }
  const skillDirs = (files: ReadonlyArray<string>) => new Set(files.filter((f) => inScope(f) && /(^|\/)SKILL\.md$/.test(f)).map(dirname))
  const before = skillDirs(yield* listFiles(repo, base.value)), after = skillDirs(yield* listFiles(repo, head))
  const dirs = [...new Set([...before, ...after])].sort((a, b) => b.length - a.length)
  const diff = yield* changedPaths(repo, base.value, head)
  // A diff that fails says nothing: never "unchanged".
  if (Option.isNone(diff)) return { ...at, state: "unknown" } satisfies CatalogRow
  const all = diff.value
  const license = all.filter((f) => LICENSE_RE.test(f) && (inScope(f) || above(f)))
  const files = all.filter(inScope)
  const changed = new Set<string>()
  let other = 0
  for (const f of files) {
    const d = dirs.find((x) => x === "." || f.startsWith(x + "/"))
    if (!d) other++
    else if (before.has(d) && after.has(d)) changed.add(d)
  }
  return {
    ...at, ...(scope && { scope }), state: files.length || license.length ? "newer" : "unchanged",
    added: [...after].filter((d) => !before.has(d)).sort(), removed: [...before].filter((d) => !after.has(d)).sort(),
    changed: [...changed].sort(), license, otherFiles: other
  } satisfies CatalogRow
})

const PIN_RE = /^(@?[a-z0-9][\w.-]*(?:\/[\w.-]+)?)@(\d[\w.+-]*)$/i

const serverStatus = (pin: { id: string; package: string; pinned: string }, cache: NpmCache, now: number): ServerRow => {
  const c = cache[pin.package]
  const published = c?.published
  const latestAgeDays = published ? Math.floor((now - Date.parse(published)) / 86400000) : null
  const state = !c ? "unknown" : c.latest === pin.pinned ? "current" : "newer"
  return { kind: "server", id: pin.id, package: pin.package, pinned: pin.pinned, latest: c?.latest ?? null, latestAgeDays, state, class: state === "newer" ? "review" : state }
}

/** Pinned npm packages of stdio servers (`<package>@<version>` arguments). */
export const serverPins = Effect.gen(function*() {
  const store = yield* Store
  const out: Array<{ id: string; package: string; pinned: string; arg: string }> = []
  for (const def of yield* store.servers) {
    if (def.server.type !== "stdio") continue
    for (const a of def.server.args ?? []) {
      const m = a.match(PIN_RE)
      if (m) out.push({ id: def.name, package: m[1]!, pinned: m[2]!, arg: a })
    }
  }
  return out
})

/** The vendor installers that paid sources' adapters follow; an unknown or invalid adapter has none. */
export const installers = Effect.gen(function*() {
  const store = yield* Store
  const out: Array<{ source: string; package: string; version: string }> = []
  for (const [id, src] of Object.entries(yield* store.sources)) {
    if (!src.api) continue
    const holder = Option.getOrElse(yield* store.memberOf("source", id), () => store)
    const adapter = yield* loadAdapter(src.api, collectionRoot(holder)).pipe(Effect.option)
    const inst = Option.getOrUndefined(adapter)?.adapter.installer
    if (inst) out.push({ source: id, package: inst.package, version: inst.version })
  }
  return out
})

/** What a followed plugin has upstream that its recipe lacks, and a change of its description. Offline. */
const followRows = Effect.fnUntraced(function*(r: PluginRecipe, repo: string, head: string) {
  const f = r.recipe.follows!
  const base = { plugin: r.plugin, source: f.source, path: f.path }
  const now = yield* readFolder(repo, head, f.path, { fetch: false }).pipe(Effect.option)
  if (Option.isNone(now)) {
    const exists = Option.isSome(yield* objectId(repo, head, f.path))
    return [{ kind: "follow", ...base, state: exists ? "not-in-cache" : "gone" } satisfies FollowRow]
  }
  const pkg = inspect(now.value.folder)
  if (pkg._tag !== "AgentPlugin" && pkg._tag !== "HarnessPlugin") return [{ kind: "follow", ...base, state: "not-a-plugin" } satisfies FollowRow]
  const have = new Set(r.recipe.parts.filter((p) => p.source === f.source).map((p) => p.path))
  const taken = new Set(r.recipe.parts.map((p) => p.to))
  const rows: Array<Row> = pluginParts(pkg)
    .filter((x) => !have.has(`${f.path}/${x.path}`) && !taken.has(x.to))
    .map((x) => ({ kind: "added", plugin: r.plugin, source: f.source, path: `${f.path}/${x.path}`, to: x.to, latest: short(head), class: "review" }) satisfies AddedRow)
  if (f.revision !== head) {
    const before = yield* readFolder(repo, f.revision, f.path, { fetch: false }).pipe(Effect.option)
    const was = Option.map(before, (b) => inspect(b.folder))
    if (Option.isSome(was) && (was.value._tag === "AgentPlugin" || was.value._tag === "HarnessPlugin")) {
      const from = pluginDescription(was.value) ?? null, to = pluginDescription(pkg) ?? null
      if (from !== to) rows.push({ kind: "manifest", ...base, revision: short(f.revision), latest: short(head), from, to, class: "review" } satisfies ManifestRow)
    }
  }
  return rows
})

/** Downloads the files of followed plugin folders (both revisions), so that `outdated` can compare them offline. */
export const prefetchFollowed = Effect.fnUntraced(function*() {
  const store = yield* Store
  const sources = yield* store.sources
  for (const r of yield* store.recipes) {
    const f = r.recipe.follows
    const src = f && sources[f.source]
    if (!f || !src || src.api) continue
    const at = yield* cachedSource(f.source, src)
    if (Option.isNone(at)) continue
    for (const rev of [at.value.head, f.revision]) yield* readFolder(at.value.repo, rev, f.path, { fetch: true }).pipe(Effect.ignore)
  }
})

export const outdatedRows = Effect.fn("outdatedRows")(function*() {
  const store = yield* Store
  const sources = yield* store.sources
  const rows: Array<Row> = []
  const at = new Map<string, { repo: string; head: string }>()
  for (const [id, src] of Object.entries(sources)) {
    const r = yield* cachedSource(id, src)
    if (Option.isSome(r)) at.set(id, r.value)
    else rows.push({ kind: "source", source: id, state: "not-fetched" })
  }
  for (const plugin of yield* store.pluginNames) {
    for (const part of (yield* store.upstream(plugin)).parts) {
      const r = at.get(part.source)
      if (r) rows.push(yield* partStatus(r.repo, r.head, plugin, part))
    }
  }
  for (const r of yield* store.recipes) {
    const at2 = r.recipe.follows && at.get(r.recipe.follows.source)
    if (at2) rows.push(...yield* followRows(r, at2.repo, at2.head))
  }
  const catalog = yield* store.catalog
  for (const id of Object.keys(sources)) {
    const r = at.get(id)
    if (!r) continue
    const record = catalog.entries.get(id)
    const row = yield* catalogFreshness(id, r.repo, r.head, record)
    const fresh = record ? yield* freshnessOf(store, record) : new Map<string, PartFreshness>()
    const drift = [...fresh].filter(([, f]) => changedSince(f, "review")).map(([p]) => p).sort()
    rows.push(drift.length ? { ...row, reviewDrift: drift } : row)
  }
  for (const [id, r] of catalog.entries) {
    for (const [path, p] of Object.entries(r.entry.parts)) {
      const d = p.decision
      if (d?.state !== "allow" || d.basis !== "upgrade") continue
      rows.push({
        kind: "approval", source: id, path, approved: d.date,
        ...(d.commit && { approvedCommit: short(d.commit) }),
        ...(p.review && { reviewed: p.review.date }), ...(p.review?.commit && { reviewedCommit: short(p.review.commit) })
      } satisfies ApprovalRow)
    }
  }
  const cache = yield* readNpmCache
  const now = yield* Clock.currentTimeMillis
  for (const pin of yield* serverPins) rows.push(serverStatus(pin, cache, now))
  for (const inst of yield* installers) {
    const latest = cache[inst.package]?.latest ?? null
    rows.push({ kind: "adapter", source: inst.source, package: inst.package, readVersion: inst.version, latest, state: !latest ? "unknown" : latest === inst.version ? "current" : "newer" })
  }
  return rows
})
