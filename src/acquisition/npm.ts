// The newest npm versions of pinned server packages and vendor installers, kept in the source
// cache's npm.json for `outdated` (which stays offline). Asked with `npm view`, 60 seconds each.
import { Duration, Effect, FileSystem, Path, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { cacheDir, readNpmCache } from "./cache.ts"

const latest = (pkg: string) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make("npm", ["view", pkg, "dist-tags", "time", "--json"], { stdin: "ignore", stderr: "ignore" }))
    const [out, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 2 })
    if (Number(code) !== 0) return undefined
    const info = JSON.parse(out) as { "dist-tags"?: { latest?: string }; time?: Record<string, string> }
    const v = info["dist-tags"]?.latest
    return v ? { latest: v, published: info.time?.[v] ?? null } : undefined
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(60)), Effect.orElseSucceed(() => undefined))

/** Asks npm for each package and records the answers; a package npm cannot answer keeps its old entry. */
export const refreshNpm = Effect.fnUntraced(function*(packages: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cache: Record<string, unknown> = { ...(yield* readNpmCache) }
  for (const pkg of new Set(packages)) {
    const r = yield* latest(pkg)
    if (r) cache[pkg] = { ...r, checkedAt: new Date().toISOString() }
  }
  const dir = yield* cacheDir
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, "npm.json")
  yield* fs.writeFileString(`${file}.tmp`, JSON.stringify(cache, null, 2) + "\n")
  yield* fs.rename(`${file}.tmp`, file)
})
