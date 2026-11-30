// `tbx import <url | name>` (docs/design/sharing-collections.md, section B): look at what a git
// repository holds, then copy it when it is a collection, or add it as a source and import from it.
import { createHash, randomBytes } from "node:crypto"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import { cacheDir } from "../acquisition/cache.ts"
import type { Entry } from "../acquisition/folder.ts"
import { readFolder } from "../acquisition/folder.ts"
import { clone, fetchBranches, fetchObjects, fileAt, Git, listFiles, objectExists, objectId, resolveCommit, unreadable } from "../acquisition/git.ts"
import { discover } from "../packages/inspect.ts"
import type { Source } from "../store/schema.ts"
import { CatalogEntry, sourceOf } from "../store/catalog-schema.ts"
import { accessOf, withSchema } from "../store/schema.ts"
import { COLLECTION_FILE, COLLECTION_FORMAT } from "../store/store.ts"

const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(CatalogEntry))

export class ImportRefused extends Schema.TaggedError<ImportRefused>()("ImportRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}
const refuse = (reason: string) => Effect.fail(new ImportRefused({ reason }))

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n"

/** A blobless clone of `url` in the source cache (fetched again when there), and its newest commit. */
export const probe = Effect.fnUntraced(function*(target: string, fetch: boolean) {
  let url = target
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // A local folder that is a git repository is read through git, at its last commit.
  if (!/^(https:\/\/|ssh:\/\/|git@|file:\/\/)/.test(url)) {
    const dir = path.resolve(url.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
    if (!(yield* fs.exists(dir))) return yield* refuse(`${url}: not a git URL (https, ssh or file) or an existing folder`)
    if (!(yield* fs.exists(path.join(dir, ".git")))) return yield* refuse(`${dir} is not a git repository. To use a folder as it is, add it to your collections: \`tbx collection add ${url}\``)
    url = `file://${dir}`
  }
  const repo = path.join(yield* cacheDir, `.import-${createHash("sha256").update(url).digest("hex").slice(0, 16)}.git`)
  const present = yield* fs.exists(repo)
  if (!fetch && !present) return yield* refuse(`${url} is not in the cache (offline)`)
  if (fetch) yield* (present ? fetchBranches(repo) : clone(url, repo)).pipe(Effect.mapError((e) => new ImportRefused({ reason: unreadable(url, e.reason) })))
  const head = yield* resolveCommit(repo, "HEAD")
  if (Option.isNone(head)) return yield* refuse(`${url}: the repository has no commits`)
  const collection = Option.isSome(yield* objectId(repo, head.value, COLLECTION_FILE))
  return { repo, head: head.value, collection, url }
})

// ---------- a collection ----------

export interface CollectionCopy {
  readonly dir: string
  readonly id: string
  readonly name: string
  readonly files: number
  /** Adapters the original had, not copied. */
  readonly adapters: ReadonlyArray<string>
  readonly premium: ReadonlyArray<string>
  readonly servers: number
  readonly committed: boolean
}

/** Copies the collection at `head` into `dir` (new or empty) as an independent collection of its own. */
export const copyCollection = Effect.fnUntraced(function*(url: string, repo: string, head: string, dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = yield* Git
  if ((yield* fs.exists(dir)) && (yield* fs.readDirectory(dir)).length) return yield* refuse(`${dir} is not empty; move it away, or pass --store <new folder>`)
  const read = yield* readFolder(repo, head, "", { fetch: true }).pipe(Effect.mapError((e) => new ImportRefused({ reason: `cannot read ${url}: ${"reason" in e ? e.reason : "git failed"}` })))

  // Validate before writing anything: plain files only, no links, nothing outside the folder.
  const links = read.folder.filter((e) => e.mode === "link").map((e) => e.path)
  if (links.length) return yield* refuse(`${url}: a collection holds no symbolic links; found ${links.join(", ")}`)
  const bad = read.folder.filter((e) => e.path.split("/").some((x) => x === ".." || x === "." || x === "" || x === ".git"))
  if (bad.length) return yield* refuse(`${url}: unexpected paths: ${bad.map((e) => e.path).join(", ")}`)
  const metaEntry = read.folder.find((e) => e.path === COLLECTION_FILE)!
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(new TextDecoder().decode(metaEntry.data)) as Record<string, unknown>
  } catch {
    return yield* refuse(`${url}: ${COLLECTION_FILE} is not valid JSON`)
  }
  if (meta.format !== COLLECTION_FORMAT || typeof meta.name !== "string") return yield* refuse(`${url}: ${COLLECTION_FILE} is not a collection of format ${COLLECTION_FORMAT} with a name`)

  // Adapters decide where a token goes: never taken from someone else's collection.
  const adapters = read.folder.filter((e) => e.path.startsWith("adapters/")).map((e) => e.path)
  const id = `c-${randomBytes(6).toString("hex")}`
  const { $schema: _s, id: _i, from: _f, ...rest } = meta
  const header = withSchema("collection", { ...rest, format: COLLECTION_FORMAT, id, from: { url, commit: head } })
  const entries: Array<Entry> = [
    ...read.folder.filter((e) => e.path !== COLLECTION_FILE && !e.path.startsWith("adapters/")).map(publisherDecisions),
    { path: COLLECTION_FILE, mode: "file", data: new TextEncoder().encode(json(header)) }
  ]
  for (const e of entries) {
    const abs = path.join(dir, ...e.path.split("/"))
    yield* fs.makeDirectory(path.dirname(abs), { recursive: true })
    yield* fs.writeFile(abs, e.data, { mode: e.mode === "exec" ? 0o755 : 0o644 })
  }

  // Its own git history: one commit. Without a git identity, the files stay uncommitted.
  yield* fs.makeDirectory(dir, { recursive: true })
  const init = yield* git.run(dir, ["init", "-q"])
  const added = init.exitCode === 0 ? yield* git.run(dir, ["add", "-A"]) : init
  const commit = added.exitCode === 0 ? yield* git.run(dir, ["commit", "-q", "-m", `From ${url} at ${head}`]) : added

  // Its paid sources, from its catalog (an entry that does not decode counts as none).
  const premium = entries.flatMap((e) => {
    if (!/^catalog\/[^/]+\/entry\.json$/.test(e.path)) return []
    const entry = decodeEntry(new TextDecoder().decode(e.data))
    const src = Option.isSome(entry) ? sourceOf(entry.value) : undefined
    return src && accessOf(src) === "premium" ? [Option.getOrThrow(entry).id] : []
  })
  return {
    dir,
    id,
    name: meta.name,
    files: entries.length,
    adapters,
    premium,
    servers: entries.filter((e) => /^servers\/[^/]+\.json$/.test(e.path) || /^plugins\/[^/]+\/mcp\.json$/.test(e.path)).length,
    committed: commit.exitCode === 0
  } satisfies CollectionCopy
})

/**
 * A copied collection's catalog keeps the publisher's judgments, but not its approvals: each
 * decision becomes `pending`, with the publisher's kept as `publisher` (`tbx catalog allow
 * --publisher` accepts them). An entry that does not decode is copied as it is: `tbx check` names it.
 */
const publisherDecisions = (e: Entry): Entry => {
  if (!/^catalog\/[^/]+\/entry\.json$/.test(e.path)) return e
  let entry: { parts?: Record<string, { decision?: Record<string, unknown> }> }
  try {
    entry = JSON.parse(new TextDecoder().decode(e.data)) as typeof entry
  } catch {
    return e
  }
  if (!entry.parts || typeof entry.parts !== "object") return e
  const date = new Date().toISOString().slice(0, 10)
  for (const part of Object.values(entry.parts)) {
    const d = part?.decision
    if (!d || typeof d !== "object") continue
    const { publisher: _, basis: _b, ...was } = d
    part.decision = { state: "pending", date, publisher: { state: was.state, ...(was.input !== undefined && { input: was.input }), ...(was.commit !== undefined && { commit: was.commit }), ...(was.date !== undefined && { date: was.date }) } }
  }
  return { ...e, data: new TextEncoder().encode(json(entry)) }
}

// ---------- a source ----------

/** The source id for `url`: an existing source with that URL, else the repository's name (owner-name on a clash). */
export const sourceIdFor = (url: string, sources: Readonly<Record<string, Source>>): { id: string; known: boolean } | string => {
  const known = Object.entries(sources).find(([, s]) => s.url === url)
  if (known) return { id: known[0], known: true }
  const parts = url.replace(/\.git$/, "").replace(/\/+$/, "").split(/[/:]/).filter(Boolean)
  const clean = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "")
  const name = clean(parts.at(-1)), owner = clean(parts.at(-2))
  for (const id of [name, owner && `${owner}-${name}`]) if (id && NAME_RE.test(id) && !sources[id]) return { id, known: false }
  return `cannot name a source for ${url}: ${name || "(no name)"} is taken; add it with \`tbx source add <id> --url ${url}\``
}

