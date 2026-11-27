import { Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError, Command, Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import { buildPlugins, cacheBuilds } from "../curation/build.ts"
import { configFile } from "../curation/reviewer.ts"
import { initCollection, migrateStore } from "../store/migrate.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { printBuilds } from "./build.ts"

export class MigrationCheckFailed extends Schema.TaggedError<MigrationCheckFailed>()("MigrationCheckFailed", {
  dir: Schema.String,
  parts: Schema.Number
}) {
  override get [CliError.userMessage]() {
    return `${this.parts} parts did not build exact (listed above). The collection is written to ${this.dir}; the old store is unchanged.`
  }
}

const name = Flag.String("name").pipe(Flag.withDescription("The collection's name"), Flag.withDefault("Toolboxes"))

const init = Command.make(
  "init",
  { dir: Flag.String("dir").pipe(Flag.withDescription("Folder for the new collection (must not exist, or be empty)")), name },
  Effect.fn("collection init")(function*({ dir, name }) {
    const path = yield* Path.Path
    const target = path.resolve(dir)
    yield* initCollection(target, name)
    yield* Console.log(`Created collection ${name} in ${target}. Put it under git, then add sources (\`tbx source add\`).`)
  })
).pipe(Command.withDescription("Create an empty collection"))

const migrate = Command.make(
  "migrate",
  {
    from: Flag.String("from").pipe(Flag.withDescription("The legacy store (default: TOOLBOX_STORE, else ~/toolboxes)"), Flag.optional),
    to: Flag.String("to").pipe(Flag.withDescription("Folder for the collection (must not exist, or be empty)")),
    name,
    offline: Flag.Boolean("offline").pipe(Flag.withDescription("Check the build from the source cache only"), Flag.withDefault(false))
  },
  Effect.fn("collection migrate")(function*({ to, name, offline }) {
    const path = yield* Path.Path
    const target = path.resolve(to)
    const from = (yield* Store).root
    const m = yield* migrateStore(target, name)
    yield* Console.log(`Migrated ${from} to ${target}:`)
    yield* Console.log(`  ${m.recipes.length} plugins with recipes${m.authored.length ? `; authored plugins copied as folders: ${m.authored.join(", ")}` : ""}`)
    yield* Console.log(`  ${m.toolboxes} toolboxes, ${m.servers} servers, ${m.sources} sources`)

    // Check: build every recipe from the new collection; each part must match the hash the old store recorded.
    const builds = yield* Effect.gen(function*() {
      const s = yield* Store
      const all = yield* s.recipes
      const builds = yield* buildPlugins(all, { sources: yield* s.sources, all, fetch: !offline, collectionRoot: collectionRoot(s) })
      yield* cacheBuilds(builds)
      return builds
    }).pipe(Effect.provide(Store.layer(Option.some(target))))
    yield* Console.log("\nBuild check (each part against the hash the old store recorded):")
    yield* printBuilds(builds)
    const parts = builds.flatMap((b) => b.parts)
    const off = parts.filter((p) => p.state !== "exact").length
    yield* Console.log(`${parts.length - off} of ${parts.length} parts exact.`)
    if (m.noInput.length) yield* Console.log(`\nNo input digest (revision not in the source cache): ${m.noInput.join(", ")}`)
    if (m.authored.length) {
      yield* Console.log(`\nAuthored plugins (${m.authored.join(", ")}) are plain folders in the collection. Plugins you maintain move to your skills repository and are imported from there.`)
    }
    // The reviewer setting was the store's; it is now the user's.
    const fs = yield* FileSystem.FileSystem
    const legacyConfig = yield* fs.readFileString(path.join(from, "config.json")).pipe(Effect.option)
    const reviewer = Option.flatMap(legacyConfig, (t) => Option.fromNullishOr((JSON.parse(t) as { reviewer?: unknown }).reviewer))
    if (Option.isSome(reviewer)) {
      const file = yield* configFile
      const current = yield* fs.readFileString(file).pipe(Effect.option)
      const cfg = Option.match(current, { onNone: () => ({}) as Record<string, unknown>, onSome: (t) => JSON.parse(t) as Record<string, unknown> })
      if (cfg.reviewer === undefined) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, JSON.stringify({ ...cfg, reviewer: reviewer.value }, null, 2) + "\n")
        yield* Console.log(`\nThe store's reviewer setting is now in ${file} (per user).`)
      }
    }
    if (off) return yield* new MigrationCheckFailed({ dir: target, parts: off })
    yield* Console.log(`\nThe old store is unchanged. Next: put ${target} under git and push it to a private repository.`)
  }, (effect, { from }) => effect.pipe(Effect.provide(Store.layer(from)), Effect.provide(Git.layer), Effect.provide(Secrets.layer)))
).pipe(Command.withDescription("Write a collection from a legacy store, then build it and compare every part"))

export const collection = Command.make("collection").pipe(
  Command.withDescription("Create a collection, or migrate a legacy store to one"),
  Command.withSubcommands([init, migrate])
)
