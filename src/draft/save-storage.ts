import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import { STRICT } from "../store/catalog-schema.ts"
import { digest } from "./catalog.ts"
import { Digest, DraftId } from "./schema.ts"
import { privateFolder } from "./storage.ts"

export class SaveFault extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const disk = <A>(operation: () => A) => Effect.try({
  try: operation,
  catch: (e) => e instanceof SaveFault ? e : new SaveFault("save-storage", "Could not read or write the save files.")
})

const code = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code
const stat = (file: string) => {
  try { return fs.lstatSync(file) } catch (e) {
    if (code(e) === "ENOENT") return undefined
    throw e
  }
}
const identity = (info: fs.Stats) => [info.dev, info.ino]
const limit = 1024 * 1024
type Bytes = { readonly base64: string; readonly mode: number }
export type Image = Bytes | null
export const SaveName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,79}$/))
const Stamp = Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/))
const header = { v: Schema.Literal(1), stamp: Stamp, target: SaveName, status: Schema.Literals(["pending", "done", "aborted"]) }
const readHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct(header)))

function decodeJournal(text: string) {
  const base64 = Schema.String.check(Schema.isMaxLength(Math.ceil(limit / 3) * 4))
  const image = Schema.NullOr(Schema.Struct({ base64, mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })) }))
  const journal = Schema.Struct({
    ...header, id: Digest, draft: DraftId, direction: Schema.Literals(["save", "inverse"]),
    before: image, after: image, directory: Schema.String, stageInRoot: Schema.Boolean
  })
  const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(journal))(text, STRICT)
  for (const value of [parsed.before, parsed.after]) {
    if (!value) continue
    const bytes = Buffer.from(value.base64, "base64")
    if (bytes.length > limit || bytes.toString("base64") !== value.base64) {
      throw new SaveFault("save-storage", "The save journal contains invalid bytes.")
    }
  }
  return parsed
}
type Journal = ReturnType<typeof decodeJournal>

export const image = (text: string, mode = 0o644): Bytes => ({ base64: Buffer.from(text).toString("base64"), mode })
export function toolboxImage(text: string, mode?: number) {
  if (Buffer.byteLength(text) > limit) throw new SaveFault("limit", "The toolbox exceeds the size limit.")
  return image(text, mode)
}
export const textOf = (value: Bytes) => Buffer.from(value.base64, "base64").toString("utf8")
const same = (a: Image, b: Image) => a?.base64 === b?.base64 && a?.mode === b?.mode

export function readImage(file: string, max = limit): Image {
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (e) {
    if (code(e) === "ENOENT") return null
    if (code(e) === "ELOOP" || code(e) === "EMLINK") throw new SaveFault("unsafe-target", "The toolbox file is a symlink.")
    throw e
  }
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.size > max) throw new SaveFault("unsafe-target", "Expected a regular file within the size limit.")
    const bytes = fs.readFileSync(fd)
    if (bytes.length > max) throw new SaveFault("unsafe-target", "The toolbox exceeds the size limit.")
    return { base64: bytes.toString("base64"), mode: info.mode & 0o777 }
  } finally { fs.closeSync(fd) }
}

export function toolboxPath(root: string, target: string) {
  if (!Schema.is(SaveName)(target)) throw new SaveFault("unsafe-target", "Choose a valid toolbox name.")
  const dir = path.join(root, "toolboxes")
  const collection = stat(root), toolboxes = stat(dir)
  if (!collection?.isDirectory() || fs.realpathSync(root) !== root || (toolboxes && (!toolboxes.isDirectory() || fs.realpathSync(dir) !== dir))) {
    throw new SaveFault("unsafe-target", "Toolbox directory escapes the collection.")
  }
  return { root, dir, target, file: path.join(dir, target + ".json"), relative: "toolboxes/" + target + ".json",
    directory: digest(identity(collection)) + ":" + (toolboxes ? digest(identity(toolboxes)) : "") }
}

type ToolboxPath = ReturnType<typeof toolboxPath>
const journalPath = (dir: string, file: ToolboxPath) => path.join(dir, digest(file.relative) + ".json")
const stagedPath = (file: ToolboxPath, journal: Journal) => path.join(journal.stageInRoot ? file.root : file.dir, ".tbx-save-" + journal.stamp)

