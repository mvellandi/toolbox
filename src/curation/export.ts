// `tbx collection export --public <dir>` (docs/design/sharing-collections.md, section C): a public
// mirror of the collection, generated from an allowlist. Private sources, the recipe parts and
// adjustments that come from them, and what is left empty go; authored plugins, project servers
// and other files go only when `publish` in toolbox-collection.json names them. Nothing is
// committed or pushed; the owner reviews what the export prints, then publishes.
import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import type { Entry } from "../acquisition/folder.ts"
import { readDiskFolder } from "../acquisition/folder.ts"
import { lastSegment } from "../store/recipe.ts"
import type { Recipe } from "../store/recipe.ts"
import type { Source } from "../store/schema.ts"
import { accessOf, withSchema } from "../store/schema.ts"
import { COLLECTION_FILE, COLLECTION_FORMAT } from "../store/store.ts"
import { catalogEntries } from "./catalog.ts"

export class ExportRefused extends Schema.TaggedError<ExportRefused>()("ExportRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return `export refused: ${this.reason}`
  }
}

export interface ExportReport {
  readonly dir: string
  readonly id: string
  readonly sources: ReadonlyArray<string>
  readonly plugins: ReadonlyArray<string>
  readonly toolboxes: ReadonlyArray<string>
  /** What stayed home because it is private, or was left empty by that. */
  readonly leftOut: { readonly sources: ReadonlyArray<string>; readonly plugins: ReadonlyArray<string>; readonly toolboxes: ReadonlyArray<string>; readonly parts: number }
  /** Authored plugins and project servers that `publish` does not name. */
  readonly unpublished: ReadonlyArray<string>
  /** For the owner's review before publishing. */
  readonly review: {
    /** Catalog entries of premium sources. */
    readonly premiumEntries: ReadonlyArray<string>
    /** Recipe descriptions and summaries of premium skills: `<plugin>: <skill>, ...`. */
    readonly premiumTexts: ReadonlyArray<string>
    /** Exported files that still name something private. */
    readonly mentions: ReadonlyArray<string>
    /** Files of the previous export that this one no longer has. */
    readonly removed: ReadonlyArray<string>
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n"
const file = (path: string, data: string | Uint8Array): Entry => ({ path, mode: "file", data: typeof data === "string" ? enc.encode(data) : data })
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The recipe without the parts of these sources, and without the adjustments of the skills that went with them. */
export const withoutSources = (recipe: Recipe, drop: ReadonlySet<string>): { recipe: Recipe; dropped: number } => {
  const kept = recipe.parts.filter((p) => !drop.has(p.source))
  const gone = new Set(recipe.parts.filter((p) => drop.has(p.source)).map((p) => lastSegment(p.to)))
  for (const p of kept) gone.delete(lastSegment(p.to))
  const prune = (r: Readonly<Record<string, string>> | undefined) => (r ? Object.fromEntries(Object.entries(r).filter(([k]) => !gone.has(k))) : undefined)
  const names = recipe.names ? Object.fromEntries(Object.entries(recipe.names).filter(([, v]) => !gone.has(v))) : undefined
  const out: Record<string, unknown> = { ...recipe, parts: kept }
  for (const [k, v] of [["names", names], ["descriptions", prune(recipe.descriptions)], ["summaries", prune(recipe.summaries)]] as const) {
    if (v && Object.keys(v).length) out[k] = v
    else delete out[k]
  }
  if (recipe.follows && drop.has(recipe.follows.source)) delete out.follows
  return { recipe: out as Recipe, dropped: recipe.parts.length - kept.length }
}

/** CATALOG.md without the `### ` entries of these sources. */
export const catalogWithout = (markdown: string, ids: ReadonlySet<string>) =>
  markdown.split(/^(?=### )/m).filter((chunk) => {
    const id = chunk.match(/^- \*\*id:\*\* `([^`]+)`/m)?.[1]
    return !(chunk.startsWith("### ") && id && ids.has(id))
  }).join("")

export const exportPublic = Effect.fnUntraced(function*(root: string, dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const refuse = (reason: string) => Effect.fail(new ExportRefused({ reason }))
  const readText = (rel: string) => fs.readFileString(path.join(root, rel)).pipe(Effect.orElseSucceed(() => undefined))
  const readJson = Effect.fnUntraced(function*(rel: string) {
    const text = yield* readText(rel)
    if (text === undefined) return undefined
    try {
      return JSON.parse(text) as Record<string, unknown>
    } catch {
      return yield* refuse(`${rel} is not valid JSON`)
    }
  })
  const list = (rel: string) => fs.readDirectory(path.join(root, rel)).pipe(Effect.map((x) => [...x].sort()), Effect.orElseSucceed(() => [] as Array<string>))
  const isDir = (p: string) => fs.stat(p).pipe(Effect.map((s) => s.type === "Directory"), Effect.orElseSucceed(() => false))

  const meta = (yield* readJson(COLLECTION_FILE))!
  const publish = Array.isArray(meta.publish) ? meta.publish.map(String) : []
  for (const p of publish) {
    if (path.isAbsolute(p) || p.split("/").includes("..") || p === "" || p.startsWith(".git")) return yield* refuse(`publish: ${p} must be a path inside the collection`)
    if (!(yield* fs.exists(path.join(root, p)))) return yield* refuse(`publish: ${p} does not exist`)
  }
  const published = (rel: string) => publish.some((p) => rel === p || rel.startsWith(`${p.replace(/\/$/, "")}/`))

  // Every source says who may fetch it, and no review is pending.
  const sources = ((yield* readJson("sources.json"))?.sources ?? {}) as Record<string, Source & Record<string, unknown>>
  const unset = Object.keys(sources).filter((id) => sources[id]!.access === undefined)
  if (unset.length) return yield* refuse(`set "access" (public, premium or private) on every source in sources.json first: ${unset.join(", ")}`)
  const catalog = yield* readText("CATALOG.md")
  const pending = catalog ? catalogEntries(catalog).filter((e) => e.verdict === "pending").map((e) => e.id ?? e.title) : []
  if (pending.length) return yield* refuse(`catalog entries are pending review: ${pending.join(", ")}`)
  const privateIds = new Set(Object.keys(sources).filter((id) => accessOf(sources[id]!) === "private"))
  const premiumIds = new Set(Object.keys(sources).filter((id) => accessOf(sources[id]!) === "premium"))

  const out: Array<Entry> = []
  out.push(file("sources.json", json({ ...(yield* readJson("sources.json")), sources: Object.fromEntries(Object.entries(sources).filter(([id]) => !privateIds.has(id))) })))

  // Plugins: recipes without their private parts; authored plugins when published.
  const plugins: Array<string> = [], droppedPlugins: Array<string> = [], premiumTexts: Array<string> = [], unpublished: Array<string> = []
  let droppedParts = 0
  for (const name of yield* list("plugins")) {
    const rel = `plugins/${name}`
    if (!(yield* isDir(path.join(root, rel)))) continue
    const raw = yield* readJson(`${rel}/recipe.json`)
    if (!raw) {
      if (!published(rel)) {
        unpublished.push(rel)
        continue
      }
      for (const e of yield* readDiskFolder(path.join(root, rel))) out.push({ ...e, path: `${rel}/${e.path}` })
      plugins.push(name)
      continue
    }
    const { recipe, dropped } = withoutSources(raw as unknown as Recipe, privateIds)
    droppedParts += dropped
    if (!recipe.parts.length) {
      droppedPlugins.push(name)
      continue
    }
    const manifest = yield* fs.readFile(path.join(root, rel, "plugin.json")).pipe(Effect.orElseSucceed(() => undefined))
    if (!manifest) return yield* refuse(`${rel} has no plugin.json`)
    out.push(file(`${rel}/plugin.json`, manifest), file(`${rel}/recipe.json`, json(recipe)))
    plugins.push(name)
    const premiumSkills = new Set(recipe.parts.filter((p) => premiumIds.has(p.source)).map((p) => lastSegment(p.to)))
    const texts = [...new Set([...Object.keys(recipe.descriptions ?? {}), ...Object.keys(recipe.summaries ?? {})])].filter((k) => premiumSkills.has(k))
    if (texts.length) premiumTexts.push(`${name}: ${texts.join(", ")}`)
  }

  // Toolboxes: only exported plugins; one left empty by that stays home.
  const toolboxes: Array<string> = [], droppedToolboxes: Array<string> = []
  for (const f of (yield* list("toolboxes")).filter((f) => f.endsWith(".json"))) {
    const t = (yield* readJson(`toolboxes/${f}`))!
    const before = Array.isArray(t.plugins) ? t.plugins.map(String) : []
    const after = before.filter((p) => plugins.includes(p))
    if (before.length && !after.length) {
      droppedToolboxes.push(f.slice(0, -5))
      continue
    }
    out.push(file(`toolboxes/${f}`, json({ ...t, plugins: after })))
    toolboxes.push(f.slice(0, -5))
  }

  // Project servers, when published.
  for (const f of (yield* list("servers")).filter((f) => f.endsWith(".json"))) {
    if (published(`servers/${f}`)) out.push(file(`servers/${f}`, (yield* fs.readFile(path.join(root, "servers", f)))))
    else unpublished.push(`servers/${f}`)
  }

  if (catalog !== undefined) out.push(file("CATALOG.md", catalogWithout(catalog, privateIds)))
  const readme = yield* fs.readFile(path.join(root, "README.md")).pipe(Effect.orElseSucceed(() => undefined))
  if (readme) out.push(file("README.md", readme))

  // Other published paths (notes, plans), as they are.
  const have = new Set(out.map((e) => e.path))
  for (const p of publish) {
    if (/^(plugins|servers|toolboxes)(\/|$)/.test(p) || p === COLLECTION_FILE || p === "sources.json") continue
    const abs = path.join(root, p)
    const entries = (yield* isDir(abs)) ? (yield* readDiskFolder(abs)).map((e) => ({ ...e, path: `${p.replace(/\/$/, "")}/${e.path}` })) : [file(p, yield* fs.readFile(abs))]
    for (const e of entries) if (!have.has(e.path) && !e.path.split("/").includes(".git")) out.push(e)
  }

  // The previous export at `dir` keeps its id; anything else there is refused.
  const target = path.resolve(dir)
  const existing = (yield* fs.exists(target)) ? (yield* fs.readDirectory(target)).filter((x) => x !== ".git") : []
  let id = `c-${randomBytes(6).toString("hex")}`
  let previous: Array<string> = []
  if (existing.length) {
    const prev = yield* fs.readFileString(path.join(target, COLLECTION_FILE)).pipe(
      Effect.map((t) => JSON.parse(t) as Record<string, unknown>),
      Effect.orElseSucceed(() => undefined)
    )
    if (!prev || prev.exportedFrom !== meta.id || typeof prev.id !== "string") return yield* refuse(`${target} is not empty and holds no earlier export of this collection; choose a new folder`)
    id = prev.id
    previous = (yield* readDiskFolder(target)).map((e) => e.path).filter((p) => !p.split("/").includes(".git"))
  }
  const { publish: _, exportedFrom: _e, from: _f, $schema: _s, ...rest } = meta
  out.push(file(COLLECTION_FILE, json(withSchema("collection", { ...rest, format: COLLECTION_FORMAT, id, exportedFrom: meta.id }))))
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  // What still names something private, as the catalog and notes cite names: in backticks.
  // A source id exactly (`skills`, not `skills/edit`); a plugin or toolbox also as a path (`mp/...`).
  const privateNames = [...new Set([...privateIds, ...droppedPlugins, ...droppedToolboxes])]
  const cited = privateNames.map((n) => new RegExp(privateIds.has(n) ? `\`${escape(n)}\`` : `\`${escape(n)}[\`/]`))
  const mentions: Array<string> = []
  for (const e of out) {
    if (e.mode === "link" || !/\.(md|json|txt)$/.test(e.path)) continue
    const text = dec.decode(e.data)
    const hits = privateNames.filter((_, i) => cited[i]!.test(text))
    if (hits.length) mentions.push(`${e.path}: ${hits.join(", ")}`)
  }

  // Write: replace everything but .git.
  yield* fs.makeDirectory(target, { recursive: true })
  for (const x of existing) yield* fs.remove(path.join(target, x), { recursive: true })
  for (const e of out) {
    const abs = path.join(target, ...e.path.split("/"))
    yield* fs.makeDirectory(path.dirname(abs), { recursive: true })
    if (e.mode === "link") yield* fs.symlink(dec.decode(e.data), abs)
    else yield* fs.writeFile(abs, e.data, { mode: e.mode === "exec" ? 0o755 : 0o644 })
  }

  const now = new Set(out.map((e) => e.path))
  return {
    dir: target,
    id,
    sources: Object.keys(sources).filter((s) => !privateIds.has(s)),
    plugins,
    toolboxes,
    leftOut: { sources: [...privateIds], plugins: droppedPlugins, toolboxes: droppedToolboxes, parts: droppedParts },
    unpublished,
    review: {
      premiumEntries: catalog ? catalogEntries(catalog).filter((e) => e.id && premiumIds.has(e.id)).map((e) => e.id!) : [],
      premiumTexts,
      mentions,
      removed: previous.filter((p) => !now.has(p))
    }
  } satisfies ExportReport
})
