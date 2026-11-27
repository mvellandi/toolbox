// Build: a plugin from its recipe. Each part is read from the source cache at its revision,
// adjusted (name, links, names, description) and placed at its `to` path; plugin.json is
// added from the collection. Each part is reported as exact, adjusted, drifted or blocked.
import { Effect, FileSystem, Option, Path } from "effect"
import { cacheDir } from "../acquisition/cache.ts"
import type { Entry, Folder } from "../acquisition/folder.ts"
import { digest, legacyDigest, readFolder } from "../acquisition/folder.ts"
import { clone, fetchBranches, resolveCommit } from "../acquisition/git.ts"
import type { Source } from "../store/schema.ts"
import type { Placement } from "./adjust.ts"
import { adjustMarkdown, setDescription, setSkillName } from "./adjust.ts"
import type { Recipe, RecipePart } from "./recipe.ts"
import { lastSegment } from "./recipe.ts"

/**
 * - `exact`: the input and the output match the recipe.
 * - `adjusted`: same input, different output: the recipe's adjustments changed since the output was recorded.
 * - `drifted`: the upstream folder differs from the recorded input (re-review it, as in `upgrade`).
 * - `blocked`: it cannot be built (no access, or the revision is nowhere to be found).
 */
export type PartState = "exact" | "adjusted" | "drifted" | "blocked"

export interface PartReport {
  readonly to: string
  readonly source: string
  readonly state: PartState
  readonly reason?: string
  /** What was read and what was made, when the part was built. */
  readonly input?: string
  readonly output?: string
}

export interface PluginBuild {
  readonly plugin: string
  readonly parts: ReadonlyArray<PartReport>
  /** The built plugin; absent when a part is blocked. */
  readonly folder?: Folder
  readonly digest?: string
}

export interface PluginRecipe {
  readonly plugin: string
  readonly recipe: Recipe
  /** plugin.json, as the collection holds it. */
  readonly manifest: Uint8Array
}

export interface BuildOptions {
  readonly sources: Readonly<Record<string, Source>>
  /** Every recipe in the collection: links between plugins resolve against all of them. */
  readonly all: ReadonlyArray<PluginRecipe>
  /** Download what the cache lacks (blobs, newer branches, a missing clone). */
  readonly fetch: boolean
}

