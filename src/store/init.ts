// Writing a new, empty collection (`collection init`).
import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Schema } from "effect"
import { CliError } from "effect/cli"
import type { Entry } from "../acquisition/folder.ts"
import { writeFolder } from "../acquisition/folder.ts"
import { COLLECTION_FILE, COLLECTION_FORMAT } from "./store.ts"
import { withSchema } from "./schema.ts"

export class CollectionTargetInvalid extends Schema.TaggedError<CollectionTargetInvalid>()("CollectionTargetInvalid", {
  dir: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `${this.dir}: ${this.reason}`
  }
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

/** The target must not exist, or be an empty folder. */
const checkTarget = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(dir))) return
  const entries = yield* fs.readDirectory(dir)
  if (entries.length) return yield* new CollectionTargetInvalid({ dir, reason: "not empty; choose a new folder" })
})

const enc = new TextEncoder()
const text = (path: string, value: string): Entry => ({ path, mode: "file", data: enc.encode(value) })

/** Writes the entries as `dir` (an empty folder there is replaced). */
const writeAll = Effect.fnUntraced(function*(dir: string, entries: ReadonlyArray<Entry>) {
  const fs = yield* FileSystem.FileSystem
  if (yield* fs.exists(dir)) yield* fs.remove(dir)
  yield* writeFolder(dir, [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
})

const header = (name: string) => json(withSchema("collection", { format: COLLECTION_FORMAT, id: `c-${randomBytes(6).toString("hex")}`, name }))

export const initCollection = Effect.fnUntraced(function*(dir: string, name: string) {
  yield* checkTarget(dir)
  yield* writeAll(dir, [text(COLLECTION_FILE, header(name)), text("sources.json", json(withSchema("sources", { sources: {} })))])
})
