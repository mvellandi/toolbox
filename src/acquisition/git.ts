// Git, read-only and offline: the source caches are blobless clones, and git would fetch a
// missing object from the network on demand. GIT_NO_LAZY_FETCH turns that off, so a missing
// object is an error that callers report, never a silent download.
import { Context, Duration, Effect, Layer, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class GitUnavailable extends Schema.TaggedError<GitUnavailable>()("GitUnavailable", {
  args: Schema.String,
  cause: Schema.Defect()
}) {}

export interface GitResult {
  readonly exitCode: number
  readonly stdout: string
}

const TIMEOUT = Duration.seconds(60)

export class Git extends Context.Service<Git, {
  /** Runs `git -C <repo> <args>`; a non-zero exit is a result, not an error. */
  readonly run: (repo: string, args: ReadonlyArray<string>) => Effect.Effect<GitResult, GitUnavailable>
}>()("toolbox/acquisition/Git") {
  static readonly layer = Layer.effect(
    Git,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const run = (repo: string, args: ReadonlyArray<string>) =>
        Effect.gen(function*() {
          const handle = yield* spawner.spawn(ChildProcess.make("git", ["-C", repo, ...args], {
            env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
            extendEnv: true,
            stdin: "ignore",
            stderr: "ignore"
          }))
          const [stdout, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 2 })
          return { exitCode: Number(exitCode), stdout }
        }).pipe(
          Effect.scoped,
          Effect.timeout(TIMEOUT),
          Effect.mapError((cause) => new GitUnavailable({ args: args.join(" "), cause }))
        )
      return Git.of({ run })
    })
  )
}

/** The commit a revision names, or None. */
export const resolveCommit = Effect.fnUntraced(function*(repo: string, rev: string) {
  const r = yield* (yield* Git).run(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])
  return r.exitCode === 0 ? Option.some(r.stdout.trim()) : Option.none<string>()
})

/** The object id of `<commit>:<path>` (a tree or a blob), or None when the path does not exist there. */
export const objectId = Effect.fnUntraced(function*(repo: string, commit: string, path: string) {
  const r = yield* (yield* Git).run(repo, ["rev-parse", "--verify", "--quiet", `${commit}:${path}`])
  return r.exitCode === 0 ? Option.some(r.stdout.trim()) : Option.none<string>()
})

export const objectExists = Effect.fnUntraced(function*(repo: string, spec: string) {
  return (yield* (yield* Git).run(repo, ["cat-file", "-e", spec])).exitCode === 0
})

/** Files that differ between two commits (trees only; needs no file contents). */
export const changedPaths = Effect.fnUntraced(function*(repo: string, from: string, to: string) {
  const r = yield* (yield* Git).run(repo, ["diff", "--name-only", "--no-renames", from, to])
  return r.exitCode === 0 ? Option.some(r.stdout.split("\n").filter(Boolean)) : Option.none<Array<string>>()
})

export const listFiles = Effect.fnUntraced(function*(repo: string, commit: string) {
  const r = yield* (yield* Git).run(repo, ["ls-tree", "-r", "--name-only", commit])
  return r.exitCode === 0 ? r.stdout.split("\n").filter(Boolean) : []
})

/** A file's text at a commit; None when it does not exist there or its contents are not cached. */
export const fileAt = Effect.fnUntraced(function*(repo: string, commit: string, path: string) {
  const r = yield* (yield* Git).run(repo, ["show", `${commit}:${path}`])
  return r.exitCode === 0 ? Option.some(r.stdout) : Option.none<string>()
})
