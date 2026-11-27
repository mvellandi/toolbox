import { Config, Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import type { PluginBuild, PluginRecipe } from "../curation/build.ts"
import { buildPlugins, writeFolder } from "../curation/build.ts"
import { legacyRecipe } from "../curation/recipe.ts"
import { StoreFileInvalid } from "../store/errors.ts"
import { Store } from "../store/store.ts"
import { json, store } from "./shared.ts"

export class BuildIncomplete extends Schema.TaggedError<BuildIncomplete>()("BuildIncomplete", {
  blocked: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    return `not built: ${this.blocked.join(", ")}`
  }
}

export class UnknownPlugin extends Schema.TaggedError<UnknownPlugin>()("UnknownPlugin", {
  name: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `${this.name}: ${this.reason}`
  }
}

/** $XDG_CACHE_HOME/toolbox/builds, default ~/.cache/toolbox/builds. */
const buildsDir = Effect.gen(function*() {
  const path = yield* Path.Path
  const xdg = yield* Config.option(Config.String("XDG_CACHE_HOME"))
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  return path.join(Option.getOrElse(Option.filter(xdg, (x) => x.startsWith("/")), () => path.join(home, ".cache")), "toolbox", "builds")
})

/** Every plugin with a recipe, as a legacy store records it (upstream.json and adapt.json). */
const storeRecipes = Effect.gen(function*() {
  const s = yield* Store
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out: Array<PluginRecipe> = []
  for (const plugin of yield* s.pluginNames) {
    const upstream = yield* s.upstream(plugin)
    if (!upstream.parts.length) continue
    const file = path.join(s.root, "plugins", plugin, "plugin.json")
    const manifest = yield* fs.readFile(file).pipe(Effect.mapError((e) => new StoreFileInvalid({ file: path.relative(s.root, file), reason: e.message })))
    out.push({ plugin, recipe: legacyRecipe(upstream, yield* s.adapt(plugin)), manifest })
  }
  return out
})

const counts = (b: PluginBuild) => {
  const n = new Map<string, number>()
  for (const p of b.parts) n.set(p.state, (n.get(p.state) ?? 0) + 1)
  return [...n].map(([state, k]) => `${k} ${state}`).join(", ")
}

export const build = Command.make(
  "build",
  {
    plugins: Argument.String("plugin").pipe(Argument.withDescription("Plugins to build (default: all with a recipe)"), Argument.variadic()),
    out: Flag.String("out").pipe(Flag.withDescription("Also write each built plugin to <dir>/<plugin> (which must not exist)"), Flag.optional),
    offline: Flag.Boolean("offline").pipe(Flag.withDescription("Use only the source cache; download nothing"), Flag.withDefault(false)),
    json,
    store
  },
  Effect.fn("build")(function*({ plugins, out, offline, json }) {
    const s = yield* Store
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const all = yield* storeRecipes
    for (const name of plugins) {
      if (!all.some((r) => r.plugin === name)) {
        const exists = Option.isSome(yield* s.plugin(name))
        return yield* new UnknownPlugin({ name, reason: exists ? "authored, not built from a recipe (it has no upstream.json)" : "no such plugin" })
      }
    }
    const targets = plugins.length ? all.filter((r) => plugins.includes(r.plugin)) : all
    const builds = yield* buildPlugins(targets, { sources: yield* s.sources, all, fetch: !offline })

    const cache = yield* buildsDir
    for (const b of builds) {
      if (!b.folder || !b.digest) continue
      const dir = path.join(cache, b.plugin, b.digest.slice(3))
      if (!(yield* fs.exists(dir))) yield* writeFolder(dir, b.folder)
      if (Option.isSome(out)) yield* writeFolder(path.resolve(out.value, b.plugin), b.folder)
    }

    if (json) yield* Console.log(JSON.stringify(builds.map(({ folder: _, ...b }) => b), null, 2))
    else {
      for (const b of builds) {
        yield* Console.log(`${b.plugin}: ${counts(b)}${b.digest ? `  ${b.digest.slice(0, 15)}` : ""}`)
        for (const p of b.parts.filter((p) => p.state !== "exact")) {
          yield* Console.log(`  ${p.state.padEnd(9)}${p.to} (${p.source})${p.reason ? `: ${p.reason}` : ""}`)
        }
      }
    }
    const blocked = builds.filter((b) => !b.folder).map((b) => b.plugin)
    if (blocked.length) return yield* new BuildIncomplete({ blocked })
  }, (effect, { store }) => effect.pipe(Effect.provide(Store.layer(store)), Effect.provide(Git.layer)))
).pipe(Command.withDescription("Build plugins from their recipes into the cache, and report each part as exact, adjusted, drifted or blocked"))
