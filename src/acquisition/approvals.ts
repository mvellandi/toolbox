// Token-to-host approvals: a source's token goes only to the host the user approved for it.
// Kept in $XDG_STATE_HOME/toolbox/approvals.json (default ~/.local/state/toolbox).
import { createInterface } from "node:readline/promises"
import { Config, Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"

export class ApprovalNeeded extends Schema.TaggedError<ApprovalNeeded>()("ApprovalNeeded", {
  source: Schema.String,
  host: Schema.String,
  refused: Schema.Boolean
}) {
  override get [CliError.userMessage]() {
    return this.refused
      ? `${this.source}: not approved; the token was not sent to ${this.host}`
      : `${this.source}: its token has not been approved for ${this.host}; run \`tbx source approve ${this.source}\` (or run this command in a terminal to be asked)`
  }
}

const File = Schema.Struct({ approvals: Schema.Record(Schema.String, Schema.String) })

export const stateDir = Effect.gen(function*() {
  const path = yield* Path.Path
  const xdg = yield* Config.option(Config.String("XDG_STATE_HOME"))
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  return path.join(Option.getOrElse(Option.filter(xdg, (x) => x.startsWith("/")), () => path.join(home, ".local", "state")), "toolbox")
})

const approvalsFile = Effect.gen(function*() {
  return (yield* Path.Path).join(yield* stateDir, "approvals.json")
})

const readApprovals = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* approvalsFile).pipe(Effect.option)
  if (Option.isNone(text)) return {} as Record<string, string>
  const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(File))(text.value).pipe(Effect.option)
  return Option.match(decoded, { onNone: () => ({}) as Record<string, string>, onSome: (d) => ({ ...d.approvals }) })
})

export const approvedHost = (source: string) => readApprovals.pipe(Effect.map((a) => Option.fromNullishOr(a[source])))

export const approve = Effect.fnUntraced(function*(source: string, host: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* approvalsFile
  const approvals = { ...(yield* readApprovals), [source]: host }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}`
  yield* fs.writeFileString(tmp, JSON.stringify({ approvals }, null, 2) + "\n", { mode: 0o600 })
  yield* fs.rename(tmp, file)
})

/** Approved already, or the user says yes in a terminal; otherwise ApprovalNeeded. */
export const ensureApproved = Effect.fnUntraced(function*(source: string, host: string, vendor: string) {
  const current = yield* approvedHost(source)
  if (Option.isSome(current) && current.value === host) return
  if (!process.stdin.isTTY || !process.stdout.isTTY) return yield* new ApprovalNeeded({ source, host, refused: false })
  const changed = Option.isSome(current) ? ` (approved before: ${current.value})` : ""
  const answer = yield* Effect.promise(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(`Send your ${vendor} token for ${source} to ${host}${changed}? [y/N] `)
    } finally {
      rl.close()
    }
  })
  if (!/^y(es)?$/i.test(answer.trim())) return yield* new ApprovalNeeded({ source, host, refused: true })
  yield* approve(source, host)
})
