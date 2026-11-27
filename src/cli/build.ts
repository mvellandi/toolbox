import { Console, Effect, Option, Path, Schema } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import { writeFolder } from "../acquisition/folder.ts"
import { render } from "../packages/problem.ts"
import { Git } from "../acquisition/git.ts"
import type { PluginBuild } from "../curation/build.ts"
import { buildPlugins, cacheBuilds, stateCounts } from "../curation/build.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { Secrets } from "../acquisition/secrets.ts"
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

export const printBuilds = Effect.fnUntraced(function*(builds: ReadonlyArray<PluginBuild>) {
  for (const b of builds) {
    yield* Console.log(`${b.plugin}: ${stateCounts(b)}`)
    for (const x of b.problems ?? []) yield* Console.log(`  ${render(x)}`)
    for (const p of b.parts.filter((p) => p.state !== "exact")) {
      yield* Console.log(`  ${p.state.padEnd(9)}${p.to} (${p.source})${p.reason ? `: ${p.reason}` : ""}`)
    }
  }
})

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
    const path = yield* Path.Path
    const all = yield* s.recipes
    for (const name of plugins) {
      if (!all.some((r) => r.plugin === name)) {
        const exists = (yield* s.pluginNames).includes(name)
        const why = s.layout === "collection" ? "it has no recipe.json" : "it has no upstream.json"
        return yield* new UnknownPlugin({ name, reason: exists ? `authored, not built from a recipe (${why})` : "no such plugin" })
      }
    }
    const targets = plugins.length ? all.filter((r) => plugins.includes(r.plugin)) : all
    const builds = yield* buildPlugins(targets, { sources: yield* s.sources, all, fetch: !offline, collectionRoot: collectionRoot(s) })

    yield* cacheBuilds(builds)
    if (Option.isSome(out)) for (const b of builds) if (b.folder) yield* writeFolder(path.resolve(out.value, b.plugin), b.folder)

    if (json) yield* Console.log(JSON.stringify(builds.map(({ folder: _, ...b }) => b), null, 2))
    else {
      yield* printBuilds(builds)
    }
    const blocked = builds.filter((b) => !b.folder).map((b) => b.plugin)
    if (blocked.length) return yield* new BuildIncomplete({ blocked })
  }, (effect, { store }) => effect.pipe(Effect.provide(Store.layer(store)), Effect.provide(Git.layer), Effect.provide(Secrets.layer)))
).pipe(Command.withDescription("Build plugins from their recipes into the cache, and report each part as exact, adjusted, drifted or blocked"))
