// Writing a collection: a new empty one (`collection init`), or one migrated from a legacy
// store (`collection migrate`). The legacy store is only read.
import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import { cacheDir } from "../acquisition/cache.ts"
import type { Entry } from "../acquisition/folder.ts"
import { readDiskFolder, writeFolder } from "../acquisition/folder.ts"
import { objectId } from "../acquisition/git.ts"
import type { Recipe } from "./recipe.ts"
import { COLLECTION_FILE, COLLECTION_FORMAT, Store } from "./store.ts"
import { withSchema } from "./schema.ts"

export class CollectionTargetInvalid extends Schema.TaggedError<CollectionTargetInvalid>()("CollectionTargetInvalid", {
  dir: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `${this.dir}: ${this.reason}`
  }
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

/** The target must not exist, or be an empty folder. */
const checkTarget = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(dir))) return
  const entries = yield* fs.readDirectory(dir)
  if (entries.length) return yield* new CollectionTargetInvalid({ dir, reason: "not empty; choose a new folder" })
})

const enc = new TextEncoder()
const text = (path: string, value: string): Entry => ({ path, mode: "file", data: enc.encode(value) })

/** Writes the entries as `dir` (an empty folder there is replaced). */
const writeAll = Effect.fnUntraced(function*(dir: string, entries: ReadonlyArray<Entry>) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(dir)) yield* fs.remove(dir)
  yield* writeFolder(dir, [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
})

const header = (name: string) => json(withSchema("collection", { format: COLLECTION_FORMAT, id: `c-${randomBytes(6).toString("hex")}`, name }))

export const initCollection = Effect.fnUntraced(function*(dir: string, name: string) {
  yield* checkTarget(dir)
  yield* writeAll(dir, [text(COLLECTION_FILE, header(name)), text("sources.json", json(withSchema("sources", { sources: {} })))])
})

export interface Migration {
  readonly recipes: ReadonlyArray<string>
  /** Plugins without imported parts, copied as plain folders. */
  readonly authored: ReadonlyArray<string>
  /** Parts whose revision is not in the source cache: their recipe has no `input`. */
  readonly noInput: ReadonlyArray<string>
  readonly toolboxes: number
  readonly servers: number
  readonly sources: number
}

/** Writes the legacy store in `Store` as a collection at `dir`. */
export const migrateStore = Effect.fnUntraced(function*(dir: string, name: string) {
  const store = yield* Store
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (store.layout !== "legacy") return yield* new CollectionTargetInvalid({ dir: store.root, reason: "already a collection" })
  yield* checkTarget(dir)
  const files: Array<Entry> = [text(COLLECTION_FILE, header(name))]
  const read = (rel: string) => fs.readFile(path.join(store.root, rel))
  const copyDir = Effect.fnUntraced(function*(from: string, to: string) {
    const base = path.join(store.root, from)
    if (!(yield* fs.exists(base))) return 0
    const entries = yield* readDiskFolder(base)
    for (const e of entries) files.push({ ...e, path: `${to}/${e.path}` })
    return entries.length
  })

  // sources.json without `protected`: with no content in any repository, the push guard has no job.
  const sources = yield* store.sources
  const rawSources = (yield* fs.exists(path.join(store.root, "sources.json")))
    ? JSON.parse(yield* fs.readFileString(path.join(store.root, "sources.json"))) as { sources?: Record<string, Record<string, unknown>> }
    : { sources: {} }
  for (const s of Object.values(rawSources.sources ?? {})) delete s.protected
  files.push(text("sources.json", json(withSchema("sources", rawSources))))
  // Toolboxes and servers keep their contents, with a $schema first.
  const copyJson = Effect.fnUntraced(function*(from: string, to: string, kind: "toolbox" | "server") {
    const base = path.join(store.root, from)
    if (!(yield* fs.exists(base))) return 0
    const names = (yield* fs.readDirectory(base)).filter((f) => f.endsWith(".json")).sort()
    for (const f of names) files.push(text(`${to}/${f}`, json(withSchema(kind, JSON.parse(yield* fs.readFileString(path.join(base, f))) as object))))
    return names.length
  })
  const toolboxes = yield* copyJson("definitions", "toolboxes", "toolbox")
  const servers = yield* copyJson("servers", "servers", "server")
  if (Option.isSome(yield* store.catalog)) files.push({ path: "CATALOG.md", mode: "file", data: yield* read("CATALOG.md") })
  // Friction notes are curation records, like the catalog.
  if (yield* fs.exists(path.join(store.root, "friction.jsonl"))) files.push({ path: "friction.jsonl", mode: "file", data: yield* read("friction.jsonl") })

  const cache = yield* cacheDir
  const withRecipe = new Set<string>()
  const noInput: Array<string> = []
  for (const { plugin, recipe, manifest } of yield* store.recipes) {
    withRecipe.add(plugin)
    const parts: Array<Recipe["parts"][number]> = []
    for (const p of recipe.parts) {
      const src = sources[p.source]
      const repo = path.join(cache, src?.api ? `${p.source}.snapshots` : `${p.source}.git`)
      const tree = (yield* fs.exists(repo)) ? yield* objectId(repo, p.revision, p.path) : Option.none<string>()
      if (Option.isNone(tree)) noInput.push(`${plugin}/${p.to}`)
      parts.push({
        source: p.source,
        path: p.path,
        to: p.to,
        revision: p.revision,
        ...(Option.isSome(tree) && { input: `git:${tree.value}` }),
        ...(p.output !== undefined && { output: p.output }),
        ...(p.importedAt !== undefined && { importedAt: p.importedAt })
      })
    }
    const nonEmpty = (r: Readonly<Record<string, string>> | undefined) => (r && Object.keys(r).length ? r : undefined)
    const out = {
      ...(recipe.about !== undefined && { about: recipe.about }),
      parts,
      ...(nonEmpty(recipe.names) && { names: recipe.names }),
      ...(nonEmpty(recipe.descriptions) && { descriptions: recipe.descriptions }),
      ...(nonEmpty(recipe.summaries) && { summaries: recipe.summaries })
    }
    files.push({ path: `plugins/${plugin}/plugin.json`, mode: "file", data: manifest })
    files.push(text(`plugins/${plugin}/recipe.json`, json(withSchema("recipe", out))))
  }
  const authored = (yield* store.pluginNames).filter((p) => !withRecipe.has(p))
  for (const p of authored) yield* copyDir(`plugins/${p}`, `plugins/${p}`)

  yield* writeAll(dir, files)
  return {
    recipes: [...withRecipe],
    authored,
    noInput,
    toolboxes,
    servers,
    sources: Object.keys(sources).length
  } satisfies Migration
})
