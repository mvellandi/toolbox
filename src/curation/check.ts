// `tbx check`: is the collection consistent? Every file decodes (strictly, so a misspelled key
// shows), references resolve, every plugin builds from the cache and passes the package check,
// and toolboxes keep within their description budget. Offline; it writes only to the build cache.
import { Effect, FileSystem, Option, Path, Result, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { bundledAdapterIds } from "../acquisition/adapter.ts"
import { readDiskFolder } from "../acquisition/folder.ts"
import { serverProblem } from "../harness/mcp.ts"
import { inspect } from "../packages/inspect.ts"
import type { Problem } from "../packages/problem.ts"
import { error, fromSchemaError, under, warning } from "../packages/problem.ts"
import { Recipe } from "../store/recipe.ts"
import { accessOf, hasSubsets, ServerDefinition, ToolboxDefinition, toolboxPluginName } from "../store/schema.ts"
import { COLLECTION_FILE, CollectionFile, collectionRoot, Store } from "../store/store.ts"
import type { StoreApi } from "../store/store.ts"
import { unavailableParts } from "./availability.ts"
import { buildPlugins, cacheBuilds } from "./build.ts"
import type { Catalog, CatalogOverlap, CatalogRecord } from "../store/catalog-schema.ts"
import { CatalogCategories, CatalogEntry, CatalogOverlap as OverlapSchema, CatalogUpstream, SERVER_PART, sourcesOf } from "../store/catalog-schema.ts"
import { authorizeImport, inScope, partsOf, refusalLines, serverInput } from "./gate.ts"
import { descriptionChars } from "./contents.ts"
import { describeGap } from "./selection.ts"
import { prepareSelection, resolveDefinitions } from "./selection-build.ts"

/** Above this, a toolbox is too big to combine with another in one project (docs/sources.md, rule 4). */
export const TOOLBOX_DESCRIPTION_TARGET = 7000

/**
 * `others`: when the config lists several collections, the plugins the other ones have and the
 * plugins their toolboxes use: a toolbox may name a plugin of another collection, and a plugin
 * used only there is not "in no toolbox".
 */
export const checkCollection = Effect.fn("checkCollection")(function*(others?: { readonly union: StoreApi; readonly plugins: ReadonlySet<string>; readonly used: ReadonlySet<string> }) {
  const store = yield* Store
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const problems: Array<Problem> = []
  const root = store.root

  // Files, decoded strictly: an unknown key is most likely a misspelling.
  const decodeFile = Effect.fnUntraced(function*<S extends Schema.ConstraintDecoder<unknown>>(rel: string, schema: S, strict = true) {
    let raw: unknown
    try {
      raw = JSON.parse(yield* fs.readFileString(path.join(root, rel)))
    } catch {
      problems.push(error(rel, "not valid JSON"))
      return Option.none<S["Type"]>()
    }
    const r = Schema.decodeUnknownResult(schema, { errors: "all", onExcessProperty: strict ? "error" : "ignore" })(raw)
    if (Result.isFailure(r)) {
      problems.push(...fromSchemaError(r.failure, rel))
      return Option.none<S["Type"]>()
    }
    return Option.some(r.success)
  })
  const jsonFiles = (dir: string) =>
    fs.readDirectory(path.join(root, dir)).pipe(Effect.map((fs) => fs.filter((f) => f.endsWith(".json")).sort()), Effect.orElseSucceed(() => [] as Array<string>))

  yield* decodeFile(COLLECTION_FILE, CollectionFile)
  // Vendor adapters decide where a token goes: an imported collection's are never used, and one
  // that replaces tbx's own is worth a look.
  for (const f of yield* jsonFiles("adapters")) {
    const id = f.slice(0, -5)
    if (Option.isSome(store.from)) problems.push(warning(`adapters/${f}`, "not used: this collection was imported, and only tbx's own adapters and those of a collection you created are used"))
    else if (bundledAdapterIds.includes(id)) problems.push(warning(`adapters/${f}`, `replaces tbx's own adapter ${id}; tokens for sources using it go where this file says`))
  }
  if (yield* fs.exists(path.join(root, "sources.json"))) problems.push(warning("sources.json", "no longer read: sources are catalog entries with a git or api locator (catalog/<id>/entry.json); delete the file"))
  // The catalog, decoded strictly file by file: what decodes is what the gate reads below.
  const catalog = yield* checkCatalog(decodeFile, problems)
  const sources = sourcesOf(catalog)
  for (const [id, src] of Object.entries(sources)) {
    if (/^proprietary\b/i.test(src.license ?? "") && accessOf(src) === "public") problems.push(warning(`catalog/${id}/entry.json`, `the license is proprietary but access is public; set "access": "premium" or "private"`))
  }

  const pluginNames = yield* store.pluginNames
  const toolboxes: Array<ToolboxDefinition> = []
  for (const f of yield* jsonFiles("toolboxes")) {
    const rel = `toolboxes/${f}`
    const t = yield* decodeFile(rel, ToolboxDefinition)
    if (Option.isNone(t)) continue
    if (t.value.name !== f.slice(0, -5)) problems.push(error(rel, `name ${t.value.name} differs from the file name; projects pin the file name`))
    if (!hasSubsets(t.value)) {
      const names = t.value.plugins.map(toolboxPluginName)
      for (const p of names) if (!pluginNames.includes(p) && !others?.plugins.has(p)) problems.push(error(rel, `unknown plugin ${p}${others ? " (in no listed collection)" : ""}`))
      const dup = names.filter((p, i) => names.indexOf(p) !== i)
      if (dup.length) problems.push(warning(rel, `plugin listed twice: ${[...new Set(dup)].join(", ")}`))
    }
    toolboxes.push({ ...t.value, name: f.slice(0, -5) })
  }
  const used = new Set([...toolboxes.flatMap((t) => t.plugins.map(toolboxPluginName)), ...(others?.used ?? [])])
  for (const p of pluginNames) if (!used.has(p)) problems.push(warning(`plugins/${p}`, "in no toolbox (`tbx add-plugin <toolbox> <plugin>`, or drop it)"))

  // Recipes: their sources exist and their parts do not collide. Authored plugins: the package check on disk.
  const withRecipe = new Set<string>()
  for (const p of pluginNames) {
    const rel = `plugins/${p}/recipe.json`
    if (!(yield* fs.exists(path.join(root, rel)))) {
      const folder = yield* readDiskFolder(path.join(root, "plugins", p))
      problems.push(...under(`plugins/${p}`, inspect(folder, { built: true }).problems))
      continue
    }
    withRecipe.add(p)
    const r = yield* decodeFile(rel, Recipe)
    if (Option.isNone(r)) continue
    for (const id of new Set([...r.value.parts.map((x) => x.source), ...(r.value.follows ? [r.value.follows.source] : [])])) {
      if (!(id in sources)) problems.push(error(rel, catalog.entries.get(id)?.entry.decision?.state === "deny" ? `source ${id} is denied in the catalog` : `unknown source ${id} (no catalog entry with a git or api locator)`))
    }
    const tos = r.value.parts.map((x) => x.to)
    for (const to of new Set(tos.filter((t, i) => tos.indexOf(t) !== i))) problems.push(error(rel, `two parts go to ${to}`))
    // The import gate's invariant: every part has an allow at its recorded input (a part without one is checked when it is built).
    for (const x of r.value.parts) {
      if (x.input === undefined) continue
      for (const line of refusalLines(x.source, authorizeImport(catalog, x.source, [{ path: x.path, input: x.input }]))) problems.push(error(rel, `${x.to}: not approved: ${line}`))
    }
  }

  // Every recipe builds from the cache, and the built plugin passes the package check.
  const all = (yield* store.recipes).filter((r) => withRecipe.has(r.plugin))
  const builds = yield* buildPlugins(all, { sources, all, fetch: false, collectionRoot: collectionRoot(store), catalog })
  const recorded = new Set(all.flatMap((r) => r.recipe.parts.filter((p) => p.input !== undefined).map((p) => `${r.plugin}\0${p.to}`)))
  yield* cacheBuilds(builds)
  // A part this user has no access to (premium without a token, private not here) is not a problem of the collection.
  const unavailable = new Set((yield* unavailableParts(all.map((r) => r.plugin), sources)).map((l) => `${l.plugin}\0${l.to}`))
  for (const b of builds) {
    const at = `plugins/${b.plugin}`
    for (const p of b.parts) {
      const where = `${at}: ${p.to}`
      if (p.state === "blocked" && unavailable.has(`${b.plugin}\0${p.to}`)) continue
      // Reported above, from the recorded input.
      if (p.unapproved && recorded.has(`${b.plugin}\0${p.to}`)) continue
      if (p.state === "blocked") {
        const offline = /offline|not in the cache/.test(p.reason ?? "")
        problems.push(offline ? warning(where, `not in the source cache; run \`tbx build\` (${p.reason})`) : error(where, p.reason ?? "cannot be built"))
      } else if (p.state === "drifted") problems.push(warning(where, "upstream differs from the recorded input; review it with `tbx upgrade`"))
      else if (p.state === "adjusted") problems.push(warning(where, `built contents differ from the recorded output; run \`tbx adapt ${b.plugin}\``))
    }
    problems.push(...under(at, b.problems ?? []))
  }

  // Toolboxes: within the description budget, and no skill name in two of their plugins.
  const built = new Set(builds.filter((b) => b.folder).map((b) => b.plugin))
  const ready = (p: string) => built.has(p) || !withRecipe.has(p)
  for (const t of toolboxes) {
    const file = `toolboxes/${t.name}.json`
    const fixed = hasSubsets(t)
    const reader = fixed ? others?.union ?? store : store
    const prepared = fixed ? yield* Effect.gen(function*() {
      const resolution = yield* resolveDefinitions([t])
      problems.push(...resolution.problems)
      if (resolution.problems.length) return undefined
      const found = yield* prepareSelection(resolution, { fetch: false, selective: true })
      problems.push(...found.blocked.map((why) => (/offline|not in the cache/.test(why) ? warning : error)(file, why)))
      problems.push(...found.gaps.filter((g) => g.cause === "excluded").map((g) => error(file, describeGap(g))))
      return found
    }).pipe(Effect.provideService(Store, reader), Effect.catch((e) => Effect.sync(() => {
      problems.push(error(file, e.message))
      return undefined
    }))) : undefined
    if (fixed && !prepared) continue
    const plugins = prepared ? [...prepared.dirs.keys()] : t.plugins.map(toolboxPluginName).filter((p) => pluginNames.includes(p))
    if (!fixed && !plugins.every(ready)) continue
    const leave = prepared?.projection.leave
    const chars = yield* descriptionChars(plugins, leave).pipe(Effect.provideService(Store, reader), Effect.option)
    if (Option.isSome(chars) && chars.value > TOOLBOX_DESCRIPTION_TARGET) problems.push(warning(file, `skill descriptions: ${chars.value} characters, above ${TOOLBOX_DESCRIPTION_TARGET}: too big to combine with another toolbox`))
    const owner = new Map<string, string>()
    for (const p of plugins) {
      const plugin = yield* reader.plugin(p, leave?.get(p)).pipe(Effect.orElseSucceed(() => Option.none()))
      for (const k of Option.isSome(plugin) ? plugin.value.skills : []) {
        const other = owner.get(k.name)
        if (other) problems.push(warning(`toolboxes/${t.name}.json`, `skill ${k.name} is in ${other} and ${p}: agents see two skills of one name`))
        else owner.set(k.name, p)
      }
    }
  }

  // Project MCP servers.
  for (const f of yield* jsonFiles("servers")) {
    const rel = `servers/${f}`
    const d = yield* decodeFile(rel, ServerDefinition, false)
    if (Option.isNone(d)) continue
    if (d.value.name !== f.slice(0, -5)) problems.push(warning(rel, `name ${d.value.name} differs from the file name`))
    const why = serverProblem(d.value.server)
    if (why) problems.push(error(rel, `server: ${why}`))
    const id = f.slice(0, -5)
    for (const line of refusalLines(id, authorizeImport(catalog, id, [{ path: SERVER_PART, input: serverInput(d.value) }]))) problems.push(error(rel, `not approved: ${line}`))
  }
  return problems
})

type DecodeFile = <S extends Schema.ConstraintDecoder<unknown>>(rel: string, schema: S, strict?: boolean) => Effect.Effect<Option.Option<S["Type"]>, PlatformError>

/**
 * `catalog/`: each file decodes strictly; folder names are ids; categories, overlaps and trials
 * name what exists; part paths lie inside the entry's scope; a decision on `basis: review`
 * approves the input that was reviewed; review.md sections have review records. Returns what decoded.
 */
const checkCatalog = Effect.fnUntraced(function*(decodeFile: DecodeFile, problems: Array<Problem>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = (yield* Store).root
  const dir = path.join(root, "catalog")
  const exists = (rel: string) => fs.exists(path.join(root, rel)).pipe(Effect.orElseSucceed(() => false))
  const names = yield* fs.readDirectory(dir).pipe(Effect.map((n) => [...n].sort()), Effect.orElseSucceed(() => [] as Array<string>))
  const entries = new Map<string, CatalogRecord>()
  for (const name of names) {
    if (name === "overlaps" || name.endsWith(".json") || name.startsWith(".")) continue
    const at = `catalog/${name}`
    if (!(yield* exists(`${at}/entry.json`))) {
      problems.push(warning(at, "no entry.json"))
      continue
    }
    const entry = yield* decodeFile(`${at}/entry.json`, CatalogEntry)
    if (Option.isNone(entry)) continue
    if (entry.value.id !== name) problems.push(error(`${at}/entry.json`, `id ${entry.value.id} differs from the folder name`))
    const upstream = (yield* exists(`${at}/upstream.json`)) ? Option.getOrUndefined(yield* decodeFile(`${at}/upstream.json`, CatalogUpstream)) : undefined
    const review = (yield* exists(`${at}/review.md`)) ? yield* fs.readFileString(path.join(root, at, "review.md")).pipe(Effect.orElseSucceed(() => "")) : undefined
    entries.set(entry.value.id, { entry: entry.value, upstream, review })
  }
  const categories = (yield* exists("catalog/categories.json")) ? Option.match(yield* decodeFile("catalog/categories.json", CatalogCategories), { onNone: () => ({}), onSome: (c) => c.categories }) : {}
  const overlaps = new Map<string, CatalogOverlap>()
  const overlapFiles = yield* fs.readDirectory(path.join(dir, "overlaps")).pipe(Effect.map((n) => n.filter((f) => f.endsWith(".json")).sort()), Effect.orElseSucceed(() => [] as Array<string>))
  for (const f of overlapFiles) {
    const o = yield* decodeFile(`catalog/overlaps/${f}`, OverlapSchema)
    if (Option.isSome(o)) overlaps.set(f.slice(0, -5), o.value)
  }

  for (const [id, r] of entries) {
    const rel = `catalog/${id}/entry.json`
    const e = r.entry
    for (const c of e.categories) if (!(c in categories)) problems.push(error(rel, `unknown category ${c} (not in catalog/categories.json)`))
    for (const [p, part] of Object.entries(e.parts)) {
      if (!inScope(e, p)) problems.push(error(rel, `part ${p} is outside the entry's scope`))
      const d = part.decision
      if (d?.state === "allow" && d.basis !== "upgrade") {
        if (!part.review) problems.push(error(rel, `part ${p}: allowed on basis review, with no review record`))
        else if (part.review.input !== d.input) problems.push(error(rel, `part ${p}: allowed at another input than the one reviewed (use \`tbx catalog reviewed\`, then \`tbx catalog allow\`)`))
      }
      if (d?.state === "allow" && !d.input && p !== "." ) problems.push(error(rel, `part ${p}: an allow names the input it approves`))
    }
    const known = new Set(partsOf(r))
    for (const t of e.trials ?? []) for (const p of t.parts) if (!known.has(p)) problems.push(error(rel, `trial ${t.date}: unknown part ${p}`))
    for (const m of (r.review ?? "").matchAll(/^## (.+?)\s*$/gm)) {
      const p = m[1]!.replace(/^`|`$/g, "")
      if (known.has(p) && !e.parts[p]?.review) problems.push(warning(`catalog/${id}/review.md`, `section ${p} has no review record in entry.json (\`tbx catalog reviewed ${id} ${p}\`)`))
    }
  }
  for (const [name, o] of overlaps) {
    for (const ref of o.parts) {
      const colon = ref.indexOf(":")
      const r = entries.get(ref.slice(0, colon))
      if (!r) problems.push(error(`catalog/overlaps/${name}.json`, `unknown entry in ${ref}`))
      else if (!partsOf(r).includes(ref.slice(colon + 1))) problems.push(error(`catalog/overlaps/${name}.json`, `unknown part in ${ref}`))
    }
  }
  return { entries, categories, overlaps } satisfies Catalog
})