function journalText(dir: string, file: ToolboxPath) {
  if (!privateFolder(dir, false)) return
  const record = readImage(journalPath(dir, file), 3 * limit)
  if (!record) return
  if (record.mode !== 0o600) throw new SaveFault("save-storage", "The save journal is invalid.")
  return textOf(record)
}

export function journalHeader(dir: string, file: ToolboxPath) {
  const text = journalText(dir, file)
  if (text !== undefined) return readHeader(text)
}

export function transaction(dir: string, file: ToolboxPath) {
  const text = journalText(dir, file)
  if (text === undefined) return
  const journal = decodeJournal(text)
  if (journal.target !== file.target) throw new SaveFault("save-storage", "The save journal has the wrong target.")
  return journal
}

function syncDirectory(dir: string) {
  const fd = fs.openSync(dir, "r")
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function writeExclusive(file: string, content: Bytes) {
  const fd = fs.openSync(file, "wx", content.mode)
  try {
    fs.writeFileSync(fd, Buffer.from(content.base64, "base64"))
    fs.fchmodSync(fd, content.mode)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

function record(dir: string, file: ToolboxPath, journal: Journal) {
  const destination = journalPath(dir, file)
  const temporary = destination + "." + randomBytes(12).toString("hex")
  try {
    writeExclusive(temporary, image(JSON.stringify(journal) + "\n", 0o600))
    fs.renameSync(temporary, destination)
    syncDirectory(dir)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function checkDirectory(file: ToolboxPath, directory: string, recovering = false) {
  const current = toolboxPath(file.root, file.target).directory
  if (current !== directory && !(recovering && directory.endsWith(":") && current.startsWith(directory))) {
    throw new SaveFault("external-change", "The toolbox directory changed. Inspect the collection before saving again.")
  }
}

/** Recovery observes the published file. It never replaces or removes it. */
export function recoverSave(dir: string, file: ToolboxPath, journal: Journal) {
  checkDirectory(file, journal.directory, true)
  const staged = stagedPath(file, journal)
  if (stat(staged)?.isFile() && same(readImage(staged), journal.after)) fs.unlinkSync(staged)
  const current = readImage(file.file)
  const status = same(current, journal.after) ? "done" : "aborted"
  if (stat(file.dir)) syncDirectory(file.dir)
  if (journal.stageInRoot) syncDirectory(file.root)
  record(dir, file, { ...journal, status })
  return status === "done" ? "finished" : same(current, journal.before) ? "untouched" : "external-edit"
}

/** Other tbx save clients share the lock. The immediate comparison narrows the race with unrelated
 * editors; the filesystem has no atomic compare-and-replace for existing file bytes. */
export function publish(dir: string, file: ToolboxPath, change: Pick<Journal, "id" | "draft" | "before" | "after" | "direction">,
  fault?: (stage: "staged" | "linked" | "published") => void) {
  let journal: Journal = { v: 1, ...change, target: file.target, directory: file.directory, stageInRoot: file.directory.endsWith(":"),
    status: "pending", stamp: randomBytes(12).toString("hex") }
  const staged = stagedPath(file, journal)
  checkDirectory(file, journal.directory)
  if (!same(readImage(file.file), journal.before)) throw new SaveFault("external-change", "The toolbox file changed. Preview it again.")
  record(dir, file, journal)
  if (journal.after) writeExclusive(staged, journal.after)
  fault?.("staged")
  checkDirectory(file, journal.directory)
  if (!same(readImage(file.file), journal.before)) throw new SaveFault("external-change", "The toolbox file changed. Recover the interrupted save.")
  if (journal.stageInRoot) {
    fs.mkdirSync(file.dir)
    syncDirectory(file.root)
    journal = { ...journal, directory: toolboxPath(file.root, file.target).directory }
    record(dir, file, journal)
  }
  if (!journal.after) fs.unlinkSync(file.file)
  else if (!journal.before) {
    try { fs.linkSync(staged, file.file) } catch (e) {
      if (code(e) === "EEXIST") throw new SaveFault("external-change", "Another writer created the toolbox. Recover the interrupted save.")
      throw e
    }
    fault?.("linked")
    fs.unlinkSync(staged)
  } else fs.renameSync(staged, file.file)
  syncDirectory(file.dir)
  if (journal.stageInRoot) syncDirectory(file.root)
  fault?.("published")
  if (!same(readImage(file.file), journal.after)) throw new SaveFault("external-change", "The saved file changed before verification. Recover the interrupted save.")
  record(dir, file, { ...journal, status: "done" })
}
