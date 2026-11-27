// The content hash of a folder, as recorded in upstream.json: SHA-256 over each file's relative
// path and contents (a link's target), in path order, first 16 hex digits. Same as the legacy CLI.
import { createHash } from "node:crypto"
import { Effect, FileSystem, Path } from "effect"

export const treeHash = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Array<string> = []
  const walk = (d: string): Effect.Effect<void, unknown> =>
    Effect.gen(function*() {
      for (const name of yield* fs.readDirectory(d)) {
        const p = path.join(d, name)
        const info = yield* fs.stat(p).pipe(Effect.orElseSucceed(() => undefined))
        const link = yield* fs.readLink(p).pipe(Effect.option)
        if (link._tag === "None" && info?.type === "Directory") yield* walk(p)
        else files.push(p)
      }
    })
  yield* walk(dir)
  const h = createHash("sha256")
  for (const f of files.sort()) {
    h.update(path.relative(dir, f) + "\0")
    const link = yield* fs.readLink(f).pipe(Effect.option)
    h.update(link._tag === "Some" ? "link:" + link.value : yield* fs.readFile(f))
    h.update("\0")
  }
  return h.digest("hex").slice(0, 16)
})
