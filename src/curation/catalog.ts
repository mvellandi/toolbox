// Changing the catalog (docs/design/catalog-listing.md): the one writer of `entry.json` and
// `upstream.json`, and the operations behind `tbx catalog add | refresh | reviewed | allow | deny
// | tried`. Each returns the files to write; the command writes them and reports.
import { Clock, Effect, Option, Schema } from "effect"
import { CliError } from "effect/cli"
import type { Folder } from "../acquisition/folder.ts"
import { readFolder } from "../acquisition/folder.ts"
import { listFiles, objectId, resolveCommit } from "../acquisition/git.ts"
import { discover, inspect, pluginParts } from "../packages/inspect.ts"
import { errors, warnings } from "../packages/problem.ts"
import type { Catalog, CatalogEntry, CatalogPart, CatalogUpstream, UpstreamPart } from "../store/catalog-schema.ts"
import { entryText, SERVER_PART, upstreamText, WHOLE_PART } from "../store/catalog-schema.ts"
import { lastSegment } from "../store/recipe.ts"
import { schemaUrl } from "../store/schema.ts"
import type { StoreApi } from "../store/store.ts"
import { detectLicense } from "./import-url.ts"
import { depthOf, inScope, serverInput, withPart } from "./gate.ts"
import type { Write } from "./settle.ts"

declare const TBX_VERSION: string

export class CatalogRefused extends Schema.TaggedError<CatalogRefused>()("CatalogRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}
const refuse = (reason: string) => new CatalogRefused({ reason })

export const today = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString().slice(0, 10)))

/** The write of an entry's `entry.json`, keys in their canonical order. */
export const entryWrite = (entry: CatalogEntry): Write => ({ path: `catalog/${entry.id}/entry.json`, data: entryText(schemaUrl("catalog-entry"), entry) })
export const upstreamWrite = (id: string, upstream: CatalogUpstream): Write => ({ path: `catalog/${id}/upstream.json`, data: upstreamText(schemaUrl("catalog-upstream"), upstream) })

/** The catalog with some entries replaced (what an upgrade checks its parts against). */
export const withEntries = (catalog: Catalog, entries: Iterable<CatalogEntry>): Catalog => {
  const next = new Map(catalog.entries)
  for (const e of entries) next.set(e.id, { ...(next.get(e.id) ?? { upstream: undefined, review: undefined }), entry: e })
  return { ...catalog, entries: next }
}

// ---------- what tbx observes upstream ----------

const NL = 10
const lineCount = (folder: Folder) => folder.reduce((n, e) => n + (e.mode === "link" ? 0 : e.data.reduce((k, b) => k + (b === NL ? 1 : 0), 0)), 0)
const MANIFEST_RE = /(^|\/)(\.claude-plugin\/plugin\.json|\.codex-plugin\/plugin\.json|\.cursor-plugin\/plugin\.json|plugin\.json|gemini-extension\.json)$/

/**
 * The facts of a source at a commit, inside its scope: its parts (each skill; each other entry of a
 * plugin, as a whole-plugin import takes it), their inputs, sizes and package-check counts, the
 * license and the packaging. Names and paths only: no description and no message text.
 */
export const observe = Effect.fnUntraced(function*(repo: string, commit: string, scope: string | undefined, fetch: boolean) {
  const inside = (f: string) => !scope || f === scope || f.startsWith(`${scope}/`)
  const files = (yield* listFiles(repo, commit)).filter(inside)
  const found = discover(files)
  const parts: Record<string, UpstreamPart> = {}
  const read = (path: string) =>
    readFolder(repo, commit, path, { fetch }).pipe(Effect.catchTag("FolderUnreadable", (e) => Effect.fail(refuse(`${path}: ${e.reason}${fetch ? "" : " (run without --offline)"}`))))
  const add = Effect.fnUntraced(function*(path: string, kind: UpstreamPart["kind"], folder: Folder, name?: string) {
    const id = yield* objectId(repo, commit, path)
    if (Option.isNone(id)) return
    const pkg = kind === "skill" ? inspect(folder, { name: lastSegment(path) }) : undefined
    parts[path] = {
      kind,
      ...(name !== undefined && { name }),
      input: `git:${id.value}`,
      files: folder.length,
      lines: lineCount(folder),
      check: { errors: errors(pkg?.problems ?? []).length, warnings: warnings(pkg?.problems ?? []).length }
    }
  })
  for (const p of found.plugins) {
    // A repository whose root is a plugin: its parts are its skills, not every root entry.
    if (!p.path) {
      for (const k of p.skills) yield* add(k, "skill", (yield* read(k)).folder, lastSegment(k))
      continue
    }
    const folder = (yield* read(p.path)).folder
    const pkg = inspect(folder, { name: lastSegment(p.path) })
    if (pkg._tag !== "AgentPlugin" && pkg._tag !== "HarnessPlugin") continue
    for (const x of pluginParts(pkg)) {
      const path = `${p.path}/${x.path}`
      const sub = (yield* read(path)).folder
      const single = sub.length === 1 && sub[0]!.path === ""
      yield* add(path, x.to.startsWith("skills/") ? "skill" : single ? "file" : "folder", sub, x.to.startsWith("skills/") ? lastSegment(x.to) : undefined)
    }
  }
  for (const k of found.skills) if (!parts[k]) yield* add(k, "skill", (yield* read(k)).folder, lastSegment(k))
  const license = yield* detectLicense(repo, commit, files, fetch)
  const licenseFiles = files.filter((f) => /(^|\/)(LICEN[CS]E|COPYING|NOTICE)([.-][^/]*)?$/i.test(f) && (f.split("/").length === 1 || (scope && f.startsWith(`${scope}/`) && f.split("/").length === scope.split("/").length + 1)))
  return {
    observed: { commit, date: yield* today, tbx: typeof TBX_VERSION === "string" ? TBX_VERSION : "dev" },
    ...(Option.isSome(license) || licenseFiles.length ? { license: { ...(Option.isSome(license) && { spdx: license.value.license }), files: licenseFiles } } : {}),
    packaging: { manifests: files.filter((f) => MANIFEST_RE.test(f)), marketplaces: [...found.marketplaces] },
    parts
  } satisfies CatalogUpstream
})

