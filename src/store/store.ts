// The collection, read-only (docs/design/collection-format.md): `toolbox-collection.json`,
// `toolboxes/`, `plugins/<name>/{plugin.json, recipe.json}`; a plugin's contents are its build in
// the cache, or the plugin folder itself for an authored plugin (no recipe).
import { createHash } from "node:crypto"
import { Config, Console, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { buildsDir } from "../acquisition/cache.ts"
import type { Catalog, CatalogOverlap, CatalogRecord } from "./catalog-schema.ts"
import { CatalogCategories, CatalogEntry, CatalogOverlap as OverlapSchema, CatalogUpstream, sourcesOf, STRICT } from "./catalog-schema.ts"
import { FormatUnsupported, PluginNotBuilt, StoreFileInvalid, StoreNotFound, UnknownToolbox } from "./errors.ts"
import { frontmatter } from "./frontmatter.ts"
import { collectionName } from "./names.ts"
import type { PluginRecipe, Recipe } from "./recipe.ts"
import { buildKey, placements, Recipe as RecipeSchema, recipeAdapt, recipeUpstream, withoutParts } from "./recipe.ts"
import type { Adapt, ServerDefinition, Source, ToolboxDefinition, Upstream } from "./schema.ts"
import { hasSubsets, PluginManifest, PluginMcp, ServerDefinition as ServerSchema, ToolboxDefinition as ToolboxSchema } from "./schema.ts"

export interface StoreSkill {
  readonly name: string
  readonly description: string
  /** `disable-model-invocation: true`: only the user starts it. */
  readonly userOnly: boolean
}

export interface StorePlugin {
  readonly name: string
  readonly version: string | undefined
  readonly description: string | undefined
  /** Sorted by name. */
  readonly skills: ReadonlyArray<StoreSkill>
  /** Namespaced server ids (<plugin>-<server>). */
  readonly servers: ReadonlyArray<string>
}

export const COLLECTION_FILE = "toolbox-collection.json"
export const COLLECTION_FORMAT = 1
/** Where an imported collection was copied from: a record only, nothing follows it. */
export const CollectionOrigin = Schema.Struct({ url: Schema.String, commit: Schema.String })
export type CollectionOrigin = typeof CollectionOrigin.Type
export const CollectionFile = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String),
  format: Schema.Unknown,
  id: Schema.String,
  name: Schema.String,
  visibility: Schema.optionalKey(Schema.Literals(["public", "private"])),
  from: Schema.optionalKey(CollectionOrigin)
})

export const serverId = (plugin: string, server: string) => `${plugin}-${server}`.replace(/[^A-Za-z0-9_-]/g, "-")
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type ItemKind = "toolbox" | "plugin" | "source" | "server"

export interface StoreApi {
  readonly root: string
  readonly toolboxNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  readonly toolbox: (name: string) => Effect.Effect<ToolboxDefinition, StoreFileInvalid | UnknownToolbox>
  readonly hasToolbox: (name: string) => Effect.Effect<boolean>
  readonly pluginNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  /** None when the plugin does not exist. A collection plugin's contents come from its build. */
  readonly plugin: (name: string, leave?: ReadonlySet<string>) => Effect.Effect<Option.Option<StorePlugin>, StoreFileInvalid | PluginNotBuilt>
  /** The folder that holds a plugin's contents (a build in the cache, or the plugin folder); None when there is no such plugin. */
  /** `leave`: the `to` paths of recipe parts left out of the build (see `withoutParts`). */
  readonly contentsDir: (name: string, leave?: ReadonlySet<string>) => Effect.Effect<Option.Option<string>, StoreFileInvalid | PluginNotBuilt>
  /** The collection's id (from toolbox-collection.json). */
  readonly id: string
  /** Where it was imported from; None for a collection the user created. */
  readonly from: Option.Option<CollectionOrigin>
  /** Every plugin made from a recipe. */
  readonly recipes: Effect.Effect<ReadonlyArray<PluginRecipe>, StoreFileInvalid>
  readonly adapt: (plugin: string) => Effect.Effect<Adapt, StoreFileInvalid>
  readonly upstream: (plugin: string) => Effect.Effect<Upstream, StoreFileInvalid>
  readonly sources: Effect.Effect<Readonly<Record<string, Source>>, StoreFileInvalid>
  readonly servers: Effect.Effect<ReadonlyArray<ServerDefinition>, StoreFileInvalid>
  readonly hasServer: (id: string) => Effect.Effect<boolean>
  /**
   * The catalog (`catalog/`), decoded strictly. Of a union: every member's entries, the first
   * collection's winning; the import gate reads only the member that holds the recipe or server.
   */
  readonly catalog: Effect.Effect<Catalog, StoreFileInvalid>
  /**
   * The collections read (docs/design/sharing-collections.md, F): this one alone, or each one the
   * config lists, in order. Each member is a single collection; its own `members` is itself.
   */
  readonly members: ReadonlyArray<StoreApi>
  /** The collection that holds an item (the first in the list, when several do). */
  readonly memberOf: (kind: ItemKind, name: string) => Effect.Effect<Option.Option<StoreApi>, StoreFileInvalid>
  /** A collection followed from a URL (cloned into the cache): read-only. */
  readonly followed: boolean
}

