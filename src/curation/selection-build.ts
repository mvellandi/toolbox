// Selection against the collection: reads the facts the pure resolver needs, checks availability
// of wanted parts only, finds or makes the builds a selection needs (the cache key leaves out
// intentional exclusions and unavailable parts alike) and checks links across the selected set,
// cached builds included.
import { Effect, FileSystem, Option, Path } from "effect"
import { cacheDir } from "../acquisition/cache.ts"
import { digest, readDiskFolder } from "../acquisition/folder.ts"
import type { Folder } from "../acquisition/folder.ts"
import { objectId, originIs } from "../acquisition/git.ts"
import { inspect } from "../packages/inspect.ts"
import { errors, render } from "../packages/problem.ts"
import type { ToolboxDefinition } from "../store/schema.ts"
import type { RecipePart } from "../store/recipe.ts"
import type { StoreApi } from "../store/store.ts"
import { Store } from "../store/store.ts"
import { unavailableParts } from "./availability.ts"
import { buildFailures, buildInCollections, cacheBuilds } from "./build.ts"
import { authorizeImport, refusalLines } from "./gate.ts"
import type { LinkGap, PluginFacts, Projection, Resolution } from "./selection.ts"
import { classifyGaps, linkGaps, projectSelection, resolveSelection, toolboxSelection, wants } from "./selection.ts"

const retainedInput = Effect.fnUntraced(function*(owner: StoreApi, p: RecipePart) {
  if (p.input !== undefined) return p.input
  const src = (yield* owner.sources)[p.source]
  if (!src) return undefined
  const path = yield* Path.Path
  const repo = path.join(yield* cacheDir, src.api ? `${p.source}.snapshots` : `${p.source}.git`)
  if (src.url && !(yield* originIs(repo, src.url).pipe(Effect.orElseSucceed(() => false)))) return undefined
  const id = yield* objectId(repo, p.revision, p.path).pipe(Effect.orElseSucceed(() => Option.none()))
  return Option.isSome(id) ? `git:${id.value}` : undefined
})

/** The facts of these plugins in every collection read, for `resolveSelection`. */
export const selectionFacts = Effect.fnUntraced(function*(plugins: Iterable<string>) {
  const store = yield* Store
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = new Set(plugins)
  const members = yield* Effect.forEach(store.members, (member) => Effect.gen(function*() {
    const names = new Set((yield* member.pluginNames).filter((n) => named.has(n)))
    const recipes = names.size ? yield* member.recipes : []
    return { member, names, recipes: new Map(recipes.map((r) => [r.plugin, r.recipe])) }
  }))
  const out: Array<PluginFacts> = []
  for (const plugin of named) {
    const owners: Array<string> = []
    let destinations: ReadonlyArray<string> | undefined
    let servers = false
    for (const { member, names, recipes } of members) {
      if (!names.has(plugin)) continue
      owners.push(member.id)
      if (owners.length > 1) continue
      destinations = recipes.get(plugin)?.parts.map((p) => p.to)
      servers = yield* fs.exists(path.join(member.root, "plugins", plugin, "mcp.json")).pipe(Effect.orElseSucceed(() => false))
    }
    out.push({ plugin, owners, servers, ...(destinations && { destinations }) })
  }
  return out
})

export const resolveDefinitions = Effect.fnUntraced(function*(definitions: ReadonlyArray<ToolboxDefinition>) {
  const boxes = definitions.map((d) => toolboxSelection(d))
  const facts = yield* selectionFacts(boxes.flatMap((b) => b.plugins.map((p) => p.plugin)))
  return resolveSelection(boxes, facts)
})

export interface PreparedSelection {
  readonly projection: Projection
  /** Plugins not installed: nothing selected is available, or a link needs an unavailable skill. */
  readonly skip: ReadonlySet<string>
  /** The folder each installed plugin's contents are in (a build in the cache, or an authored plugin's folder). */
  readonly dirs: ReadonlyMap<string, string>
  /** Plugins built now (cold) and found in the cache (warm). */
  readonly built: ReadonlyArray<string>
  readonly cached: ReadonlyArray<string>
  /** Required builds absent from the cache when preparing for a read-only command. */
  readonly unbuilt: ReadonlyArray<string>
  /** Validated package files, including memory-only builds. */
  readonly contents: ReadonlyMap<string, Folder>
  /** Why builds failed (blocked or drifted parts, plugin errors): refuse before writing. */
  readonly blocked: ReadonlyArray<string>
  /** Links to skills left out. An `excluded` gap blocks the selection; an `unavailable` one skips its plugin. */
  readonly gaps: ReadonlyArray<LinkGap>
}

/**
 * Prepares what a resolution installs: availability of wanted parts, builds (made and cached when
 * missing; offline unless `fetch`) and link checks over fresh and cached builds alike. Never asks
 * about a part that is left out on purpose. Memory-only builds can validate cold previews offline.
 */
