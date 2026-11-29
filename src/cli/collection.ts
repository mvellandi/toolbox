// `tbx collection`: create one, and manage the list of collections tbx reads together
// (docs/design/sharing-collections.md, F): `add`, `remove`, `list`.
import { Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { Argument, CliError, Command, Flag } from "effect/cli"
import { buildsDir } from "../acquisition/cache.ts"
import { cloneWorking, Git, unreadable } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { initCollection } from "../store/init.ts"
import { collectionName, configFile } from "../store/names.ts"
import { accessOf } from "../store/schema.ts"
import { COLLECTION_FILE, followedDir, Store } from "../store/store.ts"
import type { StoreApi } from "../store/store.ts"

const name = Flag.String("name").pipe(Flag.withDescription("The collection's name"), Flag.withDefault("Toolboxes"))

class CollectionListRefused extends Schema.TaggedError<CollectionListRefused>()("CollectionListRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}
const refuse = (reason: string) => new CollectionListRefused({ reason })

const init = Command.make(
  "init",
  { dir: Flag.String("dir").pipe(Flag.withDescription("Folder for the new collection (must not exist, or be empty)")), name },
  Effect.fn("collection init")(function*({ dir, name }) {
    const path = yield* Path.Path
    const target = path.resolve(dir)
    yield* initCollection(target, name)
    yield* Console.log(`Created collection ${name} in ${target}. Put it under git, then add sources (\`tbx source add\`), or list it with others: \`tbx collection add ${target}\`.`)
  })
).pipe(Command.withDescription("Create an empty collection"))

/** The config as JSON, and the list it holds now (an older single `collection`, or ~/toolbox-collection, becomes the first entry). */
const readConfig = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* configFile
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
  let config: Record<string, unknown> = {}
  try {
    config = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    return yield* refuse(`${file} is not valid JSON; fix it first`)
  }
  const home = process.env.HOME ?? ""
  let list: Array<string>
  if (Array.isArray(config.collections)) list = config.collections.filter((c): c is string => typeof c === "string")
  else if (typeof config.collection === "string") list = [config.collection]
  else list = (yield* fs.exists(path.join(home, "toolbox-collection", COLLECTION_FILE))) ? ["~/toolbox-collection"] : []
  return { file, config, list }
})

const writeConfig = Effect.fnUntraced(function*(file: string, config: Record<string, unknown>, list: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { collection: _, ...rest } = config
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(file, JSON.stringify({ ...rest, collections: list }, null, 2) + "\n")
})

const tilde = (p: string) => {
  const home = process.env.HOME ?? ""
  return home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p
}
const isUrl = (s: string) => /^(https:\/\/|ssh:\/\/|git@|file:\/\/)/.test(s)

/** What one listed collection is: a folder of the user's, or a followed URL. */
const describeMember = (m: StoreApi) => (m.followed ? `followed: ${Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url })}` : tilde(m.root))

/**
 * Downloads the followed collections the config lists but the cache lacks (`tbx update` runs it
 * first, so a fresh machine with a config alone can start). Messages go to stderr.
 */
export const fetchMissingFollowed = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { list } = yield* readConfig
  const builds = yield* buildsDir
  const failures: Array<string> = []
  for (const entry of list) {
    const named = /[/:~]/.test(entry) || entry.startsWith(".") ? Option.none<{ url: string }>() : yield* collectionName(entry)
    const url = Option.isSome(named) ? named.value.url : isUrl(entry) ? entry : undefined
    if (!url) continue
    const dir = followedDir(builds, path, url)
    if (yield* fs.exists(path.join(dir, COLLECTION_FILE))) continue
    yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore)
    yield* fs.makeDirectory(path.dirname(dir), { recursive: true })
    const r = yield* cloneWorking(url, dir).pipe(Effect.as(undefined), Effect.catchTag("FetchFailed", (e) => Effect.succeed(unreadable(url, e.reason))))
    if (r) failures.push(r)
    else yield* Console.error(`Downloaded followed collection ${entry}.`)
  }
  return failures
})