export class Store extends Context.Service<Store, StoreApi>()("toolbox/store/Store") {
  /**
   * The collection at `--store`, else TOOLBOX_COLLECTION, else "collection" in
   * $XDG_CONFIG_HOME/toolbox/config.json, else ~/toolbox-collection. It has `toolbox-collection.json`.
   */
  static readonly layer = (storeFlag: Option.Option<string>) =>
    Layer.effect(
      Store,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const collectionEnv = yield* Config.option(Config.String("TOOLBOX_COLLECTION"))
        const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
        const xdgConfig = Option.filter(yield* Config.option(Config.String("XDG_CONFIG_HOME")), (x) => x.startsWith("/"))
        const exists = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false))
        const builds = yield* buildsDir
        const expand = (p: string) => p.replace(/^~(?=\/|$)/, home)
        const config = yield* fs.readFileString(path.join(Option.getOrElse(xdgConfig, () => path.join(home, ".config")), "toolbox", "config.json")).pipe(
          Effect.map((t) => {
            try {
              return JSON.parse(t) as { collection?: unknown; collections?: unknown }
            } catch {
              return {}
            }
          }),
          Effect.orElseSucceed(() => ({}) as { collection?: unknown; collections?: unknown })
        )
        const open = Effect.fnUntraced(function*(root: string, followed: Option.Option<string>) {
          const file = path.join(root, COLLECTION_FILE)
          const meta = yield* fs.readFileString(file).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(CollectionFile))),
            Effect.mapError((e) => new StoreFileInvalid({ file: Option.isSome(followed) ? `${followed.value}: ${COLLECTION_FILE}` : file, reason: e.message }))
          )
          if (meta.format !== COLLECTION_FORMAT) return yield* new FormatUnsupported({ root, format: meta.format })
          // A followed collection is someone else's, like an imported one: its adapters are not used and its servers wait for approval.
          const from = Option.isSome(followed) ? Option.some({ url: followed.value, commit: "" }) : Option.fromNullishOr(meta.from)
          return makeStore(root, fs, path, builds, meta.id, from, Option.isSome(followed))
        })

        // --store or TOOLBOX_COLLECTION name one collection; else the config's list; else its one collection; else ~/toolbox-collection.
        const single = Option.getOrUndefined(storeFlag) ?? Option.getOrUndefined(collectionEnv)
        const list = Array.isArray(config.collections) ? config.collections.filter((c): c is string => typeof c === "string") : []
        if (single === undefined && list.length) {
          const members: Array<StoreApi> = []
          for (const entry of list) {
            const named = /[/:~]/.test(entry) || entry.startsWith(".") ? Option.none<{ url: string }>() : yield* collectionName(entry)
            const url = Option.isSome(named) ? named.value.url : /^(https:\/\/|ssh:\/\/|git@|file:\/\/)/.test(entry) ? entry : undefined
            if (url) {
              const dir = followedDir(builds, path, url)
              // Not downloaded yet: the others are read; `tbx update` downloads it.
              if (!(yield* exists(path.join(dir, COLLECTION_FILE)))) {
                yield* Console.error(`warning: ${entry} is not downloaded yet; run \`tbx update\``)
                continue
              }
              members.push(yield* open(dir, Option.some(url)))
            } else {
              const dir = path.resolve(expand(entry))
              if (!(yield* exists(path.join(dir, COLLECTION_FILE)))) return yield* new StoreNotFound({ tried: `${dir} (listed in your config)` })
              members.push(yield* open(dir, Option.none()))
            }
          }
          if (!members.length) return yield* new StoreNotFound({ tried: `${list.join(", ")} (followed, not downloaded yet: run \`tbx update\`)` })
          return members.length === 1 ? members[0]! : unionStore(members)
        }
        const configured = typeof config.collection === "string" ? expand(config.collection) : undefined
        const fallback = home ? path.join(home, "toolbox-collection") : undefined
        const candidate = single ?? configured ?? fallback
        const root = candidate ? path.resolve(candidate) : ""
        if (root && (yield* exists(path.join(root, COLLECTION_FILE)))) return yield* open(root, Option.none())
        return yield* new StoreNotFound({ tried: root || "no location given" })
      })
    )
}

