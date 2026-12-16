// Validate existing fixed selections against staged recipe changes across all listed collections.
import { Effect, Option, Schema } from "effect"
import type { Folder } from "../acquisition/folder.ts"
import { readDiskFolder } from "../acquisition/folder.ts"
import { Recipe } from "../store/recipe.ts"
import type { PluginRecipe } from "../store/recipe.ts"
import { hasSubsets, toolboxPluginName } from "../store/schema.ts"
import { collectionRoot, Store } from "../store/store.ts"
import type { StoreApi } from "../store/store.ts"
import { unavailableParts } from "./availability.ts"
import { buildFailures, buildPlugins } from "./build.ts"
import { classifyGaps, describeGap, linkGaps, projectSelection, resolveSelection, toolboxSelection, wants } from "./selection.ts"
import { selectionFacts } from "./selection-build.ts"
import type { Write } from "./settle.ts"

const decodeRecipe = Schema.decodeUnknownEffect(Schema.fromJsonString(Recipe))

export const affectedSelections = Effect.fnUntraced(function*(
  collections: StoreApi,
  member: StoreApi,
  writes: ReadonlyArray<Write>,
  settled: ReadonlyMap<string, Folder>,
  move?: { readonly from: string; readonly into: string }
) {
  const affected = new Map<string, Write>()
  for (const w of writes) {
    const plugin = w.path.match(/^plugins\/([^/]+)(?:\/recipe\.json)?$/)?.[1]
    if (plugin) affected.set(plugin, w)
  }
  if (!affected.size) return []

  const boxes = []
  for (const m of collections.members) {
    for (const name of yield* m.toolboxNames) {
      const def = yield* m.toolbox(name)
      if (hasSubsets(def) && def.plugins.some((p) => affected.has(toolboxPluginName(p)))) boxes.push({ m, selection: toolboxSelection(def, name) })
    }
  }
  if (!boxes.length) return []

  const before = yield* member.recipes
  const prospective = new Map(before.map((r) => [r.plugin, r]))
  const encode = (data: string | Uint8Array) => typeof data === "string" ? new TextEncoder().encode(data) : data
  for (const [plugin, w] of affected) {
    if (w.data === null) {
      prospective.delete(plugin)
      continue
    }
    const recipe = yield* decodeRecipe(typeof w.data === "string" ? w.data : new TextDecoder().decode(w.data))
    const manifestWrite = writes.find((item) => item.path === `plugins/${plugin}/plugin.json`)?.data
    const manifest = manifestWrite ? encode(manifestWrite) : prospective.get(plugin)!.manifest
    prospective.set(plugin, { plugin, recipe, manifest })
  }
  const next = [...prospective.values()].sort((a, b) => a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : 0)
  const names = new Set(boxes.flatMap(({ selection }) => selection.plugins.map((p) => p.plugin)))
  const facts = yield* selectionFacts(names).pipe(Effect.provideService(Store, collections))
  const localNames = new Set(yield* member.pluginNames)
  const after = facts.map((fact) => {
    if (!affected.has(fact.plugin)) return fact
    const recipe = prospective.get(fact.plugin)
    if (!recipe) {
      const { destinations: _, ...rest } = fact
      return { ...rest, owners: fact.owners.filter((id) => id !== member.id) }
    }
    const owners = localNames.has(fact.plugin) ? fact.owners : [...fact.owners, member.id]
    return { ...fact, owners, destinations: recipe.recipe.parts.map((p) => p.to) }
  })

  const removed = new Map<string, Set<string>>()
  for (const old of before) {
    const retained = new Set(prospective.get(old.plugin)?.recipe.parts.map((p) => p.to))
    const lost = old.recipe.parts.map((p) => p.to).filter((to) => !retained.has(to))
    if (lost.length) removed.set(old.plugin, new Set(lost))
  }
  if (move) {
    // A rewritten link may now point to a destination in an unlisted plugin.
    const moving = before.find((r) => r.plugin === move.from)?.recipe.parts
      .filter((p) => removed.get(move.from)?.has(p.to)).map((p) => p.to)
    if (moving?.length) removed.set(move.into, new Set(moving))
  }

  const members = yield* Effect.forEach(collections.members, (m) => Effect.gen(function*() {
    const local = m.root === member.root
    return { m, local, all: local ? next : yield* m.recipes }
  }))
  const issues: Array<string> = []
  for (const { m, selection } of boxes) {
    const label = `toolbox ${selection.name} (${m.root})`
    if (move && selection.plugins.some((p) => p.plugin === move.from && p.mode === "whole") &&
      !selection.plugins.some((p) => p.plugin === move.into && p.mode === "whole")) {
      issues.push(`${label}: moving these skills would require changing its definition`)
      continue
    }
    const resolution = resolveSelection([selection], after)
    if (resolution.problems.length) {
      issues.push(...resolution.problems.map((p) => `${label}: ${p.message}`))
      continue
    }
    const included = resolution.plugins.map((p) => p.plugin)
    const unavailable = yield* Effect.forEach(members, ({ m, all }) => unavailableParts(included, undefined, wants(resolution)).pipe(
      Effect.provideService(Store, { ...m, recipes: Effect.succeed(all) })))
    const projection = projectSelection(resolution, unavailable.flat())
    const exclusions = new Map(projection.excluded)
    for (const [plugin, paths] of removed) {
      const wanted = resolution.plugins.find((p) => p.plugin === plugin)?.parts ?? []
      const missing = [...paths].filter((to) => !wanted.includes(to))
      if (missing.length) exclusions.set(plugin, new Set([...(exclusions.get(plugin) ?? []), ...missing]))
    }
    if (!exclusions.size) continue
    const checked = { ...projection, excluded: exclusions, leave: new Map([...projection.leave, ...[...exclusions].map(([p, tos]): [string, ReadonlySet<string>] =>
      [p, new Set([...(projection.leave.get(p) ?? []), ...tos])])]) }
    const contents: Array<{ plugin: string; folder: Folder }> = []
    for (const { m, local, all } of members) {
      const fromCache: Array<PluginRecipe> = []
      const owned = new Set(yield* m.pluginNames)
      for (const plugin of included) {
        if (checked.skip.has(plugin)) continue
        let folder = local ? settled.get(plugin) : undefined
        const recipe = all.find((r) => r.plugin === plugin)
        if (!folder && (owned.has(plugin) || recipe)) {
          // A changed placement changes the cache key; settle supplies those fresh folders.
          const dir = yield* m.contentsDir(plugin, checked.leave.get(plugin)).pipe(Effect.option)
          if (Option.isSome(dir) && Option.isSome(dir.value)) folder = yield* readDiskFolder(dir.value.value)
          else if (recipe) fromCache.push(recipe)
        }
        if (folder) {
          const leave = checked.leave.get(plugin)
          contents.push({ plugin, folder: leave ? folder.filter((e) => ![...leave].some((to) => e.path === to || e.path.startsWith(to + "/"))) : folder })
        }
      }
      if (!fromCache.length) continue
      const builds = yield* buildPlugins(fromCache, { all, sources: yield* m.sources, catalog: yield* m.catalog,
        collectionRoot: collectionRoot(m), fetch: false, leave: checked.leave })
      for (const b of builds) {
        if (b.folder) contents.push({ plugin: b.plugin, folder: b.folder })
        else if (b.gaps) issues.push(...classifyGaps(b.plugin, b.gaps, checked).filter((g) => g.cause === "excluded").map((g) => `${label}: ${describeGap(g)}`))
        else issues.push(...buildFailures(b).map((why) => `${label}: cannot verify its selection: ${why}`))
      }
    }
    issues.push(...linkGaps(contents, checked).filter((g) => g.cause === "excluded").map((g) => `${label}: ${describeGap(g)}`))
  }
  return issues
})
