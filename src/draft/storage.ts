import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { stateDir } from "../acquisition/approvals.ts"
import { STRICT } from "../store/catalog-schema.ts"
import { DraftFault, DraftId, LocalRecord, refuse } from "./schema.ts"

const MAX_BYTES = 8 * 1024 * 1024
const readRecord = Schema.decodeUnknownSync(Schema.fromJsonString(LocalRecord))
const validateRecord = Schema.decodeUnknownSync(LocalRecord)
const validId = Schema.is(DraftId)
const uid = process.getuid?.()

const errorCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code
const asFault = (e: unknown) => e instanceof DraftFault ? e : new DraftFault({ error: "storage" })
const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: asFault })

function stat(file: string) {
  try {
    return fs.lstatSync(file)
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined
    throw e
  }
}

/** Resolve existing parents before mkdir, including a state directory reached through a symlink. */
function outsideRepository(dir: string) {
  if (!path.isAbsolute(dir)) refuse("storage")
  let existing = dir
  while (!stat(existing)) existing = path.dirname(existing)
  for (let parent = fs.realpathSync(existing); ; parent = path.dirname(parent)) {
    if (stat(path.join(parent, ".git")) || stat(path.join(parent, "toolbox-collection.json"))) refuse("storage")
    if (path.dirname(parent) === parent) break
  }
}

function privateMode(info: fs.Stats) {
  if ((uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) refuse("storage")
}

export function privateFolder(dir: string, create: boolean) {
  outsideRepository(dir)
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = stat(dir)
  if (!info) return false
  if (!info.isDirectory()) refuse("storage")
  privateMode(info)
  return true
}

function load(dir: string, id: string): LocalRecord | undefined {
  let fd: number
  try {
    fd = fs.openSync(path.join(dir, id + ".json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined
    throw e
  }
  try {
    const info = fs.fstatSync(fd)
    privateMode(info)
    if (!info.isFile() || info.size > MAX_BYTES || info.nlink !== 1) refuse("storage")
    const record = readRecord(fs.readFileSync(fd, "utf8"), STRICT)
    if (record.draft !== id) refuse("storage")
    return record
  } finally {
    fs.closeSync(fd)
  }
}

function replace(dir: string, record: LocalRecord, beforeReplace?: () => void) {
  const serialized = JSON.stringify(validateRecord(record, STRICT)) + "\n"
  if (Buffer.byteLength(serialized) > MAX_BYTES) refuse("limit")
  const tmp = path.join(dir, "." + record.draft + "-" + randomBytes(12).toString("hex"))
  const fd = fs.openSync(tmp, "wx", 0o600)
  try {
    try {
      fs.writeFileSync(fd, serialized)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    beforeReplace?.()
    fs.renameSync(tmp, path.join(dir, record.draft + ".json"))
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

interface StorageOptions {
  readonly beforeReplace?: () => void
}

interface Update<A> {
  readonly value: A
  readonly next?: LocalRecord
}

interface Storage {
  readonly read: (id: string) => Effect.Effect<LocalRecord | undefined, DraftFault>
  readonly ids: Effect.Effect<ReadonlyArray<string>, DraftFault>
  readonly update: <A>(id: string, f: (current: LocalRecord | undefined) => Update<A>) => Effect.Effect<A, DraftFault>
  readonly lockedRead: <A, E, R>(id: string, use: (current: LocalRecord | undefined) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | DraftFault, R>
}

/** The lock lives outside Git. Closing the connection or process death releases the OS lock. */
export const withLocalLock = <A, E, R>(dir: string, key: string, timeout: number, use: Effect.Effect<A, E, R>) => Effect.gen(function*() {
  const { DatabaseSync } = yield* Effect.tryPromise({ try: () => import("node:sqlite"), catch: asFault })
  return yield* Effect.acquireUseRelease(attempt(() => {
    privateFolder(dir, true)
    const lock = path.join(dir, key + ".lock")
    const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
    try {
      const info = fs.fstatSync(fd)
      privateMode(info)
      if (!info.isFile() || info.nlink !== 1) refuse("storage")
    } finally {
      fs.closeSync(fd)
    }
    const db = new DatabaseSync(lock, { timeout })
    try {
      db.exec("BEGIN EXCLUSIVE")
      return db
    } catch (e) {
      db.close()
      if ((e as { errcode?: number }).errcode === 5) throw new DraftFault({ error: "busy", retry: "retry" })
      throw e
    }
  }), () => use, (db) => Effect.sync(() => db.close()))
})

export function localStorage(dir: string, options: StorageOptions = {}): Storage {
  return {
    read: (id) => attempt(() => {
      if (!validId(id)) refuse("invalid")
      return privateFolder(dir, false) ? load(dir, id) : undefined
    }),
    ids: attempt(() => privateFolder(dir, false)
      ? fs.readdirSync(dir).filter((file) => file.endsWith(".json") && validId(file.slice(0, -5))).map((file) => file.slice(0, -5)).sort()
      : []),
    lockedRead: (id, use) => validId(id)
      ? withLocalLock(dir, id, 0, attempt(() => load(dir, id)).pipe(Effect.flatMap(use)))
      : Effect.fail(new DraftFault({ error: "invalid" })),
    update: (id, f) => validId(id) ? withLocalLock(dir, id, 1500, attempt(() => {
      // A killed writer can leave its private temporary file before the rename.
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith("." + id + "-") && /^[a-f0-9]{24}$/.test(entry.slice(id.length + 2))) {
          fs.unlinkSync(path.join(dir, entry))
        }
      }
      const result = f(load(dir, id))
      if (result.next) replace(dir, result.next, options.beforeReplace)
      return result.value
    })) : Effect.fail(new DraftFault({ error: "invalid" }))
  }
}

export class DraftStorage extends Context.Service<DraftStorage, Storage>()("toolbox/draft/Storage") {
  static readonly layer = Layer.effect(DraftStorage, stateDir.pipe(Effect.map((dir) => localStorage(path.join(dir, "drafts")))))
}