/** Where a followed collection is cloned: next to the builds, under collections/<hash of its URL>. */
export const followedDir = (builds: string, path: Path.Path, url: string) =>
  path.join(path.dirname(builds), "collections", createHash("sha256").update(url).digest("hex").slice(0, 16))

function makeStore(root: string, fs: FileSystem.FileSystem, path: Path.Path, builds: string, id: string, from: Option.Option<CollectionOrigin>, followed: boolean): StoreApi {
  const rel = (file: string) => path.relative(root, file)
  const invalid = (file: string) => (e: { readonly message: string }) => new StoreFileInvalid({ file: rel(file), reason: e.message })
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.mapError(invalid(file)))
  const readJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, file: string, strict = false) =>
    readText(file).pipe(Effect.flatMap((text) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema), strict ? STRICT : undefined)(text).pipe(Effect.mapError(invalid(file)))))
  const listDir = (dir: string) =>
    exists(dir).pipe(Effect.flatMap((ok) => ok ? fs.readDirectory(dir).pipe(Effect.mapError(invalid(dir))) : Effect.succeed([] as Array<string>)))
  const isDir = (p: string) => fs.stat(p).pipe(Effect.map((s) => s.type === "Directory"), Effect.orElseSucceed(() => false))

  const definitions = path.join(root, "toolboxes")
  const defFile = (name: string) => path.join(definitions, `${name}.json`)
  const pluginDir = (name: string) => path.join(root, "plugins", name)

  const toolboxNames = listDir(definitions).pipe(
    Effect.map((files) => files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort(byName))
  )
  const hasToolbox = (name: string) => /^[a-z0-9][a-z0-9.-]*$/.test(name) ? exists(defFile(name)) : Effect.succeed(false)
  const toolbox = Effect.fnUntraced(function*(name: string) {
    if (!(yield* hasToolbox(name))) return yield* new UnknownToolbox({ name })
    const file = defFile(name)
    const text = yield* readText(file)
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolboxSchema))
    const definition = yield* decode(text).pipe(Effect.mapError(invalid(file)))
    return hasSubsets(definition)
      ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ToolboxSchema), STRICT)(text).pipe(Effect.mapError(invalid(file)))
      : definition
  })

  const pluginNames = listDir(path.join(root, "plugins")).pipe(
    Effect.flatMap((names) => Effect.filter(names, (n) => isDir(pluginDir(n)))),
    Effect.map((names) => [...names].sort(byName))
  )

  /** The plugin's recipe; None for an authored plugin. */
  const recipe = Effect.fnUntraced(function*(plugin: string) {
    const file = path.join(pluginDir(plugin), "recipe.json")
    return (yield* exists(file)) ? Option.some<Recipe>(yield* readJson(RecipeSchema, file)) : Option.none<Recipe>()
  })
  const manifest = (plugin: string) => {
    const file = path.join(pluginDir(plugin), "plugin.json")
    return fs.readFile(file).pipe(Effect.mapError(invalid(file)))
  }
  const recipes = Effect.gen(function*() {
    const out: Array<PluginRecipe> = []
    for (const plugin of yield* pluginNames) {
      const r = yield* recipe(plugin)
      if (Option.isSome(r)) out.push({ plugin, recipe: r.value, manifest: yield* manifest(plugin) })
    }
    return out
  })

  const adapt = (plugin: string) => recipe(plugin).pipe(Effect.map((r) => Option.match(r, { onNone: () => recipeAdapt({ parts: [] }), onSome: recipeAdapt })))
  const upstream = (plugin: string) => recipe(plugin).pipe(Effect.map((r) => Option.match(r, { onNone: () => ({ parts: [] }), onSome: recipeUpstream })))

  /** A plugin folder: plugin.json, skills/<name>/SKILL.md, mcp.json. */
  const readPlugin = Effect.fnUntraced(function*(name: string, dir: string) {
    const m = yield* readJson(PluginManifest, path.join(dir, "plugin.json"))
    const skillsDir = path.join(dir, "skills")
    const skills: Array<StoreSkill> = []
    for (const s of [...yield* listDir(skillsDir)].sort(byName)) {
      const file = path.join(skillsDir, s, "SKILL.md")
      if (!(yield* exists(file))) continue
      const fm = frontmatter(yield* readText(file))
      skills.push({ name: s, description: fm.description ?? "", userOnly: fm["disable-model-invocation"] === "true" })
    }
    // A missing or unreadable mcp.json means no servers.
    const mcp = yield* readJson(PluginMcp, path.join(dir, "mcp.json")).pipe(Effect.option)
    const servers = Option.match(mcp, { onNone: () => [], onSome: (x) => Object.keys(x.mcpServers ?? {}).map((n) => serverId(name, n)) })
    return { name, version: m.version, description: m.description, skills, servers } satisfies StorePlugin
  })

  let index: ReturnType<typeof placements> | undefined
  /** The folder with the plugin's contents: its build for a recipe, else the plugin folder itself. */
  const contentsDir = Effect.fnUntraced(function*(name: string, leave?: ReadonlySet<string>) {
    if (!(yield* isDir(pluginDir(name)))) return Option.none<string>()
    const r = yield* recipe(name)
    if (Option.isNone(r)) return Option.some(pluginDir(name))
    index ??= placements(yield* recipes)
    const dir = path.join(builds, name, buildKey(yield* manifest(name), withoutParts(r.value, leave), index))
    if (!(yield* isDir(dir))) return yield* new PluginNotBuilt({ name })
    return Option.some(dir)
  })
  const plugin = Effect.fnUntraced(function*(name: string, leave?: ReadonlySet<string>) {
    const dir = yield* contentsDir(name, leave)
    return Option.isNone(dir) ? Option.none<StorePlugin>() : Option.some(yield* readPlugin(name, dir.value))
  })


  const serversDir = path.join(root, "servers")
  const servers = listDir(serversDir).pipe(
    Effect.flatMap((files) =>
      Effect.forEach(files.filter((f) => f.endsWith(".json")).sort(byName), (f) => readJson(ServerSchema, path.join(serversDir, f)))
    )
  )

  const hasServer = (id: string) => /^[a-z0-9][a-z0-9.-]*$/.test(id) ? exists(path.join(serversDir, `${id}.json`)) : Effect.succeed(false)

  const catalogDir = path.join(root, "catalog")
  const catalog = Effect.gen(function*() {
    const entries = new Map<string, CatalogRecord>()
    for (const name of [...yield* listDir(catalogDir)].sort(byName)) {
      const dir = path.join(catalogDir, name)
      if (name === "overlaps" || !(yield* exists(path.join(dir, "entry.json")))) continue
      const entry = yield* readJson(CatalogEntry, path.join(dir, "entry.json"), true)
      const upstreamFile = path.join(dir, "upstream.json"), reviewFile = path.join(dir, "review.md")
      const upstream = (yield* exists(upstreamFile)) ? yield* readJson(CatalogUpstream, upstreamFile, true) : undefined
      const review = (yield* exists(reviewFile)) ? yield* readText(reviewFile) : undefined
      entries.set(entry.id, { entry, upstream, review })
    }
    const categoriesFile = path.join(catalogDir, "categories.json")
    const categories = (yield* exists(categoriesFile)) ? (yield* readJson(CatalogCategories, categoriesFile, true)).categories : {}
    const overlaps = new Map<string, CatalogOverlap>()
    const overlapDir = path.join(catalogDir, "overlaps")
    for (const f of [...yield* listDir(overlapDir)].filter((f) => f.endsWith(".json")).sort(byName)) overlaps.set(f.slice(0, -5), yield* readJson(OverlapSchema, path.join(overlapDir, f), true))
    return { entries, categories, overlaps } satisfies Catalog
  })
  // Sources are the catalog entries recipes can take parts from (git or vendor locators).
  const sources = Effect.map(catalog, sourcesOf)

  const members: Array<StoreApi> = []
  const self: StoreApi = Store.of({
    root, id, from, followed, toolboxNames, toolbox, hasToolbox, pluginNames, plugin, contentsDir, recipes, adapt, upstream, sources, servers, hasServer, catalog,
    members,
    memberOf: (kind, name) => has(self, kind, name).pipe(Effect.map((ok) => (ok ? Option.some(self) : Option.none<StoreApi>())))
  })
  members.push(self)
  return self
}

