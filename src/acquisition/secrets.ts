// Vendor tokens in the system's credential store: the macOS Keychain (`security`, service
// "toolbox-<source id>", as the legacy CLI) or the Secret Service on Linux (`secret-tool`).
// A token goes to and from these tools on standard input and output, never as an argument,
// and is never written to a file or the output.
import { Context, Duration, Effect, Layer, Option, Schema, Stream } from "effect"
import { CliError } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class SecretsUnavailable extends Schema.TaggedError<SecretsUnavailable>()("SecretsUnavailable", {
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}

export const secretService = (source: string) => `toolbox-${source}`

/** Printable ASCII without spaces, as vendor installers check. */
export const TOKEN_RE = /^[\x21-\x7e]+$/

export class Secrets extends Context.Service<Secrets, {
  readonly read: (source: string) => Effect.Effect<Option.Option<string>, SecretsUnavailable>
  /** Whether a token is stored; on macOS without reading it. */
  readonly has: (source: string) => Effect.Effect<boolean, SecretsUnavailable>
  readonly store: (source: string, token: string) => Effect.Effect<void, SecretsUnavailable>
}>()("toolbox/acquisition/Secrets") {
  static readonly layer = Layer.effect(
    Secrets,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const mac = process.platform === "darwin"
      const tool = mac ? "security" : "secret-tool"
      const run = (args: ReadonlyArray<string>, input?: string) =>
        Effect.gen(function*() {
          const handle = yield* spawner.spawn(ChildProcess.make(tool, args, {
            stdin: input === undefined ? "ignore" : Stream.succeed(new TextEncoder().encode(input)),
            stderr: "ignore"
          }))
          const [stdout, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 2 })
          return { stdout, exitCode: Number(exitCode) }
        }).pipe(
          Effect.scoped,
          Effect.timeout(Duration.seconds(30)),
          Effect.mapError(() =>
            new SecretsUnavailable({
              reason: mac ? "cannot use the Keychain (`security`)" : "cannot use the Secret Service: install `secret-tool` (libsecret), which paid sources need"
            })
          )
        )
      const read = (source: string) =>
        run(mac ? ["find-generic-password", "-s", secretService(source), "-w"] : ["lookup", "service", secretService(source)]).pipe(
          Effect.map((r) => (r.exitCode === 0 && r.stdout.trim() ? Option.some(r.stdout.trim()) : Option.none<string>()))
        )
      const has = (source: string) =>
        mac
          ? run(["find-generic-password", "-s", secretService(source)]).pipe(Effect.map((r) => r.exitCode === 0))
          : read(source).pipe(Effect.map(Option.isSome))
      const store = (source: string, token: string) =>
        Effect.gen(function*() {
          const name = secretService(source)
          // `security -i` reads its command from standard input; -X takes the token as hex, so no
          // character of it can break the command line.
          const r = mac
            ? yield* run(["-i"], `add-generic-password -U -a ${process.env.USER ?? "tbx"} -s ${name} -l ${name} -X ${Buffer.from(token, "utf8").toString("hex")}\n`)
            : yield* run(["store", `--label=${name}`, "service", name], token)
          if (r.exitCode !== 0) return yield* new SecretsUnavailable({ reason: `could not store the token (${tool} exited with ${r.exitCode})` })
        })
      return Secrets.of({ read, has, store })
    })
  )
}

/** A token as pasted: keeps only the value of a pasted `--token=...` and strips quotes. */
export const cleanToken = (raw: string): string | { readonly problem: string } => {
  let token = raw.trim()
  const flag = token.match(/--token[= ]\s*["']?([^\s"']+)/)
  if (flag) token = flag[1]!
  token = token.replace(/^["']|["']$/g, "")
  if (!token) return { problem: "no token given" }
  if (TOKEN_RE.test(token)) return token
  const kinds = [
    /\s/.test(token) && "a space or line break",
    /[^\x00-\x7f]/.test(token) && "a non-ASCII character",
    /[\x00-\x1f\x7f]/.test(token) && "a control character"
  ].filter(Boolean)
  return { problem: `the token contains ${kinds.join(" and ") || "an unexpected character"}; copy only the value after --token=` }
}
