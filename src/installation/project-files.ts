import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ProjectFileInvalid, ProjectMissing } from "./errors.ts"
import { Pin } from "./pin.ts"
import { Receipt } from "./receipt.ts"
import { RECEIPT } from "./texts.ts"

export const PIN = ".agents/toolbox.json"

/** The pin and the receipt of a project, each absent when its file does not exist. */
export interface ProjectFiles {
  readonly project: string
  readonly pin: Option.Option<Pin>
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

const readPin = readOptional(Pin)
const readReceipt = readOptional(Receipt)

export const readProjectFiles = Effect.fn("readProjectFiles")(function*(projectArg: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = path.resolve(projectArg)
  const found = yield* fs.exists(project).pipe(Effect.orElseSucceed(() => false))
  if (!found) return yield* new ProjectMissing({ project })
  const [pin, receipt] = yield* Effect.all([readPin(project, PIN), readReceipt(project, RECEIPT)])
  return { project, pin, receipt } satisfies ProjectFiles
})
