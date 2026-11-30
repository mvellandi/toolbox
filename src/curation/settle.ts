// Settling a collection after its recipes change: rebuild the plugins concerned, record each
// part's new output, bump the version of every plugin whose contents changed, and cache the
// builds.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import { buildsDir } from "../acquisition/cache.ts"
import type { Folder } from "../acquisition/folder.ts"
import { digest, partEntries, writeFolder } from "../acquisition/folder.ts"
import { errors, render } from "../packages/problem.ts"
import { withSchema } from "../store/schema.ts"
import type { PluginRecipe, Recipe } from "../store/recipe.ts"
import { buildKey, placements } from "../store/recipe.ts"
import type { Catalog } from "../store/catalog-schema.ts"
import type { Source } from "../store/schema.ts"
import type { PartReport } from "./build.ts"
import { buildPlugins } from "./build.ts"

export class SettleBlocked extends Schema.TaggedError<SettleBlocked>()("SettleBlocked", {
  problems: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    return `nothing changed: these parts cannot be built\n  ${this.problems.join("\n  ")}`
  }
}

export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"
const enc = new TextEncoder()
const dec = new TextDecoder()

/** plugin.json with the patch version raised by one, and the new version. */
export const bumpVersion = (manifest: Uint8Array) => {
  const m = JSON.parse(dec.decode(manifest)) as Record<string, unknown>
  const [a = 0, b = 0, c = 0] = String(m.version ?? "0.0.0").split(".").map((n) => parseInt(n, 10) || 0)
  m.version = `${a}.${b}.${c + 1}`
  return { manifest: enc.encode(json(m)), version: m.version as string }
}

export const manifestVersion = (manifest: Uint8Array) => String((JSON.parse(dec.decode(manifest)) as { version?: unknown }).version ?? "")

/** A file the collection gets: text, bytes, or null to delete a plugin folder. */
export interface Write {
  readonly path: string
  readonly data: string | Uint8Array | null
}

export interface Settled {
  /** Plugins whose recipe or manifest changed, with their version afterwards. */
  readonly changed: ReadonlyArray<{ readonly plugin: string; readonly version: string; readonly parts: ReadonlyArray<string> }>
  readonly writes: ReadonlyArray<Write>
  readonly reports: ReadonlyMap<string, ReadonlyArray<PartReport>>
  /** Built folders after settling, by plugin. */
  readonly folders: ReadonlyMap<string, Folder>
}

export interface SettleOptions {
  readonly sources: Readonly<Record<string, Source>>
  /** Plugins whose recipe the command changed: always rebuilt, and written. */
  readonly touched: ReadonlySet<string>
  /** Of those, plugins that get a new version even when no output changed (parts added, moved or removed). */
  readonly bump: ReadonlySet<string>
  /** Sources whose placements changed: every plugin with a part from one is rebuilt too. */
  readonly relink: ReadonlySet<string>
  readonly fetch: boolean
  readonly collectionRoot: Option.Option<string>
  /** The catalog the parts are checked against (the import gate): the collection's, or with the approvals an upgrade moves. */
  readonly catalog: Catalog
}

export const settle = Effect.fnUntraced(function*(all: ReadonlyArray<PluginRecipe>, options: SettleOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const targets = all.filter((r) => options.touched.has(r.plugin) || r.recipe.parts.some((p) => options.relink.has(p.source)))
  const builds = yield* buildPlugins(targets, { sources: options.sources, all, fetch: options.fetch, collectionRoot: options.collectionRoot, catalog: options.catalog })
  const problems = builds.flatMap((b) => [
    ...b.parts.filter((p) => p.state === "blocked").map((p) => `${b.plugin}/${p.to} (${p.source}): ${p.reason}`),
    ...errors(b.problems ?? []).map((x) => `${b.plugin}: ${render(x)}`)
  ])
  if (problems.length) return yield* new SettleBlocked({ problems })

  const final: Array<PluginRecipe> = all.filter((r) => !targets.includes(r))
  const writes: Array<Write> = []
  const changed: Array<{ plugin: string; version: string; parts: Array<string> }> = []
  const reports = new Map<string, ReadonlyArray<PartReport>>()
  const folders = new Map<string, Folder>()
  for (const b of builds) {
    const r = targets.find((t) => t.plugin === b.plugin)!
    reports.set(b.plugin, b.parts)
    const outputs = b.parts.map((rep, i) => {
      const part = r.recipe.parts[i]!
      if (rep.output === part.output) return part.output
      // A changed part gets the current digest kind.
      return digest(partEntries(b.folder!, part.to))
    })
    // A new part (no recorded output) is not a change: whether it bumps the version is the command's call.
    const partsChanged = r.recipe.parts.filter((p, i) => p.output !== undefined && outputs[i] !== p.output).map((p) => p.to)
    const recipe: Recipe = {
      ...r.recipe,
      parts: r.recipe.parts.map((p, i) => ({ ...p, ...(p.input === undefined && b.parts[i]!.input !== undefined && { input: b.parts[i]!.input! }), output: outputs[i]! }))
    }
    let manifest = r.manifest
    const write = options.touched.has(b.plugin) || partsChanged.length > 0
    if (options.bump.has(b.plugin) || partsChanged.length > 0) manifest = bumpVersion(r.manifest).manifest
    if (write) {
      writes.push({ path: `plugins/${b.plugin}/recipe.json`, data: json(withSchema("recipe", recipe)) })
      if (manifest !== r.manifest) writes.push({ path: `plugins/${b.plugin}/plugin.json`, data: manifest })
      changed.push({ plugin: b.plugin, version: manifestVersion(manifest), parts: partsChanged })
    }
    final.push({ plugin: b.plugin, recipe, manifest })
    folders.set(b.plugin, b.folder!.map((e) => (e.path === "plugin.json" ? { ...e, data: manifest } : e)))
  }

  // Cache the builds under the keys of the final recipes and manifests.
  const index = placements(final)
  const cache = yield* buildsDir
  for (const [plugin, folder] of folders) {
    const r = final.find((x) => x.plugin === plugin)!
    const dir = path.join(cache, plugin, buildKey(r.manifest, r.recipe, index))
    if (!(yield* fs.exists(dir))) yield* writeFolder(dir, folder)
  }
  return { changed, writes, reports, folders } satisfies Settled
})

/** Writes files into the collection, each through a temporary sibling and a rename; null removes a plugin folder. */
export const applyWrites = Effect.fnUntraced(function*(root: string, writes: ReadonlyArray<Write>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const w of writes) {
    const file = path.join(root, ...w.path.split("/"))
    if (w.data === null) {
      yield* fs.remove(file, { recursive: true, force: true })
      continue
    }
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    yield* typeof w.data === "string" ? fs.writeFileString(tmp, w.data) : fs.writeFile(tmp, w.data)
    yield* fs.rename(tmp, file)
  }
})
