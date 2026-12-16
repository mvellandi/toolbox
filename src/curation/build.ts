// Build: a plugin from its recipe. Each part is read from the source cache at its revision,
// adjusted (name, links, names, description) and placed at its `to` path; plugin.json is
// added from the collection. Each part is reported as exact, adjusted, drifted or blocked.
import { Effect, FileSystem, Option, Path } from "effect"
import { CliError } from "effect/cli"
import { loadAdapter } from "../acquisition/adapter.ts"
import { buildsDir, cacheDir } from "../acquisition/cache.ts"
import type { Entry, Folder } from "../acquisition/folder.ts"
import { digest, readFolder, under, writeFolder } from "../acquisition/folder.ts"
import { clone, fetchBranches, originIs, resolveCommit } from "../acquisition/git.ts"
import { fetchVendor } from "../acquisition/vendor.ts"
import type { Placement, PluginRecipe, Recipe, RecipePart } from "../store/recipe.ts"
import { buildKey, lastSegment, placements, withoutParts } from "../store/recipe.ts"
import type { Catalog } from "../store/catalog-schema.ts"
import type { Source } from "../store/schema.ts"
import { collectionRoot } from "../store/store.ts"
import type { StoreApi } from "../store/store.ts"
import { adjustMarkdown, builtLinks, setDescription, setSkillName } from "./adjust.ts"
import { authorizeImport } from "./gate.ts"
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
  /** Blocked by the import gate: the collection's catalog has no allow at this input. */
  readonly unapproved?: true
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
  /** Why the plugin is not usable without the parts left out (`BuildOptions.leave`). */
  readonly broken?: string
  /** The links behind `broken`, one per file and skill linked to. */
  readonly gaps?: ReadonlyArray<DanglingLink>
}

/** A built Markdown file that links to a skill left out. */
export interface DanglingLink {
  /** The file, relative to the plugin. */
  readonly file: string
  readonly plugin: string
  readonly skill: string
}

/**
 * The links from built Markdown files of `plugin` to skills in `left` (`<plugin>/<skill>`), in
 * file order and without repeats: what makes a build with parts left out unusable.
 */
export const danglingLinks = (entries: ReadonlyArray<Entry>, plugin: string, left: ReadonlySet<string>): Array<DanglingLink> => {
  const seen = new Set<string>()
  const out: Array<DanglingLink> = []
  for (const e of entries) {
    if (e.mode === "link" || !e.path.endsWith(".md")) continue
    for (const [p, skill] of builtLinks(decoder.decode(e.data), plugin)) {
      const id = `${e.path}\0${p}/${skill}`
      if (!left.has(`${p}/${skill}`) || seen.has(id)) continue
      seen.add(id)
      out.push({ file: e.path, plugin: p, skill })
    }
  }
  return out
}

/** One dangling link as `broken` names it. */
export const describeDangling = (d: DanglingLink, from: string) => `${d.file} links to ${d.plugin === from ? "" : `${d.plugin}/`}${d.skill}`

export interface BuildOptions {
  readonly sources: Readonly<Record<string, Source>>
  /** Every recipe in the collection: links between plugins resolve against all of them. */
  readonly all: ReadonlyArray<PluginRecipe>
  /** Download what the cache lacks (blobs, newer branches, a missing clone, a vendor's current content). */
  readonly fetch: boolean
  /** The collection, for its own vendor adapters. */
  readonly collectionRoot: Option.Option<string>
  /** The collection's catalog: a part without an allow at the input read is not built (the import gate's invariant). */
  readonly catalog: Catalog
  /**
   * Parts to leave out, per plugin, by their `to` path: the parts an install cannot have (see
   * `unavailableParts`). A plugin whose remaining skills link to a part left out is not built.
   */
  readonly leave?: ReadonlyMap<string, ReadonlySet<string>>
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
    if (!src) result = `unknown source ${id} (no catalog entry with a git or api locator)`
    else {
      const repo = path.join(cache, src.api ? `${id}.snapshots` : `${id}.git`)
      let present = yield* fs.exists(repo).pipe(Effect.orElseSucceed(() => false))
      // A cache of another repository under this id is not this source's: replaced when fetching.
      if (present && src.url && !(yield* originIs(repo, src.url).pipe(Effect.orElseSucceed(() => false)))) {
        if (options.fetch) yield* fs.remove(repo, { recursive: true }).pipe(Effect.ignore)
        present = false
      }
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
    const refused = authorizeImport(options.catalog, part.source, [{ path: part.path, input }])
    if (refused.length) return { report: report("blocked", { reason: `not approved in the catalog: ${refused[0]!.reason}`, input, unapproved: true }) }
    const local = lastSegment(part.to)
    const adjusted = adjustPart(read.folder, local, {
      plugin,
      index: index.get(part.source) ?? new Map(),
      names: recipe.names ?? {},
      description: recipe.descriptions?.[local]
    })
    if (typeof adjusted === "string") return { report: report("blocked", { reason: adjusted, input }) }
    const output = digest(adjusted)
    const state: PartState = part.input !== undefined && part.input !== input ? "drifted" : part.output !== undefined && part.output !== output ? "adjusted" : "exact"
    return { report: report(state, { input, output }), folder: adjusted }
  })

  // The skills left out, as [plugin, skill folder], for links that would dangle.
  const leftSkills = new Set<string>()
  for (const [plugin, tos] of options.leave ?? []) for (const to of tos) if (to.startsWith("skills/")) leftSkills.add(`${plugin}/${lastSegment(to)}`)

  const builds: Array<PluginBuild> = []
  for (const target of targets) {
    const { plugin, manifest } = target
    const recipe = withoutParts(target.recipe, options.leave?.get(plugin))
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
    const gaps = leftSkills.size ? danglingLinks(entries, plugin, leftSkills) : []
    if (!complete) builds.push({ plugin, key, parts: reports })
    else if (gaps.length) {
      const broken = `it needs parts that were left out (${[...new Set(gaps.map((g) => describeDangling(g, plugin)))].join("; ")})`
      builds.push({ plugin, key, parts: reports, broken, gaps })
    }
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

/**
 * Builds plugins of several collections, each with its own collection's sources, recipes (for links
 * between siblings) and adapters: the same build that collection alone would make, so the key the
 * install looks up is the key built.
 */
export const buildInCollections = Effect.fnUntraced(function*(
  store: StoreApi,
  plugins: ReadonlyArray<string>,
  options: { readonly fetch: boolean; readonly leave?: ReadonlyMap<string, ReadonlySet<string>> }
) {
  const builds: Array<PluginBuild> = []
  for (const m of store.members) {
    const all = yield* m.recipes
    const targets = all.filter((r) => plugins.includes(r.plugin))
    if (!targets.length) continue
    builds.push(...(yield* buildPlugins(targets, { sources: yield* m.sources, all, fetch: options.fetch, collectionRoot: collectionRoot(m), catalog: yield* m.catalog, ...(options.leave && { leave: options.leave }) })))
  }
  // A plugin in two collections is built once, from the first (as it is read).
  const seen = new Set<string>()
  return builds.filter((b) => (seen.has(b.plugin) ? false : (seen.add(b.plugin), true)))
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
