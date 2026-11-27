// The store, read-only. Today it reads the legacy layout; a versioned collection format
// replaces it in phase 3 (decision of 2026-11-27).
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { StoreFileInvalid, StoreNotFound, UnknownToolbox } from "./errors.ts"
import { frontmatter } from "./frontmatter.ts"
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

export const serverId = (plugin: string, server: string) => `${plugin}-${server}`.replace(/[^A-Za-z0-9_-]/g, "-")
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export class Store extends Context.Service<Store, {
  readonly root: string
  readonly toolboxNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  readonly toolbox: (name: string) => Effect.Effect<ToolboxDefinition, StoreFileInvalid | UnknownToolbox>
  readonly hasToolbox: (name: string) => Effect.Effect<boolean>
  readonly pluginNames: Effect.Effect<ReadonlyArray<string>, StoreFileInvalid>
  /** None when the plugin folder does not exist. */
  readonly plugin: (name: string) => Effect.Effect<Option.Option<StorePlugin>, StoreFileInvalid>
  readonly adapt: (plugin: string) => Effect.Effect<Adapt, StoreFileInvalid>
  readonly upstream: (plugin: string) => Effect.Effect<Upstream, StoreFileInvalid>
  readonly sources: Effect.Effect<Readonly<Record<string, Source>>, StoreFileInvalid>
  readonly servers: Effect.Effect<ReadonlyArray<ServerDefinition>, StoreFileInvalid>
  readonly hasServer: (id: string) => Effect.Effect<boolean>
  /** CATALOG.md, None when the store has none. */
  readonly catalog: Effect.Effect<Option.Option<string>, StoreFileInvalid>
}>()("toolbox/store/Store") {
  /**
   * The store at `--store`, else TOOLBOX_STORE, else ~/toolboxes. A store has a
   * `definitions/` folder.
   */
  static readonly layer = (storeFlag: Option.Option<string>) =>
    Layer.effect(
      Store,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const env = yield* Config.option(Config.String("TOOLBOX_STORE"))
        const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
        const candidate = Option.getOrUndefined(storeFlag) ?? Option.getOrUndefined(env) ?? (home && path.join(home, "toolboxes"))
        const root = candidate ? path.resolve(candidate) : ""
        const isStore = root ? yield* fs.exists(path.join(root, "definitions")).pipe(Effect.orElseSucceed(() => false)) : false
        if (!isStore) return yield* new StoreNotFound({ tried: root || "no location given" })
        return makeStore(root, fs, path)
      })
    )
}

function makeStore(root: string, fs: FileSystem.FileSystem, path: Path.Path): Store["Service"] {
  const rel = (file: string) => path.relative(root, file)
  const invalid = (file: string) => (e: { readonly message: string }) => new StoreFileInvalid({ file: rel(file), reason: e.message })
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.mapError(invalid(file)))
  const readJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, file: string) =>
    readText(file).pipe(Effect.flatMap((text) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.mapError(invalid(file)))))
  const listDir = (dir: string) =>
    exists(dir).pipe(Effect.flatMap((ok) => ok ? fs.readDirectory(dir).pipe(Effect.mapError(invalid(dir))) : Effect.succeed([] as Array<string>)))
  const isDir = (p: string) => fs.stat(p).pipe(Effect.map((s) => s.type === "Directory"), Effect.orElseSucceed(() => false))

  const definitions = path.join(root, "definitions")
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

  const plugin = Effect.fnUntraced(function*(name: string) {
    const dir = pluginDir(name)
    if (!(yield* isDir(dir))) return Option.none<StorePlugin>()
    const manifest = yield* readJson(PluginManifest, path.join(dir, "plugin.json"))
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
    const servers = Option.match(mcp, { onNone: () => [], onSome: (m) => Object.keys(m.mcpServers ?? {}).map((n) => serverId(name, n)) })
    return Option.some<StorePlugin>({ name, version: manifest.version, description: manifest.description, skills, servers })
  })

  const adapt = Effect.fnUntraced(function*(plugin: string) {
    const file = path.join(pluginDir(plugin), "adapt.json")
    if (!(yield* exists(file))) return { names: {}, descriptions: {}, shorts: {} } satisfies Adapt
    const a = yield* readJson(AdaptFile, file)
    return { ...(a.about !== undefined && { about: a.about }), names: a.names ?? {}, descriptions: a.descriptions ?? {}, shorts: a.shorts ?? {} } satisfies Adapt
  })

  const upstream = Effect.fnUntraced(function*(plugin: string) {
    const file = path.join(pluginDir(plugin), "upstream.json")
    return (yield* exists(file)) ? yield* readJson(UpstreamSchema, file) : ({ parts: [] } satisfies Upstream)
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

  return Store.of({ root, toolboxNames, toolbox, hasToolbox, pluginNames, plugin, adapt, upstream, sources, servers, hasServer, catalog })
}