/** Whether two observations differ in more than when and by which tbx they were made. */
export const sameFacts = (a: CatalogUpstream | undefined, b: CatalogUpstream) =>
  a !== undefined && upstreamText("", { ...a, observed: { ...a.observed, date: "0000-00-00", tbx: "" } }) === upstreamText("", { ...b, observed: { ...b.observed, date: "0000-00-00", tbx: "" } })

/** The kind a git listing gets from what is in its scope. */
export const kindOf = (u: CatalogUpstream, scope: string | undefined): CatalogEntry["kind"] => {
  const kinds = new Set(Object.values(u.parts).map((p) => p.kind))
  const pluginRoot = u.packaging?.manifests.some((m) => (scope ? m.startsWith(`${scope}/`) && m.split("/").length - scope.split("/").length <= 2 : m.split("/").length <= 2))
  return pluginRoot ? "plugin" : kinds.size === 1 && kinds.has("skill") ? "skills" : "collection"
}

// ---------- the parts a command names ----------

/** The parts of a path: itself, or for a plugin folder (or any folder above parts) every part below it. */
export const expand = (known: ReadonlyArray<string>, path: string): Array<string> => {
  const clean = path.replace(/^\/+|\/+$/g, "") || WHOLE_PART
  if (known.includes(clean)) return [clean]
  return known.filter((k) => k.startsWith(`${clean}/`))
}

/** The entry holding `id` in a collection the user edits. */
export const entryIn = Effect.fnUntraced(function*(store: StoreApi, id: string) {
  for (const m of store.members) {
    const r = (yield* m.catalog).entries.get(id)
    if (!r) continue
    if (m.followed) return yield* refuse(`${id} is in a collection you follow (${Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url })}): its catalog is the publisher's`)
    return { member: m, record: r }
  }
  return yield* refuse(`${id} is not in the catalog (\`tbx catalog add <git-url>\`, or write catalog/${id}/entry.json)`)
})

/**
 * The parts named, expanded, with their inputs: from the source cache at `commit` (a git or
 * vendor entry), the server definition (an mcp-server entry), or none (`.`).
 */
export const partsAt = Effect.fnUntraced(function*(
  member: StoreApi,
  record: { readonly entry: CatalogEntry; readonly upstream: CatalogUpstream | undefined },
  paths: ReadonlyArray<string>,
  at: { readonly repo: string; readonly commit: string } | undefined
) {
  const e = record.entry
  const out: Array<{ path: string; input: string | undefined }> = []
  if (e.kind === "mcp-server") {
    for (const p of paths) if (p !== SERVER_PART) return yield* refuse(`${e.id} is an mcp-server entry: its one part is \`${SERVER_PART}\``)
    const def = (yield* member.servers).find((d) => d.name === e.id)
    if (!def) return yield* refuse(`${e.id}: no servers/${e.id}.json in ${member.root}; its part is the definition there`)
    return [{ path: SERVER_PART, input: serverInput(def) }]
  }
  if (!at) {
    for (const p of paths) if (p !== WHOLE_PART) return yield* refuse(`${e.id} has nothing tbx can fetch: its one part is \`${WHOLE_PART}\``)
    return [{ path: WHOLE_PART, input: undefined }]
  }
  const upstream = yield* observeOrNull(at.repo, at.commit, "git" in e.locator ? e.locator.scope : undefined)
  const known = [...new Set([...Object.keys(upstream?.parts ?? {}), ...Object.keys(e.parts)])].sort()
  for (const p of paths) {
    const clean = p.replace(/^\/+|\/+$/g, "")
    if (!inScope(e, clean)) return yield* refuse(`${clean} is outside ${e.id}'s scope`)
    let named = expand(known, clean)
    // A folder or file that is no listed part (an unlisted skill, a file of a collection) is a part of its own.
    if (!named.length && Option.isSome(yield* objectId(at.repo, at.commit, clean))) named = [clean]
    if (!named.length) return yield* refuse(`${e.id} has no ${clean} at ${at.commit.slice(0, 7)}`)
    for (const n of named) {
      if (out.some((x) => x.path === n)) continue
      const id = yield* objectId(at.repo, at.commit, n)
      out.push({ path: n, input: Option.isSome(id) ? `git:${id.value}` : undefined })
    }
  }
  return out
})

