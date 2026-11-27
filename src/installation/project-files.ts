import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ProjectFileInvalid, ProjectMissing } from "./errors.ts"
import { LegacyLock, LegacyMcpLock, LegacyPin } from "./legacy.ts"
import { Receipt } from "./receipt.ts"
import { RECEIPT } from "./texts.ts"

export const PIN = ".agents/toolbox.json"
export const LOCK = ".agents/toolbox.lock.json"
export const MCP_LOCK = ".agents/toolbox-mcp.lock.json"

/** The pin and both locks of a project, each absent when its file does not exist. */
export interface ProjectFiles {
  readonly project: string
  readonly pin: Option.Option<LegacyPin>
  readonly lock: Option.Option<LegacyLock>
  readonly mcpLock: Option.Option<LegacyMcpLock>
  readonly receipt: Option.Option<Receipt>
}

// A missing file is absent; an unreadable or malformed one is an error, never "absent".
const readOptional = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
  return Effect.fnUntraced(function*(project: string, rel: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(project, rel)
    const invalid = (reason: string) => new ProjectFileInvalid({ file: rel, reason })
    if (!(yield* fs.exists(file).pipe(Effect.mapError((e) => invalid(e.message))))) return Option.none<S["Type"]>()
    const text = yield* fs.readFileString(file).pipe(Effect.mapError((e) => invalid(e.message)))
    return Option.some(yield* decode(text).pipe(Effect.mapError((e) => invalid(e.message))))
  })
}

const readPin = readOptional(LegacyPin)
const readLock = readOptional(LegacyLock)
const readMcpLock = readOptional(LegacyMcpLock)
const readReceipt = readOptional(Receipt)

export const readProjectFiles = Effect.fn("readProjectFiles")(function*(projectArg: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = path.resolve(projectArg)
  const found = yield* fs.exists(project).pipe(Effect.orElseSucceed(() => false))
  if (!found) return yield* new ProjectMissing({ project })
  const [pin, lock, mcpLock, receipt] = yield* Effect.all([readPin(project, PIN), readLock(project, LOCK), readMcpLock(project, MCP_LOCK), readReceipt(project, RECEIPT)])
  return { project, pin, lock, mcpLock, receipt } satisfies ProjectFiles
})