const add = Command.make(
  "add",
  { target: Argument.String("folder-url-or-name").pipe(Argument.withDescription("A collection folder of yours, or a git URL or collection name (such as tbx) to follow")) },
  Effect.fn("collection add")(function*({ target }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { file, config, list } = yield* readConfig
    const named = /[/:~]/.test(target) || target.startsWith(".") ? Option.none<{ url: string }>() : yield* collectionName(target)
    const url = Option.isSome(named) ? named.value.url : isUrl(target) ? target : undefined
    let entry: string
    if (url) {
      entry = Option.isSome(named) ? target : url
      // Followed: cloned into the cache now, refreshed by `tbx update`.
      const dir = followedDir(yield* buildsDir, path, url)
      if (!(yield* fs.exists(dir))) {
        yield* fs.makeDirectory(path.dirname(dir), { recursive: true })
        yield* cloneWorking(url, dir).pipe(Effect.mapError((e) => refuse(unreadable(url, e.reason))))
      }
      if (!(yield* fs.exists(path.join(dir, COLLECTION_FILE)))) {
        yield* fs.remove(dir, { recursive: true })
        return yield* refuse(`${url} is not a collection (no ${COLLECTION_FILE}). To import skills from it, use \`tbx import ${url} <path>...\``)
      }
    } else {
      const dir = path.resolve(target.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
      if (!(yield* fs.exists(path.join(dir, COLLECTION_FILE)))) return yield* refuse(`${dir} is not a collection (no ${COLLECTION_FILE}); create one with \`tbx collection init --dir ${dir}\``)
      entry = tilde(dir)
    }
    const resolved = (e: string) => (isUrl(e) || !/[/~.]/.test(e[0] ?? "") ? e : path.resolve(e.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")))
    if (list.some((e) => resolved(e) === resolved(entry))) return yield* refuse(`${entry} is listed already (see \`tbx collection list\`)`)
    yield* writeConfig(file, config, [...list, entry])
    yield* Console.log(`Added ${entry} to the collections in ${tilde(file)}.`)

    // What it brings, read together with the others.
    const report = Effect.gen(function*() {
      const u = yield* Store
      const m = u.members.at(-1)!
      const secrets = yield* Secrets
      const toolboxes = yield* m.toolboxNames
      yield* Console.log(`${describeMember(m)}: ${toolboxes.length} toolbox(es)${toolboxes.length ? `: ${toolboxes.join(", ")}` : ""}.`)
      const sources = yield* m.sources
      for (const [id, src] of Object.entries(sources)) {
        if (accessOf(src) !== "premium") continue
        const has = yield* secrets.has(id).pipe(Effect.orElseSucceed(() => false))
        if (has) continue
        const users: Array<string> = []
        for (const r of yield* m.recipes) if (r.recipe.parts.some((p) => p.source === id)) users.push(r.plugin)
        yield* Console.log(`  ${id}: premium, no token here; its parts in ${users.length} plugin(s) will be left out (\`tbx source token ${id}\` once you have access).`)
      }
      const clashes: Array<string> = []
      for (const other of u.members.slice(0, -1)) {
        for (const t of toolboxes) if (yield* other.hasToolbox(t)) clashes.push(`toolbox ${t}`)
        const ps = yield* other.pluginNames
        for (const p of yield* m.pluginNames) if (ps.includes(p)) clashes.push(`plugin ${p}`)
      }
      if (clashes.length) yield* Console.log(`  Also in an earlier collection (that one wins): ${clashes.join(", ")}. Rename one; \`tbx check\` reports these.`)
    }).pipe(Effect.provide(Store.layer(Option.none())), Effect.provide(Secrets.layer))
    yield* report
  }, (effect) => effect.pipe(Effect.provide(Git.layer)))
).pipe(Command.withDescription("Add a collection to the ones tbx reads together: a folder of yours, or a git URL or name to follow (read-only, refreshed by tbx update)"))

const remove = Command.make(
  "remove",
  { target: Argument.String("entry").pipe(Argument.withDescription("A listed folder, URL or name (see tbx collection list)")) },
  Effect.fn("collection remove")(function*({ target }) {
    const path = yield* Path.Path
    const { file, config, list } = yield* readConfig
    const norm = (e: string) => (isUrl(e) || !/^[/~.]/.test(e) ? e : path.resolve(e.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")))
    const keep = list.filter((e) => norm(e) !== norm(target))
    if (keep.length === list.length) return yield* refuse(`${target} is not listed; listed: ${list.join(", ") || "none"}`)
    yield* writeConfig(file, config, keep)
    yield* Console.log(`Removed ${target} from the collections in ${tilde(file)}. Its files stay where they are.`)
  })
).pipe(Command.withDescription("Stop reading a collection (its files stay)"))

const listCommand = Command.make(
  "list",
  {},
  Effect.fn("collection list")(function*() {
    const u = yield* Store
    for (const m of u.members) {
      const toolboxes = yield* m.toolboxNames
      yield* Console.log(`${describeMember(m)}\t${toolboxes.length} toolbox(es)\t${Object.keys(yield* m.sources).length} source(s)`)
    }
    if (u.members.length === 1) yield* Console.log("One collection. Read others with it: `tbx collection add <folder | url | name>`.")
  }, (effect) => effect.pipe(Effect.provide(Store.layer(Option.none()))))
).pipe(Command.withDescription("The collections tbx reads, in order (the first one wins on a name)"))

export const collection = Command.make("collection").pipe(
  Command.withDescription("Create a collection, and manage the ones tbx reads together: add, remove, list"),
  Command.withSubcommands([init, add, remove, listCommand])
)
