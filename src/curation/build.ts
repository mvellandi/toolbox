// Build: a plugin from its recipe. Each part is read from the source cache at its revision,
// adjusted (name, links, names, description) and placed at its `to` path; plugin.json is
// added from the collection. Each part is reported as exact, adjusted, drifted or blocked.
import { Effect, FileSystem, Option, Path } from "effect"
import { CliError } from "effect/cli"
import { loadAdapter } from "../acquisition/adapter.ts"
import { buildsDir, cacheDir } from "../acquisition/cache.ts"
import type { Entry, Folder } from "../acquisition/folder.ts"
import { digest, legacyDigest, readFolder, under, writeFolder } from "../acquisition/folder.ts"
import { clone, fetchBranches, resolveCommit } from "../acquisition/git.ts"
import { fetchVendor } from "../acquisition/vendor.ts"
import type { Placement, PluginRecipe, Recipe, RecipePart } from "../store/recipe.ts"
import { buildKey, lastSegment, placements } from "../store/recipe.ts"
import type { Source } from "../store/schema.ts"
import { adjustMarkdown, setDescription, setSkillName } from "./adjust.ts"
import { inspect } from "../packages/inspect.ts"
import type { Problem } from "../packages/problem.ts"
import { errors, render } from "../packages/problem.ts"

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
  /** The cache key (see `buildKey`): builds/<plugin>/<key>. */
  readonly key: string
  readonly parts: ReadonlyArray<PartReport>
  /** The built plugin; absent when a part is blocked or the plugin has errors. */
  readonly folder?: Folder
  readonly digest?: string
  /** What the check of the built plugin found (an Agent Plugin, with valid skills). */
  readonly problems?: ReadonlyArray<Problem>
}

export interface BuildOptions {
  readonly sources: Readonly<Record<string, Source>>
  /** Every recipe in the collection: links between plugins resolve against all of them. */
  readonly all: ReadonlyArray<PluginRecipe>
  /** Download what the cache lacks (blobs, newer branches, a missing clone, a vendor's current content). */
  readonly fetch: boolean
  /** The collection, for its own vendor adapters (None for a legacy store). */
  readonly collectionRoot: Option.Option<string>
}

/** The message a typed error prints, for a part's reason. */
export const describe = (e: unknown) => {
  const m = (e as Record<PropertyKey, unknown>)[CliError.userMessage]
  return typeof m === "string" ? m : String((e as { message?: unknown }).message ?? e)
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

  // A vendor's current content, fetched with the user's token: once per source and run.
  const vendorFetch = (id: string, adapterId: string) =>
    loadAdapter(adapterId, options.collectionRoot).pipe(
      Effect.flatMap((a) => fetchVendor(id, a.adapter)),
      Effect.map((r): { repo: string; fetched: boolean } | string => ({ repo: r.repo, fetched: true })),
      Effect.catch((e) => Effect.succeed(describe(e)))
    )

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
      else if (src.api) {
        result = options.fetch ? yield* vendorFetch(id, src.api) : "no snapshot in the cache (offline)"
      } else if (!options.fetch || !src.url) result = "not in the cache (offline)"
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
    // A vendor snapshot that is not here: fetch the vendor's current content, which counts only if it
    // is what the recipe recorded (its input); otherwise it is drifted, and not built until reviewed.
    let vendorHead = false
    if (Option.isNone(commit) && options.fetch && !at.fetched) {
      if (api) {
        const src = options.sources[part.source]!
        const r = yield* vendorFetch(part.source, src.api!)
        repos.set(part.source, typeof r === "string" ? r : { repo: at.repo, fetched: true })
        if (typeof r === "string") return { report: report("blocked", { reason: r }) }
      } else {
        const ok = yield* fetchBranches(at.repo).pipe(Effect.as(true), Effect.catchTag("FetchFailed", () => Effect.succeed(false)))
        repos.set(part.source, { repo: at.repo, fetched: true })
        if (ok) commit = yield* resolveCommit(at.repo, part.revision)
      }
    }
    const now = repos.get(part.source)
    if (Option.isNone(commit) && api && typeof now === "object" && now.fetched) {
      commit = yield* resolveCommit(at.repo, "HEAD")
      vendorHead = true
    }
    if (Option.isNone(commit)) {
      return { report: report("blocked", { reason: `${api ? "snapshot" : "commit"} ${part.revision.slice(0, 7)} is not in the cache${api ? (options.fetch ? "" : " (offline)") : " or upstream"}` }) }
    }
    const read = yield* readFolder(at.repo, commit.value, part.path, { fetch: options.fetch && !api }).pipe(
      Effect.map((r) => ({ ok: true as const, ...r })),
      Effect.catchTag("FolderUnreadable", (e) => Effect.succeed({ ok: false as const, reason: e.reason }))
    )
    if (!read.ok) return { report: report("blocked", { reason: read.reason }) }
    const input = `git:${read.tree}`
    if (vendorHead && part.input !== input) {
      return { report: report("drifted", { input, reason: "the vendor's current version differs from the reviewed one; review it with `tbx upgrade`" }) }
    }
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
      const clash = r.folder?.find((e) => entries.some((x) => x.path === under(part.to, e.path)))
      if (clash) {
        reports.push({ to: part.to, source: part.source, state: "blocked", reason: `${under(part.to, clash.path)} is already taken by another part` })
        complete = false
        continue
      }
      reports.push(r.report)
      if (!r.folder) complete = false
      else for (const e of r.folder) entries.push({ ...e, path: under(part.to, e.path) })
    }
    const key = buildKey(manifest, recipe, index)
    if (!complete) builds.push({ plugin, key, parts: reports })
    else {
      const folder = entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      // A plugin that would install badly fails here, not at `use`.
      const problems = inspect(folder, { built: true }).problems
      if (errors(problems).length) builds.push({ plugin, key, parts: reports, problems })
      else builds.push({ plugin, key, parts: reports, folder, digest: digest(folder), ...(problems.length && { problems }) })
    }
  }
  return builds
})

/** Puts each complete build in the cache, at builds/<plugin>/<key> (kept when already there). */
export const cacheBuilds = Effect.fnUntraced(function*(builds: ReadonlyArray<PluginBuild>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cache = yield* buildsDir
  for (const b of builds) {
    if (!b.folder) continue
    const dir = path.join(cache, b.plugin, b.key)
    if (!(yield* fs.exists(dir))) yield* writeFolder(dir, b.folder)
  }
})

/** Why a build has no folder: its blocked or drifted parts, and the errors of the built plugin. */
export const buildFailures = (b: PluginBuild) => [
  ...b.parts.filter((p) => p.state === "blocked" || p.state === "drifted").map((p) => `${b.plugin}/${p.to} (${p.source}): ${p.state}${p.reason ? `: ${p.reason}` : ""}`),
  ...errors(b.problems ?? []).map((x) => `${b.plugin}: ${render(x)}`)
]

export const stateCounts = (b: PluginBuild) => {
  const n = new Map<string, number>()
  for (const p of b.parts) n.set(p.state, (n.get(p.state) ?? 0) + 1)
  return [...n].map(([state, k]) => `${k} ${state}`).join(", ")
}
