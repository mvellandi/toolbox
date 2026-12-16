// A folder read from a git object store into memory: the unit that build adjusts and digests.
// Works for blobless clones (missing blobs are fetched in one request when allowed) and for
// vendor snapshot repositories (which have every object).
import { createHash } from "node:crypto"
import { Effect, FileSystem, Path, Schema } from "effect"
import { fetchObjects, Git, gitReason, objectExists } from "./git.ts"

export type Mode = "file" | "exec" | "link"

export interface Entry {
  /** Relative to the folder, with `/`. */
  readonly path: string
  readonly mode: Mode
  /** File contents, or a link's target. */
  readonly data: Uint8Array
}

/** Entries sorted by path (code-unit order). */
export type Folder = ReadonlyArray<Entry>

export class FolderUnreadable extends Schema.TaggedError<FolderUnreadable>()("FolderUnreadable", {
  path: Schema.String,
  reason: Schema.String
}) {}

const MODES: Record<string, Mode> = { "100644": "file", "100755": "exec", "120000": "link" }
const byPath = (a: Entry, b: Entry) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
const text = new TextDecoder()

/** Parses `git cat-file --batch` output: `<id> <type> <size>\n<bytes>\n` per object. */
const parseBatch = (out: Uint8Array) => {
  const objects = new Map<string, Uint8Array>()
  let at = 0
  while (at < out.length) {
    const nl = out.indexOf(10, at)
    if (nl < 0) break
    const [id, type, size] = text.decode(out.subarray(at, nl)).split(" ")
    if (type === "missing" || size === undefined) return { objects, missing: id }
    const n = Number(size)
    objects.set(id!, out.subarray(nl + 1, nl + 1 + n))
    at = nl + 1 + n + 1
  }
  return { objects, missing: undefined }
}

/**
 * The folder (or file) `path` at `commit`, and its git object id (the input digest: the same in every clone).
 * With `fetch`, blobs a blobless clone lacks are downloaded from its origin first.
 */
export const readFolder = Effect.fnUntraced(function*(repo: string, commit: string, path: string, options: { readonly fetch: boolean }) {
  const git = yield* Git
  const fail = (reason: string) => new FolderUnreadable({ path, reason })
  const tree = yield* git.run(repo, ["rev-parse", "--verify", "--quiet", `${commit}:${path}`])
  const type = tree.exitCode === 0 ? (yield* git.run(repo, ["cat-file", "-t", tree.stdout.trim()])).stdout.trim() : ""
  if (type !== "tree" && type !== "blob") return yield* fail(`no folder or file ${path} at ${commit.slice(0, 7)}`)

  // A file is a one-entry folder whose entry has the empty path (see `under`).
  // The empty path is the whole tree.
  const listing = yield* git.exec(repo, ["ls-tree", "-r", "-z", "--full-tree", commit, ...(path ? ["--", path] : [])])
  if (listing.exitCode !== 0) return yield* fail(listing.stderr.trim())
  const prefix = type === "blob" ? path : path ? `${path}/` : ""
  const items: Array<{ path: string; mode: Mode; id: string }> = []
  for (const line of text.decode(listing.stdout).split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t")
    const [mode, , id] = line.slice(0, tab).split(" ")
    const file = line.slice(tab + 1)
    const m = MODES[mode!]
    if (!m) return yield* fail(`${file}: unsupported entry (mode ${mode}, for example a submodule)`)
    if (type === "blob" ? file !== path : !file.startsWith(prefix)) continue
    items.push({ path: file.slice(prefix.length), mode: m, id: id! })
  }

  const ids = [...new Set(items.map((i) => i.id))]
  const input = new TextEncoder().encode(ids.join("\n") + "\n")
  const check = yield* git.exec(repo, ["cat-file", "--batch-check"], { stdin: input })
  // Some Git versions abort the batch when lazy fetching is disabled and a blob is absent.
  const missing = check.exitCode === 0
    ? text.decode(check.stdout).split("\n").filter((l) => l.endsWith(" missing")).map((l) => l.split(" ")[0]!)
    : yield* Effect.filter(ids, (id) => objectExists(repo, id).pipe(Effect.map((exists) => !exists)))
  if (missing.length) {
    if (!options.fetch) return yield* fail(`${missing.length} files are not in the cache (offline)`)
    yield* fetchObjects(repo, missing).pipe(Effect.mapError((e) => fail(`cannot download its files: ${e.reason}`)))
  }

  const batch = yield* git.exec(repo, ["cat-file", "--batch"], { stdin: input })
  if (batch.exitCode !== 0) return yield* fail(gitReason(batch.stderr, batch.exitCode))
  const { objects, missing: still } = parseBatch(batch.stdout)
  const unread = still ?? ids.find((id) => !objects.has(id))
  if (unread) return yield* fail(`object ${unread} is missing from the cache`)
  const folder = items.map((i) => ({ path: i.path, mode: i.mode, data: objects.get(i.id)! })).sort(byPath)
  return { tree: tree.stdout.trim(), folder: folder as Folder }
})

