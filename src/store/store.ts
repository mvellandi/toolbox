// The collection, read-only, in either layout:
// - a collection (docs/design/collection-format.md): `toolbox-collection.json`, `toolboxes/`,
//   `plugins/<name>/{plugin.json, recipe.json}`; a plugin's contents are its build in the cache;
// - a legacy store: `definitions/`, plugin copies with `upstream.json` and `adapt.json`.
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { buildsDir } from "../acquisition/cache.ts"
import { FormatUnsupported, PluginNotBuilt, StoreFileInvalid, StoreNotFound, UnknownToolbox } from "./errors.ts"
import { frontmatter } from "./frontmatter.ts"
import type { PluginRecipe, Recipe } from "./recipe.ts"
import { buildKey, legacyRecipe, placements, Recipe as RecipeSchema, recipeAdapt, recipeUpstream } from "./recipe.ts"
import type { Adapt, ServerDefinition, Source, ToolboxDefinition, Upstream } from "./schema.ts"
import { AdaptFile, PluginManifest, PluginMcp, ServerDefinition as ServerSchema, SourcesFile, ToolboxDefinition as ToolboxSchema, Upstream as UpstreamSchema } from "./schema.ts"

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

export type Layout = "collection" | "legacy"

export const COLLECTION_FILE = "toolbox-collection.json"
export const COLLECTION_FORMAT = 1
export const CollectionFile = Schema.Struct({ $schema: Schema.optionalKey(Schema.String), format: Schema.Unknown, id: Schema.String, name: Schema.String })

export const serverId = (plugin: string, server: string) => `${plugin}-${server}`.replace(/[^A-Za-z0-9_-]/g, "-")
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export class Store extends Context.Service<Store, {
  readonly root: string
  readonly layout: Layout
  readonly toolboxNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  readonly toolbox: (name: string) => Effect.Effect<ToolboxDefinition, StoreFileInvalid | UnknownToolbox>
  readonly hasToolbox: (name: string) => Effect.Effect<boolean>
  readonly pluginNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  /** None when the plugin does not exist. A collection plugin's contents come from its build. */
  readonly plugin: (name: string) => Effect.Effect<Option.Option<StorePlugin>, StoreFileInvalid | PluginNotBuilt>
  /** The folder that holds a plugin's contents (a build in the cache, or the plugin folder); None when there is no such plugin. */
  readonly contentsDir: (name: string) => Effect.Effect<Option.Option<string>, StoreFileInvalid | PluginNotBuilt>
  /** The collection's id (from toolbox-collection.json); None for a legacy store. */
  readonly id: Option.Option<string>
  /** Every plugin made from a recipe (a legacy store's upstream.json and adapt.json count as one). */
  readonly recipes: Effect.Effect<ReadonlyArray<PluginRecipe>, StoreFileInvalid>
  readonly adapt: (plugin: string) => Effect.Effect<Adapt, StoreFileInvalid>
  readonly upstream: (plugin: string) => Effect.Effect<Upstream, StoreFileInvalid>
  readonly sources: Effect.Effect<Readonly<Record<string, Source>>, StoreFileInvalid>
  readonly servers: Effect.Effect<ReadonlyArray<ServerDefinition>, StoreFileInvalid>
  readonly hasServer: (id: string) => Effect.Effect<boolean>
  /** CATALOG.md, None when the store has none. */
  readonly catalog: Effect.Effect<Option.Option<string>, StoreFileInvalid>
}>()("toolbox/store/Store") {
  /**
   * The collection at `--store`, else TOOLBOX_COLLECTION, else TOOLBOX_STORE, else "collection" in
   * $XDG_CONFIG_HOME/toolbox/config.json, else ~/toolbox-collection, else a legacy ~/toolboxes.
   * A collection has `toolbox-collection.json`; a legacy store has `definitions/`.
   */
  static readonly layer = (storeFlag: Option.Option<string>) =>
    Layer.effect(
      Store,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const collectionEnv = yield* Config.option(Config.String("TOOLBOX_COLLECTION"))
        const storeEnv = yield* Config.option(Config.String("TOOLBOX_STORE"))
        const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
        const xdgConfig = Option.filter(yield* Config.option(Config.String("XDG_CONFIG_HOME")), (x) => x.startsWith("/"))
        const exists = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false))
        // The user config's "collection", then ~/toolbox-collection, then a legacy ~/toolboxes.
        const configured = yield* fs.readFileString(path.join(Option.getOrElse(xdgConfig, () => path.join(home, ".config")), "toolbox", "config.json")).pipe(
          Effect.map((t) => {
            try {
              const c = (JSON.parse(t) as { collection?: unknown }).collection
              return typeof c === "string" ? c.replace(/^~(?=\/)/, home) : undefined
            } catch {
              return undefined
            }
          }),
          Effect.orElseSucceed(() => undefined)
        )
        const fallback = home ? ((yield* exists(path.join(home, "toolbox-collection", COLLECTION_FILE))) ? path.join(home, "toolbox-collection") : path.join(home, "toolboxes")) : undefined
        const candidate = Option.getOrUndefined(storeFlag) ?? Option.getOrUndefined(collectionEnv) ?? Option.getOrUndefined(storeEnv) ?? configured ?? fallback
        const root = candidate ? path.resolve(candidate) : ""
        if (root && (yield* exists(path.join(root, COLLECTION_FILE)))) {
          const file = path.join(root, COLLECTION_FILE)
          const meta = yield* fs.readFileString(file).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(CollectionFile))),
            Effect.mapError((e) => new StoreFileInvalid({ file: COLLECTION_FILE, reason: e.message }))
          )
          if (meta.format !== COLLECTION_FORMAT) return yield* new FormatUnsupported({ root, format: meta.format })
          return makeStore(root, "collection", fs, path, yield* buildsDir, Option.some(meta.id))
        }
        if (root && (yield* exists(path.join(root, "definitions")))) return makeStore(root, "legacy", fs, path, yield* buildsDir, Option.none())
        return yield* new StoreNotFound({ tried: root || "no location given" })
      })
    )
}

