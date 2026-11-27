// The journaled writer (docs/design/install.md): every change to a project, and to user-level
// harness files, goes through here. Each operation is recorded before it runs, with the
// digest of what was there, a backup, and the digest it will write. A failure undoes what this
// run wrote, except files changed since (kept and reported); a killed run is finished or
// undone by the next one, or, when that is ambiguous, refused until `tbx recover`.
//
// Synchronous file calls on purpose: the order of each step on disk is the whole point, and a
// kill can come between any two of them.
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import { CliError } from "effect/cli"
import type { Folder } from "../acquisition/folder.ts"

export type Content =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly data: Uint8Array; readonly exec?: boolean; readonly mode?: number }
  | { readonly kind: "tree"; readonly folder: Folder }
  | { readonly kind: "link"; readonly target: string }

export type Op =
  /** Replace a whole path: a file, a folder tree, a link, or nothing. */
  | { readonly kind: "put"; readonly path: string; readonly content: Content; readonly label: string }
  /** Change a shared file as it is at the moment of writing; undefined removes the file. */
  | { readonly kind: "edit"; readonly path: string; readonly edit: (current: string | undefined) => string | undefined; readonly label: string }
  /** Remove a folder if it is empty. */
  | { readonly kind: "rmdir"; readonly path: string; readonly label: string }

interface Entry {
  readonly n: number
  readonly path: string
  readonly label: string
  before: string
  after: string | null
  backup: string | null
  state: "applying" | "applied"
  createdDirs: Array<string>
}

interface JournalFile {
  readonly format: 1
  readonly run: string
  readonly pid: number
  readonly project: string
  readonly startedAt: string
  readonly entries: Array<Entry>
}

export class ApplyFailed extends Schema.TaggedError<ApplyFailed>()("ApplyFailed", {
  reason: Schema.String,
  kept: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    const kept = this.kept.length ? `\nKept, because they changed during the run (check them): ${this.kept.join(", ")}` : ""
    return `${this.reason}\nEverything this run wrote was undone.${kept}`
  }
}

export class ProjectBusy extends Schema.TaggedError<ProjectBusy>()("ProjectBusy", { project: Schema.String, pid: Schema.Number }) {
  override get [CliError.userMessage]() {
    return `another tbx run (process ${this.pid}) is changing ${this.project}; wait for it to finish`
  }
}

export class RecoveryNeeded extends Schema.TaggedError<RecoveryNeeded>()("RecoveryNeeded", {
  project: Schema.String,
  files: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    return `an interrupted tbx run left changes in ${this.project}, and these files changed since: ${this.files.join(", ")}.\nNothing is written until \`tbx recover\` (--undo restores the rest and keeps these; --keep leaves everything as it is).`
  }
}

// ---------- digests ----------

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")

const lstat = (p: string) => {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

/** Walks a folder on disk: relative paths, sorted, with links as links. */
const walk = (dir: string): Array<{ rel: string; abs: string; st: fs.Stats }> => {
  const out: Array<{ rel: string; abs: string; st: fs.Stats }> = []
  const go = (d: string, prefix: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name), rel = prefix ? `${prefix}/${name}` : name
      const st = fs.lstatSync(abs)
      if (st.isDirectory()) go(abs, rel)
      else out.push({ rel, abs, st })
    }
  }
  go(dir, "")
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

/** What is at a path, as one string: absent, a link, a file or a folder tree. */
export const pathDigest = (p: string): string => {
  const st = lstat(p)
  if (!st) return "absent"
  if (st.isSymbolicLink()) return `link:${fs.readlinkSync(p)}`
  if (st.isFile()) return `file:${st.mode & 0o111 ? "x" : ""}${sha(fs.readFileSync(p))}`
  const h = createHash("sha256")
  for (const e of walk(p)) {
    const kind = e.st.isSymbolicLink() ? "link" : e.st.mode & 0o111 ? "exec" : "file"
    const data = e.st.isSymbolicLink() ? Buffer.from(fs.readlinkSync(e.abs)) : fs.readFileSync(e.abs)
    h.update(`${kind}\0${e.rel}\0${data.length}\0`).update(data)
  }
  return `tree:${h.digest("hex")}`
}