export const prepareSelection = Effect.fnUntraced(function*(r: Resolution, options: {
  readonly fetch: boolean
  readonly build?: false | "memory"
  readonly selective?: boolean
}) {
  const store = yield* Store
  const names = r.plugins.map((p) => p.plugin)
  const wanted = wants(r)
  const unavailable = yield* Effect.forEach(store.members, (member) =>
    unavailableParts(names, undefined, wanted).pipe(Effect.provideService(Store, member)))
  const projection = projectSelection(r, unavailable.flat())
  const dirOf = (plugin: string) =>
    store.contentsDir(plugin, projection.leave.get(plugin)).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.catchTag("PluginNotBuilt", () => Effect.succeed(undefined))
    )
  const dirs = new Map<string, string>()
  const cached: Array<string> = []
  const missing: Array<string> = []
  const blocked: Array<string> = []
  const contents: Array<{ plugin: string; folder: Folder }> = []
  const selective = options.selective ?? (r.plugins.some((p) => p.mode === "only") || r.overlaps.length > 0)
  for (const selected of r.plugins) {
    const n = selected.plugin
    if (projection.skip.has(n)) continue
    const dir = yield* dirOf(n)
    if (dir === undefined) missing.push(n)
    else {
      if (selective && selected.kind === "recipe") {
        const owner = Option.getOrThrow(yield* store.memberOf("plugin", n))
        const recipe = (yield* owner.recipes).find((r) => r.plugin === n)!.recipe
        const parts = recipe.parts.filter((p) => !projection.leave.get(n)?.has(p.to))
        // Legacy recipes without input hashes can still identify the cached commit's tree offline.
        const inputs = yield* Effect.forEach(parts, (p) => retainedInput(owner, p))
        if (inputs.some((input) => input === undefined)) {
          missing.push(n)
          continue
        }
        const catalog = yield* owner.catalog
        const refused = parts.flatMap((p, i) => refusalLines(p.source, authorizeImport(catalog, p.source, [{ path: p.path, input: inputs[i] }])))
        if (refused.length) {
          blocked.push(...refused.map((why) => `${n}: ${why}`))
          continue
        }
      }
      const folder = yield* readDiskFolder(dir)
      if (selective) blocked.push(...errors(inspect(folder, { built: true }).problems).map((p) => `${n}: ${render(p)}`))
      if (selected.mode === "only") {
        const expected = selected.parts.filter((to) => !projection.leave.get(n)?.has(to))
        const outside = folder.find((e) => e.path !== "plugin.json" && !expected.some((to) => e.path.startsWith(to + "/")))
        const absent = expected.find((to) => !folder.some((e) => e.path === to + "/SKILL.md"))
        if (outside || absent) blocked.push(`${n}: cached build disagrees with the selection (${outside ? `unexpected ${outside.path}` : `missing ${absent}/SKILL.md`})`)
      }
      contents.push({ plugin: n, folder })
      dirs.set(n, dir)
      cached.push(n)
    }
  }
  const builds = missing.length && options.build !== false ? yield* buildInCollections(store, missing, {
    fetch: options.build !== "memory" && options.fetch, leave: projection.leave
  }) : []
  if (builds.length && options.build !== "memory") yield* cacheBuilds(builds)
  blocked.push(...builds.filter((b) => !b.folder && !b.gaps).flatMap(buildFailures))
  const gaps: Array<LinkGap> = builds.flatMap((b) => (b.gaps ? classifyGaps(b.plugin, b.gaps, projection) : []))
  for (const b of builds) {
    if (!b.folder) continue
    const dir = yield* dirOf(b.plugin)
    if (dir !== undefined) {
      const folder = yield* readDiskFolder(dir)
      // When a cache key already existed but its input had to be revalidated, use the same
      // bytes for the checks as the installer will read.
      if (selective && b.digest !== digest(folder)) blocked.push(`${b.plugin}: cached build differs from the verified build`)
      contents.push({ plugin: b.plugin, folder })
      dirs.set(b.plugin, dir)
    } else if (options.build === "memory") {
      contents.push({ plugin: b.plugin, folder: b.folder })
    }
  }
  gaps.push(...linkGaps(contents, projection))
  const skip = new Set(projection.skip)
  for (const g of gaps) if (g.cause === "unavailable") skip.add(g.from)
  let recheck = skip.size > projection.skip.size
  while (recheck) {
    const leave = new Map(projection.leave)
    for (const p of r.plugins) if (skip.has(p.plugin)) leave.set(p.plugin, new Set([...p.parts, ...p.excluded]))
    const dependents = linkGaps(contents, { ...projection, leave, skip }).filter((g) => g.cause === "unavailable")
    for (const g of dependents) skip.add(g.from)
    gaps.push(...dependents)
    recheck = dependents.length > 0
  }
  // In the selection's order, whether a plugin was built now or found.
  const ordered = new Map(names.filter((n) => !skip.has(n) && dirs.has(n)).map((n) => [n, dirs.get(n)!]))
  return { projection, skip, dirs: ordered,
    contents: new Map(contents.filter(({ plugin }) => !skip.has(plugin)).map(({ plugin, folder }) => [plugin, folder])),
    built: builds.filter((b) => b.folder).map((b) => b.plugin), cached, unbuilt: options.build === false ? missing : [], blocked, gaps } satisfies PreparedSelection
})