const has = (m: StoreApi, kind: ItemKind, name: string): Effect.Effect<boolean, StoreFileInvalid> =>
  kind === "toolbox" ? m.hasToolbox(name)
  : kind === "server" ? m.hasServer(name)
  : kind === "plugin" ? m.pluginNames.pipe(Effect.map((ns) => ns.includes(name)))
  : m.sources.pipe(Effect.map((ss) => Object.hasOwn(ss, name)))

/**
 * Several collections read as one (docs/design/sharing-collections.md, F2): each item comes from
 * the first collection that has it. `root`, `id` and `from` are the first collection's, for
 * messages and the receipt only: never write to `root` of a union. Commands that change an item
 * find its collection with `memberOf` (`collectionFor` in src/cli/shared.ts) and write there.
 */
function unionStore(members: ReadonlyArray<StoreApi>): StoreApi {
  const primary = members[0]!
  const memberOf = Effect.fnUntraced(function*(kind: ItemKind, name: string) {
    for (const m of members) if (yield* has(m, kind, name)) return Option.some(m)
    return Option.none<StoreApi>()
  })
  const names = (get: (m: StoreApi) => Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>) =>
    Effect.forEach(members, get).pipe(Effect.map((all) => [...new Set(all.flat())].sort(byName)))
  const anyHas = (f: (m: StoreApi) => Effect.Effect<boolean>) => Effect.forEach(members, f).pipe(Effect.map((r) => r.some(Boolean)))
  const toolbox = Effect.fnUntraced(function*(name: string) {
    const m = yield* memberOf("toolbox", name)
    if (Option.isNone(m)) return yield* new UnknownToolbox({ name })
    return yield* m.value.toolbox(name)
  })
  const inPlugin = <A, E>(name: string, f: (m: StoreApi) => Effect.Effect<A, E>, none: A) =>
    memberOf("plugin", name).pipe(Effect.flatMap((m) => (Option.isSome(m) ? f(m.value) : Effect.succeed(none))))
  const recipes = Effect.gen(function*() {
    const seen = new Set<string>()
    const out: Array<PluginRecipe> = []
    for (const m of members) for (const r of yield* m.recipes) if (!seen.has(r.plugin)) (seen.add(r.plugin), out.push(r))
    return out
  })
  const sources = Effect.gen(function*() {
    const out: Record<string, Source> = {}
    for (const m of [...members].reverse()) Object.assign(out, yield* m.sources)
    return out
  })
  const servers = Effect.gen(function*() {
    const seen = new Set<string>()
    const out: Array<ServerDefinition> = []
    for (const m of members) for (const d of yield* m.servers) if (!seen.has(d.name)) (seen.add(d.name), out.push(d))
    return out
  })
  const catalog = Effect.forEach(members, (m) => m.catalog).pipe(
    Effect.map((all): Catalog => ({
      entries: new Map(all.toReversed().flatMap((c) => [...c.entries])),
      categories: Object.assign({}, ...all.toReversed().map((c) => c.categories)),
      overlaps: new Map(all.toReversed().flatMap((c) => [...c.overlaps]))
    }))
  )
  return Store.of({
    root: primary.root,
    id: primary.id,
    from: primary.from,
    followed: primary.followed,
    members,
    memberOf,
    toolboxNames: names((m) => m.toolboxNames),
    toolbox,
    hasToolbox: (name) => anyHas((m) => m.hasToolbox(name)),
    pluginNames: names((m) => m.pluginNames),
    plugin: (name, leave) => inPlugin(name, (m) => m.plugin(name, leave), Option.none<StorePlugin>()),
    contentsDir: (name, leave) => inPlugin(name, (m) => m.contentsDir(name, leave), Option.none<string>()),
    recipes,
    adapt: (plugin) => inPlugin(plugin, (m) => m.adapt(plugin), recipeAdapt({ parts: [] })),
    upstream: (plugin) => inPlugin(plugin, (m) => m.upstream(plugin), recipeUpstream({ parts: [] })),
    sources,
    servers,
    hasServer: (id) => anyHas((m) => m.hasServer(id)),
    catalog
  })
}

/**
 * The collection's folder, for its own vendor adapters (`adapters/<id>.json`); None for an
 * imported collection, whose adapters are never used: an adapter decides where a token goes.
 */
export const collectionRoot = (s: StoreApi) => (Option.isSome(s.from) ? Option.none<string>() : Option.some(s.root))