/** Where an entry of a part lands: below the part's `to`, or at `to` itself for a file part. */
export const under = (to: string, entry: string) => (entry ? `${to}/${entry}` : to)

/** A part's own entries, back out of a built plugin. */
export const partEntries = (folder: Folder, to: string): Folder =>
  folder.flatMap((e) => (e.path === to ? [{ ...e, path: "" }] : e.path.startsWith(`${to}/`) ? [{ ...e, path: e.path.slice(to.length + 1) }] : []))

/** The content digest (`t1`): SHA-256 over each entry's mode, path, length and contents. */
export const digest = (folder: Folder) => {
  const h = createHash("sha256")
  for (const e of [...folder].sort(byPath)) {
    h.update(`${e.mode}\0${e.path}\0${e.data.length}\0`)
    h.update(e.data)
  }
  return `t1:${h.digest("hex")}`
}

/** A relative path with no empty, `.` or `..` segment and no backslash. */
const SAFE_ENTRY_RE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^/\\\0]+(?:\/[^/\\\0]+)*$/

/** Writes a folder to `dir` (which must not exist), through a temporary sibling and a rename. */
export const writeFolder = Effect.fnUntraced(function*(dir: string, folder: Folder) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Every entry stays inside: a relative path, and never below an entry that is a link.
  const links = folder.filter((e) => e.mode === "link").map((e) => e.path)
  for (const e of folder) {
    if (!SAFE_ENTRY_RE.test(e.path)) return yield* Effect.die(new Error(`refusing to write ${JSON.stringify(e.path)}: not a path inside the folder`))
    const below = links.find((l) => e.path.startsWith(`${l}/`))
    if (below) return yield* Effect.die(new Error(`refusing to write ${e.path}: ${below} is a link`))
  }
  yield* fs.makeDirectory(path.dirname(dir), { recursive: true })
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`
  yield* fs.remove(tmp, { recursive: true, force: true })
  for (const e of folder) {
    const file = path.join(tmp, ...e.path.split("/"))
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    if (e.mode === "link") yield* fs.symlink(text.decode(e.data), file)
    else yield* fs.writeFile(file, e.data, { mode: e.mode === "exec" ? 0o755 : 0o644 })
  }
  yield* fs.rename(tmp, dir)
})

/** A folder on disk, read into memory (links stay links; the executable bit is kept). */
export const readDiskFolder = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out: Array<Entry> = []
  for (const rel of (yield* fs.readDirectory(dir, { recursive: true })).sort()) {
    const p = path.join(dir, rel)
    const posix = rel.split(path.sep).join("/")
    const link = yield* fs.readLink(p).pipe(Effect.option)
    if (link._tag === "Some") {
      out.push({ path: posix, mode: "link", data: new TextEncoder().encode(link.value) })
      continue
    }
    const info = yield* fs.stat(p)
    if (info.type !== "File") continue
    out.push({ path: posix, mode: (info.mode & 0o111) ? "exec" : "file", data: yield* fs.readFile(p) })
  }
  return out.sort(byPath) as Folder
})