/** Upstream skill name to placement, per source, over the whole collection (later parts win, as in the legacy CLI). */
export const placements = (all: ReadonlyArray<PluginRecipe>) => {
  const bySource = new Map<string, Map<string, Placement>>()
  for (const { plugin, recipe } of all) {
    for (const p of recipe.parts) {
      const idx = bySource.get(p.source) ?? new Map<string, Placement>()
      idx.set(lastSegment(p.path), { plugin, local: lastSegment(p.to) })
      bySource.set(p.source, idx)
    }
  }
  return bySource
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
const encoder = new TextEncoder()

/** Applies the recipe's adjustments to one part; a string is the reason it cannot be. */
export const adjustPart = (
  folder: Folder,
  local: string,
  ctx: { readonly plugin: string; readonly index: ReadonlyMap<string, Placement>; readonly names: Readonly<Record<string, string>>; readonly description: string | undefined }
): Folder | string => {
  const out: Array<Entry> = []
  for (const e of folder) {
    if (e.mode === "link" || !e.path.endsWith(".md")) {
      out.push(e)
      continue
    }
    const before = decoder.decode(e.data)
    let text = before
    if (e.path === "SKILL.md") {
      const named = setSkillName(text, local)
      if (named === undefined) return "SKILL.md has no frontmatter"
      text = named
    }
    text = adjustMarkdown(text, ctx)
    if (e.path === "SKILL.md" && ctx.description !== undefined) text = setDescription(text, ctx.description)
    out.push(text === before ? e : { ...e, data: encoder.encode(text) })
  }
  return out
}

export const buildPlugins = Effect.fnUntraced(function*(targets: ReadonlyArray<PluginRecipe>, options: BuildOptions) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const cache = yield* cacheDir
  const index = placements(options.all)

  // Per source, once per run: the cache repository, or why there is none.
  const repos = new Map<string, { repo: string; fetched: boolean } | string>()
  const sourceRepo = Effect.fnUntraced(function*(id: string) {
    const known = repos.get(id)
    if (known !== undefined) return known
    const src = options.sources[id]
    let result: { repo: string; fetched: boolean } | string
    if (!src) result = `unknown source ${id} (not in sources.json)`
    else {
      const repo = path.join(cache, src.api ? `${id}.snapshots` : `${id}.git`)
      const present = yield* fs.exists(repo).pipe(Effect.orElseSucceed(() => false))
      if (present) result = { repo, fetched: false }
      else if (src.api) result = "no snapshot in the cache: fetch it with your token (`tbx update`)"
      else if (!options.fetch || !src.url) result = "not in the cache (offline)"
      else {
        result = yield* clone(src.url, repo).pipe(
          Effect.as<{ repo: string; fetched: boolean } | string>({ repo, fetched: true }),
          Effect.catchTag("FetchFailed", (e) => Effect.succeed(`cannot clone: ${e.reason}`))
        )
      }
    }
    repos.set(id, result)
    return result
  })

  const buildPart = Effect.fnUntraced(function*(plugin: string, recipe: Recipe, part: RecipePart) {
    const report = (state: PartState, extra: Partial<PartReport> = {}): PartReport => ({ to: part.to, source: part.source, state, ...extra })
    const at = yield* sourceRepo(part.source)
    if (typeof at === "string") return { report: report("blocked", { reason: at }) }
    const api = options.sources[part.source]?.api !== undefined
    let commit = yield* resolveCommit(at.repo, part.revision)
    if (Option.isNone(commit) && options.fetch && !api && !at.fetched) {
      const ok = yield* fetchBranches(at.repo).pipe(Effect.as(true), Effect.catchTag("FetchFailed", () => Effect.succeed(false)))
      repos.set(part.source, { repo: at.repo, fetched: true })
      if (ok) commit = yield* resolveCommit(at.repo, part.revision)
    }
    if (Option.isNone(commit)) {
      return { report: report("blocked", { reason: `${api ? "snapshot" : "commit"} ${part.revision.slice(0, 7)} is not in the cache${api ? "" : " or upstream"}` }) }
    }
    const read = yield* readFolder(at.repo, commit.value, part.path, { fetch: options.fetch && !api }).pipe(
      Effect.map((r) => ({ ok: true as const, ...r })),
      Effect.catchTag("FolderUnreadable", (e) => Effect.succeed({ ok: false as const, reason: e.reason }))
    )
    if (!read.ok) return { report: report("blocked", { reason: read.reason }) }
    const input = `git:${read.tree}`
    const local = lastSegment(part.to)
    const adjusted = adjustPart(read.folder, local, {
      plugin,
      index: index.get(part.source) ?? new Map(),
      names: recipe.names ?? {},
      description: recipe.descriptions?.[local]
    })
    if (typeof adjusted === "string") return { report: report("blocked", { reason: adjusted, input }) }
    const output = part.output?.startsWith("t0:") ? legacyDigest(adjusted) : digest(adjusted)
    const state: PartState = part.input !== undefined && part.input !== input ? "drifted" : part.output !== undefined && part.output !== output ? "adjusted" : "exact"
    return { report: report(state, { input, output }), folder: adjusted }
  })

  const builds: Array<PluginBuild> = []
  for (const { plugin, recipe, manifest } of targets) {
    const reports: Array<PartReport> = []
    const entries: Array<Entry> = [{ path: "plugin.json", mode: "file", data: manifest }]
    let complete = true
    for (const part of recipe.parts) {
      const r = yield* buildPart(plugin, recipe, part)
      const clash = r.folder?.find((e) => entries.some((x) => x.path === `${part.to}/${e.path}`))
      if (clash) {
        reports.push({ to: part.to, source: part.source, state: "blocked", reason: `${part.to}/${clash.path} is already taken by another part` })
        complete = false
        continue
      }
      reports.push(r.report)
      if (!r.folder) complete = false
      else for (const e of r.folder) entries.push({ ...e, path: `${part.to}/${e.path}` })
    }
    if (!complete) builds.push({ plugin, parts: reports })
    else {
      const folder = entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      builds.push({ plugin, parts: reports, folder, digest: digest(folder) })
    }
  }
  return builds
})

/** Writes a folder to `dir` (which must not exist), through a temporary sibling and a rename. */
export const writeFolder = Effect.fnUntraced(function*(dir: string, folder: Folder) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(dir), { recursive: true })
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`
  yield* fs.remove(tmp, { recursive: true, force: true })
  for (const e of folder) {
    const file = path.join(tmp, ...e.path.split("/"))
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    if (e.mode === "link") yield* fs.symlink(decoder.decode(e.data), file)
    else yield* fs.writeFile(file, e.data, { mode: e.mode === "exec" ? 0o755 : 0o644 })
  }
  yield* fs.rename(tmp, dir)
})
