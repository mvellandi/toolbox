// The local source cache: ~/.cache/toolbox-sources/<id>.git (blobless clones of git sources),
// <id>.snapshots (vendor snapshots as commits) and npm.json (npm versions from the last update).
import { Config, Effect, FileSystem, Option, Path, Schema } from "effect"
import type { Source } from "../store/schema.ts"
import { resolveCommit } from "./git.ts"

export const cacheDir = Effect.gen(function*() {
  const path = yield* Path.Path
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  return path.join(home, ".cache", "toolbox-sources")
})

/** Built plugins: $XDG_CACHE_HOME/toolbox/builds, default ~/.cache/toolbox/builds. */
export const buildsDir = Effect.gen(function*() {
  const path = yield* Path.Path
  const xdg = yield* Config.option(Config.String("XDG_CACHE_HOME"))
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  return path.join(Option.getOrElse(Option.filter(xdg, (x) => x.startsWith("/")), () => path.join(home, ".cache")), "toolbox", "builds")
})

/** The newest fetched commit of a source, without network; None when it was never fetched. */
export const cachedSource = Effect.fnUntraced(function*(id: string, src: Source) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = path.join(yield* cacheDir, src.api ? `${id}.snapshots` : `${id}.git`)
  if (!(yield* fs.exists(repo).pipe(Effect.orElseSucceed(() => false)))) return Option.none<{ repo: string; head: string }>()
  const head = yield* resolveCommit(repo, src.api ? "HEAD" : src.branch ?? "HEAD")
  return Option.map(head, (h) => ({ repo, head: h }))
})

const NpmCache = Schema.Record(Schema.String, Schema.Struct({
  latest: Schema.optionalKey(Schema.NullOr(Schema.String)),
  published: Schema.optionalKey(Schema.NullOr(Schema.String))
}))
export type NpmCache = typeof NpmCache.Type

/** npm versions recorded by the last update; empty when there is none or it cannot be read. */
export const readNpmCache = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(yield* cacheDir, "npm.json")).pipe(Effect.option)
  if (Option.isNone(text)) return {} as NpmCache
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(NpmCache))(text.value).pipe(Effect.orElseSucceed(() => ({}) as NpmCache))
})
