// The newest npm versions of pinned server packages and vendor installers, kept in the source
// cache's npm.json for `outdated` (which stays offline). Also compares published server packages
// on demand for `upgrade --diff`. Each npm call has a 60-second deadline.
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util"
import { Duration, Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { cacheDir, readNpmCache } from "./cache.ts"

const npm = (args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make("npm", args, { stdin: "ignore", stderr: "ignore" }))
    const [out, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 2 })
    return Number(code) === 0 ? out : undefined
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(60)), Effect.orElseSucceed(() => undefined))

const TextMap = Schema.Record(Schema.String, Schema.String)
const readVersions = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  "dist-tags": Schema.optionalKey(Schema.Struct({ latest: Schema.optionalKey(Schema.String) })),
  time: Schema.optionalKey(TextMap)
})))

const latest = Effect.fnUntraced(function*(pkg: string) {
  const out = yield* npm(["view", pkg, "dist-tags", "time", "--json"])
  const info = yield* readVersions(out).pipe(Effect.orElseSucceed(() => undefined))
  const v = info?.["dist-tags"]?.latest
  return v ? { latest: v, published: info?.time?.[v] ?? null } : undefined
})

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

const readMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
  version: Schema.String,
  scripts: Schema.optionalKey(TextMap),
  dependencies: Schema.optionalKey(TextMap),
  optionalDependencies: Schema.optionalKey(TextMap),
  peerDependencies: Schema.optionalKey(TextMap),
  bin: Schema.optionalKey(Schema.Union([Schema.String, TextMap]))
})))

const metadata = Effect.fnUntraced(function*(spec: string, version: string) {
  const out = yield* npm(["view", spec, "version", "scripts", "dependencies", "optionalDependencies", "peerDependencies", "bin", "--json"])
  const result = yield* readMetadata(out).pipe(Effect.orElseSucceed(() => undefined))
  return result?.version === version ? result : undefined
})

const diffText = (text: string | undefined) =>
  text === undefined ? undefined : stripVTControlCharacters(text.replace(/\r\n/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trimEnd()

const packageName = /^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*$/i
const exactVersion = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i

/** Downloads registry tarballs for comparison with lifecycle scripts disabled. */
export const compareNpm = Effect.fnUntraced(function*(pkg: string, pinned: string, next: string | null) {
  // npm also accepts paths, git refs and ranges. This comparison and its printed command need exact registry versions.
  if (!packageName.test(pkg) || !exactVersion.test(pinned) || next === null || !exactVersion.test(next)) return undefined
  const before = `${pkg}@${pinned}`, after = `${pkg}@${next}`
  const command = ["diff", `--diff=${before}`, `--diff=${after}`, "--ignore-scripts"]
  const [files, from, to] = yield* Effect.all([
    npm([...command, "--no-color", "--diff-name-only"]),
    metadata(before, pinned),
    metadata(after, next)
  ], { concurrency: 3 })
  // npm treats plain filters as path prefixes. The glob matches only the root manifest.
  const manifest = yield* npm([...command, "--no-color", "--no-diff-name-only", "--", "[p]ackage.json"])
  const flags = from && to ? [] as Array<string> : undefined
  if (from && to && flags) {
    const scripts = ["preinstall", "install", "postinstall"].filter((name) =>
      typeof to.scripts?.[name] === "string" && to.scripts[name] !== from.scripts?.[name])
    if (scripts.length) flags.push(`Install scripts added or changed: ${scripts.join(", ")}`)
    const dependencies = (m: typeof from) => new Set(Object.keys({ ...m.dependencies, ...m.optionalDependencies, ...m.peerDependencies }))
    const existing = dependencies(from)
    const added = [...dependencies(to)].filter((name) => !existing.has(name)).sort()
    if (added.length) flags.push(`New dependencies: ${added.map((name) => diffText(name)).join(", ")}`)
    if (!isDeepStrictEqual(from.bin, to.bin)) flags.push("Executable mapping (bin) changed.")
  }
  return { files: diffText(files), manifest: diffText(manifest), flags, command: ["npm", ...command, "--no-diff-name-only"].join(" ") }
})