const contentDigest = (c: Content): string => {
  if (c.kind === "absent") return "absent"
  if (c.kind === "link") return `link:${c.target}`
  if (c.kind === "file") return `file:${c.exec ? "x" : ""}${sha(c.data)}`
  const h = createHash("sha256")
  for (const e of [...c.folder].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${e.mode}\0${e.path}\0${e.data.length}\0`).update(e.data)
  }
  return `tree:${h.digest("hex")}`
}

// ---------- places ----------

export const projectId = (project: string) => sha(fs.realpathSync(project)).slice(0, 16)
const journalDir = (state: string, project: string) => path.join(state, "journals", projectId(project))
const journalFile = (state: string, project: string) => path.join(journalDir(state, project), "journal.json")
const stagingDir = (project: string, run: string) => path.join(project, ".tbx-staging", run)

const writeAtomic = (file: string, data: Uint8Array | string, mode?: number) => {
  const tmp = `${file}.tbx-${process.pid}-${randomBytes(3).toString("hex")}`
  fs.writeFileSync(tmp, data, mode === undefined ? undefined : { mode })
  if (mode !== undefined) fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, file)
}

const saveJournal = (state: string, j: JournalFile) => writeAtomic(journalFile(state, j.project), JSON.stringify(j, null, 2))

/** mkdir -p, returning the folders it created (outermost first). */
const makeParents = (dir: string): Array<string> => {
  const missing: Array<string> = []
  for (let d = dir; !lstat(d); d = path.dirname(d)) missing.unshift(d)
  for (const d of missing) fs.mkdirSync(d)
  return missing
}

const writeTree = (dir: string, folder: Folder) => {
  fs.mkdirSync(dir, { recursive: true })
  for (const e of folder) {
    const file = path.join(dir, ...e.path.split("/"))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (e.mode === "link") fs.symlinkSync(Buffer.from(e.data).toString(), file)
    else {
      fs.writeFileSync(file, e.data)
      fs.chmodSync(file, e.mode === "exec" ? 0o755 : 0o644)
    }
  }
}

const remove = (p: string) => fs.rmSync(p, { recursive: true, force: true })

// ---------- the project lock ----------

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === "EPERM"
  }
}

const lockFile = (state: string, project: string) => path.join(state, "locks", projectId(project))

const takeLock = (state: string, project: string) => {
  const file = lockFile(state, project)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" })
      return undefined
    } catch {
      const pid = Number(fs.readFileSync(file, "utf8"))
      if (pid && pid !== process.pid && alive(pid)) return pid
      remove(file) // stale: its process is gone
    }
  }
  return undefined
}

const dropLock = (state: string, project: string) => remove(lockFile(state, project))

// ---------- undo ----------

/** Undoes one entry; returns the path when it was changed by someone else and is kept. */
/** Killed after the old content moved to its backup and before the new one was in place. */
const halfway = (e: Entry, now: string) => now === "absent" && e.state === "applying" && e.backup !== null && lstat(e.backup) !== undefined

const undoEntry = (e: Entry): string | undefined => {
  const now = pathDigest(e.path)
  if (halfway(e, now)) {
    const st = lstat(e.backup!)!
    if (st.isDirectory() || st.isSymbolicLink()) fs.renameSync(e.backup!, e.path)
    else writeAtomic(e.path, fs.readFileSync(e.backup!), st.mode & 0o777)
  } else if (now === e.before) {
    // not written, or already restored
  } else if (now === e.after) {
    remove(e.path)
    if (e.backup) {
      const st = lstat(e.backup)
      if (st?.isDirectory() || st?.isSymbolicLink()) fs.renameSync(e.backup, e.path)
      else if (st) {
        const data = fs.readFileSync(e.backup)
        writeAtomic(e.path, data, st.mode & 0o777)
      }
    }
  } else return e.path
  for (const d of [...e.createdDirs].reverse()) {
    try {
      fs.rmdirSync(d)
    } catch {
      // not empty: keep
    }
  }
  return undefined
}

const undoAll = (j: JournalFile) => {
  const kept: Array<string> = []
  for (const e of [...j.entries].reverse()) {
    const k = undoEntry(e)
    if (k) kept.push(k)
  }
  return kept
}

const cleanUp = (state: string, j: JournalFile) => {
  remove(stagingDir(j.project, j.run))
  try {
    fs.rmdirSync(path.dirname(stagingDir(j.project, j.run)))
  } catch {
    // other runs' staging, or not there
  }
  remove(journalDir(state, j.project))
}

// ---------- recovery ----------

export type Recovery = { readonly state: "none" } | { readonly state: "finished" | "undone"; readonly kept: ReadonlyArray<string> } | { readonly state: "ambiguous"; readonly files: ReadonlyArray<string> }

const readJournal = (state: string, project: string): JournalFile | undefined => {
  try {
    return JSON.parse(fs.readFileSync(journalFile(state, project), "utf8")) as JournalFile
  } catch {
    return undefined
  }
}

/** Whether a journal from an interrupted run is waiting, and what it would take. */
export const inspectJournal = (state: string, project: string) => {
  const j = readJournal(state, project)
  if (!j) return undefined
  if (j.pid !== process.pid && alive(j.pid) && fs.existsSync(lockFile(state, project))) return { j, running: true, ambiguous: [] as Array<string> }
  const ambiguous = j.entries.filter((e) => {
    const now = pathDigest(e.path)
    return now !== e.before && now !== e.after && !halfway(e, now)
  }).map((e) => e.path)
  return { j, running: false, ambiguous }
}

/**
 * Finishes or undoes an interrupted run. `auto`: only when unambiguous. `undo`: restore what
 * can be restored, keep files changed since. `keep`: leave everything as it is.
 */
export const recover = (state: string, project: string, mode: "auto" | "undo" | "keep"): Recovery => {
  const found = inspectJournal(state, project)
  if (!found || found.running) return { state: "none" }
  const { j, ambiguous } = found
  if (mode === "keep") {
    cleanUp(state, j)
    return { state: "finished", kept: j.entries.map((e) => e.path) }
  }
  if (mode === "auto" && ambiguous.length) return { state: "ambiguous", files: ambiguous }
  const complete = j.entries.length > 0 && j.entries.every((e) => e.state === "applied") && (j as { complete?: boolean }).complete === true
  if (complete && mode === "auto") {
    cleanUp(state, j)
    return { state: "finished", kept: [] }
  }
  const kept = undoAll(j)
  cleanUp(state, j)
  return { state: "undone", kept }
}

// ---------- apply ----------

/** Test-only: TBX_FAULT_AT=<n> exits before operation n (a killed run); TBX_FAIL_AT=<n> fails there (an error in the run). */
const faultAt = (name: string) => {
  const v = process.env[name]
  return v === undefined || v === "" ? undefined : Number(v)
}

export interface Applied {
  /** Labels of the operations that changed something. */
  readonly changed: ReadonlyArray<string>
}

export const applyOps = (state: string, project: string, ops: ReadonlyArray<Op>) =>
  Effect.gen(function*() {
    const busy = takeLock(state, project)
    if (busy !== undefined) return yield* new ProjectBusy({ project, pid: busy })
    const result = yield* Effect.try({
      try: () => run(state, project, ops),
      catch: (e) => e
    }).pipe(Effect.ensuring(Effect.sync(() => dropLock(state, project))))
    if ("failed" in result) return yield* new ApplyFailed({ reason: result.failed, kept: result.kept })
    return result
  }).pipe(Effect.catchIf((e): e is unknown => !(e instanceof ApplyFailed) && !(e instanceof ProjectBusy), (e) => Effect.fail(new ApplyFailed({ reason: String((e as Error)?.message ?? e), kept: [] }))))

const run = (state: string, project: string, ops: ReadonlyArray<Op>): Applied | { failed: string; kept: Array<string> } => {
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`
  const j: JournalFile & { complete?: boolean } = { format: 1, run: runId, pid: process.pid, project, startedAt: new Date().toISOString(), entries: [] }
  fs.mkdirSync(path.join(journalDir(state, project), "backups"), { recursive: true, mode: 0o700 })
  saveJournal(state, j)
  const staging = stagingDir(project, runId)
  const changed: Array<string> = []
  const kill = faultAt("TBX_FAULT_AT"), fail = faultAt("TBX_FAIL_AT")
  let n = 0
  try {
    for (const op of ops) {
      if (kill === n) process.exit(70)
      if (fail === n) throw new Error(`injected failure before operation ${n}`)
      const before = pathDigest(op.path)
      const st = lstat(op.path)

      if (op.kind === "rmdir") {
        if (st?.isDirectory() && fs.readdirSync(op.path).length === 0) {
          const e: Entry = { n, path: op.path, label: op.label, before, after: "absent", backup: null, state: "applying", createdDirs: [] }
          // An empty folder restores as an empty folder: back it up as one.
          const backup = path.join(staging, `old-${n}`)
          fs.mkdirSync(backup, { recursive: true })
          e.backup = backup
          j.entries.push(e)
          saveJournal(state, j)
          fs.rmdirSync(op.path)
          e.state = "applied"
          saveJournal(state, j)
          changed.push(op.label)
        }
        n++
        continue
      }

      // The new content, from what is there now (an edit applies to the current file).
      let content: Content
      if (op.kind === "edit") {
        const current = st?.isFile() ? fs.readFileSync(op.path, "utf8") : undefined
        const next = op.edit(current)
        if (next === current) {
          n++
          continue
        }
        content = next === undefined ? { kind: "absent" } : { kind: "file", data: Buffer.from(next), exec: Boolean(st && st.mode & 0o111) }
      } else content = op.content
      const after = contentDigest(content)
      if (after === before) {
        n++
        continue
      }

      const e: Entry = { n, path: op.path, label: op.label, before, after, backup: null, state: "applying", createdDirs: [] }
      // Backups: folders and links move into the project's staging folder (same file system);
      // files are copied into the journal.
      if (st?.isDirectory() || st?.isSymbolicLink()) e.backup = path.join(staging, `old-${n}`)
      else if (st) e.backup = path.join(journalDir(state, project), "backups", String(n))
      j.entries.push(e)
      saveJournal(state, j)

      if (st && e.backup) {
        fs.mkdirSync(path.dirname(e.backup), { recursive: true })
        if (st.isDirectory() || st.isSymbolicLink()) fs.renameSync(op.path, e.backup)
        else fs.copyFileSync(op.path, e.backup)
      }
      if (content.kind !== "absent") e.createdDirs = makeParents(path.dirname(op.path))
      saveJournal(state, j)
      if (content.kind === "absent") remove(op.path)
      else if (content.kind === "file") writeAtomic(op.path, content.data, content.mode ?? (content.exec ? 0o755 : st?.isFile() ? st.mode & 0o777 : 0o644))
      else if (content.kind === "link") {
        remove(op.path)
        fs.symlinkSync(content.target, op.path)
      } else {
        const fresh = path.join(staging, `new-${n}`)
        writeTree(fresh, content.folder)
        remove(op.path)
        fs.renameSync(fresh, op.path)
      }
      e.state = "applied"
      saveJournal(state, j)
      changed.push(op.label)
      n++
    }
    if (kill === n) process.exit(70)
    j.complete = true
    saveJournal(state, j)
    cleanUp(state, j)
    return { changed }
  } catch (err) {
    const kept = undoAll(j)
    cleanUp(state, j)
    return { failed: String((err as Error)?.message ?? err), kept }
  }
}

/** Whether an operation would change anything now (for the plan's "up to date"). */
export const wouldChange = (op: Op): boolean => {
  if (op.kind === "rmdir") {
    const st = lstat(op.path)
    return Boolean(st?.isDirectory() && fs.readdirSync(op.path).length === 0)
  }
  if (op.kind === "edit") {
    const st = lstat(op.path)
    const current = st?.isFile() ? fs.readFileSync(op.path, "utf8") : undefined
    return op.edit(current) !== current
  }
  return contentDigest(op.content) !== pathDigest(op.path)
}