function makeStore(root: string, layout: Layout, fs: FileSystem.FileSystem, path: Path.Path, builds: string, id: Option.Option<string>): Store["Service"] {
  const rel = (file: string) => path.relative(root, file)
  const invalid = (file: string) => (e: { readonly message: string }) => new StoreFileInvalid({ file: rel(file), reason: e.message })
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.mapError(invalid(file)))
  const readJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, file: string) =>
    readText(file).pipe(Effect.flatMap((text) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.mapError(invalid(file)))))
  const listDir = (dir: string) =>
    exists(dir).pipe(Effect.flatMap((ok) => ok ? fs.readDirectory(dir).pipe(Effect.mapError(invalid(dir))) : Effect.succeed([] as Array<string>)))
  const isDir = (p: string) => fs.stat(p).pipe(Effect.map((s) => s.type === "Directory"), Effect.orElseSucceed(() => false))

  const definitions = path.join(root, layout === "collection" ? "toolboxes" : "definitions")
  const defFile = (name: string) => path.join(definitions, `${name}.json`)
  const pluginDir = (name: string) => path.join(root, "plugins", name)

  const toolboxNames = listDir(definitions).pipe(
    Effect.map((files) => files.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort(byName))
  )
  const hasToolbox = (name: string) => /^[a-z0-9][a-z0-9.-]*$/.test(name) ? exists(defFile(name)) : Effect.succeed(false)
  const toolbox = Effect.fnUntraced(function*(name: string) {
    if (!(yield* hasToolbox(name))) return yield* new UnknownToolbox({ name })
    return yield* readJson(ToolboxSchema, defFile(name))
  })

  const pluginNames = listDir(path.join(root, "plugins")).pipe(
    Effect.flatMap((names) => Effect.filter(names, (n) => isDir(pluginDir(n)))),
    Effect.map((names) => [...names].sort(byName))
  )

  const legacyAdapt = Effect.fnUntraced(function*(plugin: string) {
    const file = path.join(pluginDir(plugin), "adapt.json")
    if (!(yield* exists(file))) return { names: {}, descriptions: {}, shorts: {} } satisfies Adapt
    const a = yield* readJson(AdaptFile, file)
    return { ...(a.about !== undefined && { about: a.about }), names: a.names ?? {}, descriptions: a.descriptions ?? {}, shorts: a.shorts ?? {} } satisfies Adapt
  })
  const legacyUpstream = Effect.fnUntraced(function*(plugin: string) {
    const file = path.join(pluginDir(plugin), "upstream.json")
    return (yield* exists(file)) ? yield* readJson(UpstreamSchema, file) : ({ parts: [] } satisfies Upstream)
  })

  /** The plugin's recipe; None for an authored plugin (no recipe, or a legacy plugin without imported parts). */
  const recipe = Effect.fnUntraced(function*(plugin: string) {
    if (layout === "collection") {
      const file = path.join(pluginDir(plugin), "recipe.json")
      return (yield* exists(file)) ? Option.some<Recipe>(yield* readJson(RecipeSchema, file)) : Option.none<Recipe>()
    }
    const up = yield* legacyUpstream(plugin)
    return up.parts.length ? Option.some(legacyRecipe(up, yield* legacyAdapt(plugin))) : Option.none<Recipe>()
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

  const adapt = (plugin: string) =>
    layout === "legacy" ? legacyAdapt(plugin) : recipe(plugin).pipe(Effect.map((r) => Option.match(r, { onNone: () => recipeAdapt({ parts: [] }), onSome: recipeAdapt })))
  const upstream = (plugin: string) =>
    layout === "legacy" ? legacyUpstream(plugin) : recipe(plugin).pipe(Effect.map((r) => Option.match(r, { onNone: () => ({ parts: [] }), onSome: recipeUpstream })))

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
    // A missing or unreadable mcp.json means no servers, as in the legacy CLI.
    const mcp = yield* readJson(PluginMcp, path.join(dir, "mcp.json")).pipe(Effect.option)
    const servers = Option.match(mcp, { onNone: () => [], onSome: (x) => Object.keys(x.mcpServers ?? {}).map((n) => serverId(name, n)) })
    return { name, version: m.version, description: m.description, skills, servers } satisfies StorePlugin
  })

  let index: ReturnType<typeof placements> | undefined
  /** The folder with the plugin's contents: its build for a recipe, else the plugin folder itself. */
  const contentsDir = Effect.fnUntraced(function*(name: string) {
    if (!(yield* isDir(pluginDir(name)))) return Option.none<string>()
    const r = layout === "collection" ? yield* recipe(name) : Option.none<Recipe>()
    if (Option.isNone(r)) return Option.some(pluginDir(name))
    index ??= placements(yield* recipes)
    const dir = path.join(builds, name, buildKey(yield* manifest(name), r.value, index))
    if (!(yield* isDir(dir))) return yield* new PluginNotBuilt({ name })
    return Option.some(dir)
  })
  const plugin = Effect.fnUntraced(function*(name: string) {
    const dir = yield* contentsDir(name)
    return Option.isNone(dir) ? Option.none<StorePlugin>() : Option.some(yield* readPlugin(name, dir.value))
  })

  const sourcesFile = path.join(root, "sources.json")
  const sources = exists(sourcesFile).pipe(
    Effect.flatMap((ok) => ok ? readJson(SourcesFile, sourcesFile).pipe(Effect.map((s) => s.sources)) : Effect.succeed({}))
  )

  const serversDir = path.join(root, "servers")
  const servers = listDir(serversDir).pipe(
    Effect.flatMap((files) =>
      Effect.forEach(files.filter((f) => f.endsWith(".json")).sort(byName), (f) => readJson(ServerSchema, path.join(serversDir, f)))
    )
  )

  const hasServer = (id: string) => /^[a-z0-9][a-z0-9.-]*$/.test(id) ? exists(path.join(serversDir, `${id}.json`)) : Effect.succeed(false)

  const catalogFile = path.join(root, "CATALOG.md")
  const catalog = exists(catalogFile).pipe(
    Effect.flatMap((ok) => ok ? readText(catalogFile).pipe(Effect.map(Option.some)) : Effect.succeed(Option.none<string>()))
  )

  return Store.of({ root, layout, id, toolboxNames, toolbox, hasToolbox, pluginNames, plugin, contentsDir, recipes, adapt, upstream, sources, servers, hasServer, catalog })
}

/** The collection's folder, for its own adapters; None for a legacy store. */
export const collectionRoot = (s: Store["Service"]) => (s.layout === "collection" ? Option.some(s.root) : Option.none<string>())