const LICENSES: ReadonlyArray<readonly [string, (t: string) => boolean]> = [
  ["MIT", (t) => /Permission is hereby granted, free of charge/.test(t)],
  ["Apache-2.0", (t) => /Apache License/.test(t) && /Version 2\.0/.test(t)],
  ["BSD-3-Clause", (t) => /Redistribution and use in source and binary forms/.test(t) && /Neither the name/.test(t)],
  ["BSD-2-Clause", (t) => /Redistribution and use in source and binary forms/.test(t)],
  ["ISC", (t) => /Permission to use, copy, modify, and\/or distribute this software/.test(t)],
  ["MPL-2.0", (t) => /Mozilla Public License,? [Vv]ersion 2\.0/.test(t)],
  ["GPL-3.0", (t) => /GNU GENERAL PUBLIC LICENSE/.test(t) && /Version 3/.test(t)],
  ["AGPL-3.0", (t) => /GNU AFFERO GENERAL PUBLIC LICENSE/.test(t)],
  ["Unlicense", (t) => /This is free and unencumbered software released into the public domain/.test(t)],
  ["CC-BY-4.0", (t) => /Creative Commons Attribution 4\.0/.test(t)]
]

/** The license and where it was read: a root license file recognized by its text, else a plugin manifest's `license`. */
export const detectLicense = Effect.fnUntraced(function*(repo: string, head: string, files: ReadonlyArray<string>, fetch = true) {
  // One file: its blob, downloaded when the blobless clone lacks it (unless offline).
  const text = Effect.fnUntraced(function*(p: string) {
    const id = yield* objectId(repo, head, p)
    if (Option.isNone(id)) return ""
    if (fetch && !(yield* objectExists(repo, id.value))) yield* fetchObjects(repo, [id.value]).pipe(Effect.ignore)
    return Option.getOrElse(yield* fileAt(repo, head, p), () => "")
  })
  for (const f of files.filter((f) => /^(LICEN[CS]E|COPYING)(\.(md|txt))?$/i.test(f))) {
    const t = yield* text(f)
    const hit = LICENSES.find(([, test]) => test(t))
    if (hit) return Option.some({ license: hit[0], from: f })
  }
  for (const f of files.filter((f) => /(^|\/)(\.claude-plugin\/|\.codex-plugin\/)?plugin\.json$/.test(f) && f.split("/").length <= 3)) {
    try {
      const l = (JSON.parse(yield* text(f)) as { license?: unknown }).license
      if (typeof l === "string" && l) return Option.some({ license: l, from: f })
    } catch {
      // not JSON: no license from it
    }
  }
  return Option.none<{ license: string; from: string }>()
})

/** The plugin to import into when none is given: a whole plugin keeps its name; loose skills go into one named after the source. */
export const defaultInto = (id: string, paths: ReadonlyArray<string>, files: ReadonlyArray<string>) => {
  const found = discover(files)
  const clean = (p: string) => p.replace(/^\/+|\/+$/g, "")
  if (paths.length === 1) {
    const plugin = found.plugins.find((p) => p.path === clean(paths[0]!))
    if (plugin) {
      const name = (plugin.path.split("/").at(-1) ?? "").toLowerCase()
      return NAME_RE.test(name) ? name : id
    }
  }
  return id
}

export { listFiles }