/** The parts below a path as tbx sees them now (plugin folders expanded), without downloading. */
const observeOrNull = (repo: string, commit: string, scope: string | undefined) =>
  observe(repo, commit, scope, false).pipe(Effect.orElseSucceed(() => undefined))

/** A commit in the cache, from a full or short id. */
export const commitIn = Effect.fnUntraced(function*(repo: string, rev: string) {
  const c = yield* resolveCommit(repo, rev)
  if (Option.isNone(c)) return yield* refuse(`commit ${rev} is not in the source cache (\`tbx update\` fetches it)`)
  return c.value
})

// ---------- judgments ----------

/** Records reviews of parts at their inputs. */
export const recordReviews = (entry: CatalogEntry, parts: ReadonlyArray<{ path: string; input: string | undefined }>, commit: string | undefined, date: string) =>
  parts.reduce((e, p) => withPart(e, p.path, (x) => ({ ...x, review: { date, ...(commit && { commit }), ...(p.input && { input: p.input }) } })), entry)

/** Approves parts at their reviewed input and commit; refuses one that is not read. */
export const approve = (entry: CatalogEntry, paths: ReadonlyArray<string>, date: string): CatalogEntry | string => {
  const unread = paths.filter((p) => depthOf(entry, p) === "listed")
  if (unread.length) return `not reviewed: ${unread.map((p) => `${entry.id}:${p}`).join(", ")}; read it, then \`tbx catalog reviewed ${entry.id} ${unread.join(" ")}\``
  return paths.reduce((e, p) => withPart(e, p, (x): CatalogPart => {
    const r = x.review!
    const { publisher } = x.decision ?? {}
    return { ...x, decision: { state: "allow", ...(r.input && { input: r.input }), ...(r.commit && { commit: r.commit }), date, basis: "review", ...(publisher && { publisher }) } }
  }), entry)
}

/** Accepts a copied collection's approvals (the publisher's allows) for these parts. */
export const acceptPublisher = (entry: CatalogEntry, paths: ReadonlyArray<string>, date: string): CatalogEntry | string => {
  const none = paths.filter((p) => entry.parts[p]?.decision?.publisher?.state !== "allow" || !entry.parts[p]?.decision?.publisher?.input)
  if (none.length) return `no publisher approval to accept: ${none.map((p) => `${entry.id}:${p}`).join(", ")}`
  return paths.reduce((e, p) => withPart(e, p, (x): CatalogPart => {
    const pub = x.decision!.publisher!
    return { ...x, decision: { state: "allow", input: pub.input!, ...(pub.commit && { commit: pub.commit }), date, basis: x.review?.input === pub.input ? "review" : "upgrade", publisher: pub } }
  }), entry)
}

/** Denies parts, or the whole entry when no part is named. */
export const deny = (entry: CatalogEntry, paths: ReadonlyArray<string>, date: string): CatalogEntry =>
  paths.length
    ? paths.reduce((e, p) => withPart(e, p, (x): CatalogPart => ({ ...x, decision: { state: "deny", date, ...(x.decision?.publisher && { publisher: x.decision.publisher }) } })), entry)
    : { ...entry, decision: { state: "deny", date } }

/** What a collection takes from an entry: recipe parts (plugin and local name) and its project server. */
export const takenFrom = Effect.fnUntraced(function*(member: StoreApi, id: string) {
  const parts: Array<{ path: string; plugin: string; local: string }> = []
  for (const r of yield* member.recipes) for (const p of r.recipe.parts) if (p.source === id) parts.push({ path: p.path, plugin: r.plugin, local: p.to })
  const server = (yield* member.hasServer(id)) ? `servers/${id}.json` : undefined
  return { parts, server }
})

