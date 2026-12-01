// Git. The source caches are blobless clones, and git would fetch a missing object from the
// network on demand. GIT_NO_LAZY_FETCH turns that off for every call, so a missing object is
// an error that callers report, never a silent download. Network access is explicit: `fetch`
// and `clone` below, with a deadline and one retry.
import { Context, Duration, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class GitUnavailable extends Schema.TaggedError<GitUnavailable>()("GitUnavailable", {
  args: Schema.String,
  cause: Schema.Defect()
}) {}

export interface GitResult {
  readonly exitCode: number
  readonly stdout: string
}

export interface GitBytesResult {
  readonly exitCode: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

export interface ExecOptions {
  /** Written to the process's standard input. */
  readonly stdin?: Uint8Array
  readonly timeout?: Duration.Input
}

const LOCAL_TIMEOUT = Duration.seconds(60)
/** Clone and fetch. */
export const NETWORK_TIMEOUT = Duration.minutes(5)

export class Git extends Context.Service<Git, {
  /** Runs `git -C <repo> <args>`; a non-zero exit is a result, not an error. */
  readonly run: (repo: string, args: ReadonlyArray<string>) => Effect.Effect<GitResult, GitUnavailable>
  /** As `run`, with binary output, standard error and optional input. */
  readonly exec: (repo: string, args: ReadonlyArray<string>, options?: ExecOptions) => Effect.Effect<GitBytesResult, GitUnavailable>
}>()("toolbox/acquisition/Git") {
  static readonly layer = Layer.effect(
    Git,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const exec = (repo: string, args: ReadonlyArray<string>, options: ExecOptions = {}) =>
        Effect.gen(function*() {
          const handle = yield* spawner.spawn(ChildProcess.make("git", ["-C", repo, ...args], {
            // Only these transports, whatever a collection says (no ext::, fd:: or git://).
            env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh:file" },
            extendEnv: true,
            stdin: options.stdin ? Stream.succeed(options.stdin) : "ignore",
            killSignal: "SIGKILL"
          }))
          const [stdout, stderr, exitCode] = yield* Effect.all([
            Stream.mkUint8Array(handle.stdout),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode
          ], { concurrency: 3 })
          return { exitCode: Number(exitCode), stdout, stderr }
        }).pipe(
          Effect.scoped,
          Effect.timeout(options.timeout ?? LOCAL_TIMEOUT),
          Effect.mapError((cause) => new GitUnavailable({ args: args.join(" "), cause }))
        )
      const decoder = new TextDecoder()
      const run = (repo: string, args: ReadonlyArray<string>) =>
        exec(repo, args).pipe(Effect.map((r) => ({ exitCode: r.exitCode, stdout: decoder.decode(r.stdout) })))
      return Git.of({ run, exec })
    })
  )
}

/** The commit a revision names, or None. */
export const resolveCommit = Effect.fnUntraced(function*(repo: string, rev: string) {
  const r = yield* (yield* Git).run(repo, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])
  return r.exitCode === 0 ? Option.some(r.stdout.trim()) : Option.none<string>()
})

/** Whether a cached clone was made from `url`: a source id can name another repository later. */
export const originIs = Effect.fnUntraced(function*(repo: string, url: string) {
  const r = yield* (yield* Git).run(repo, ["config", "--get", "remote.origin.url"])
  return r.exitCode === 0 && r.stdout.trim() === url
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

/** Every path at a commit (folders too) with its object id, in one call; None when git cannot list it. */
export const objectIds = Effect.fnUntraced(function*(repo: string, commit: string) {
  const r = yield* (yield* Git).run(repo, ["ls-tree", "-r", "-t", "-z", "--full-tree", commit])
  if (r.exitCode !== 0) return Option.none<ReadonlyMap<string, string>>()
  const ids = new Map<string, string>()
  for (const line of r.stdout.split("\0")) {
    const tab = line.indexOf("\t")
    if (tab > 0) ids.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2]!)
  }
  return Option.some<ReadonlyMap<string, string>>(ids)
})

/** A file's text at a commit; None when it does not exist there or its contents are not cached. */
export const fileAt = Effect.fnUntraced(function*(repo: string, commit: string, path: string) {
  const r = yield* (yield* Git).run(repo, ["show", `${commit}:${path}`])
  return r.exitCode === 0 ? Option.some(r.stdout) : Option.none<string>()
})

// ---------- network ----------

/** A clone or fetch that failed, after one retry; `reason` is git's own message or the deadline. */
export class FetchFailed extends Schema.TaggedError<FetchFailed>()("FetchFailed", {
  what: Schema.String,
  reason: Schema.String
}) {}

/** Git's closing advice, the same for every unreadable repository; it says nothing about this one. */
const BOILERPLATE = /^(fatal: )?(could not read from remote repository\.|please make sure you have the correct access rights|and the repository exists\.)$/i

/**
 * Why git failed, in its own words: its first line that is not the closing advice, without
 * "fatal:" or "error:". Git ends with that advice, so its last line says only "and the repository exists."
 */
export const gitReason = (stderr: string, exitCode: number) => {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean)
  const line = lines.find((l) => !BOILERPLATE.test(l)) ?? lines[0]
  return line?.replace(/^(fatal|error):\s*/i, "") ?? `git exited with ${exitCode}`
}

const network = (what: string, repo: string, args: ReadonlyArray<string>, stdin?: Uint8Array) =>
  Effect.gen(function*() {
    const git = yield* Git
    const r = yield* git.exec(repo, args, stdin ? { stdin, timeout: NETWORK_TIMEOUT } : { timeout: NETWORK_TIMEOUT }).pipe(
      Effect.mapError(() => new FetchFailed({ what, reason: `no answer within ${Duration.format(NETWORK_TIMEOUT)}` }))
    )
    if (r.exitCode !== 0) return yield* new FetchFailed({ what, reason: gitReason(r.stderr, r.exitCode) })
  }).pipe(Effect.retry({ times: 1, schedule: Schedule.spaced(Duration.seconds(2)) }))

/**
 * A URL git may clone: https, ssh (also `git@host:path`) or file, never anything git could read as
 * an option. URLs come from collections, which can be someone else's.
 */
export const gitUrlProblem = (url: string) =>
  /^(https:\/\/|ssh:\/\/|file:\/\/)[^\s]+$/.test(url) || /^git@[A-Za-z0-9.-]+:[^\s-][^\s]*$/.test(url)
    ? undefined
    : `${JSON.stringify(url)} is not a git URL tbx uses (https://, ssh://, git@host:path or file://)`

const checked = (url: string, run: Effect.Effect<void, FetchFailed, Git>) => {
  const problem = gitUrlProblem(url)
  return problem ? Effect.fail(new FetchFailed({ what: url, reason: problem })) : run
}

/** A bare, blobless clone of `url` at `repo`. */
export const clone = (url: string, repo: string) =>
  checked(url, network(url, ".", ["clone", "--quiet", "--bare", "--filter=blob:none", "--", url, repo]))

/** A full working clone (a followed collection: small, read as files). */
export const cloneWorking = (url: string, dir: string) =>
  checked(url, network(url, ".", ["clone", "--quiet", "--depth", "1", "--", url, dir]))

/**
 * Says what a failed fetch most likely means when the repository cannot be read: a private
 * repository, or one that does not exist, looks the same to git.
 */
export const unreadable = (url: string, reason: string) =>
  /not found|could not read|authentication|permission denied|access|does not appear to be a git repository|repository exists|does not exist|403|401|terminal prompts disabled/i.test(reason)
    ? `cannot read ${url}: it is private, or you have no access, or it does not exist. Ask its owner for access, or use a local folder. (git: ${reason})`
    : `cannot fetch ${url}: ${reason}`

/** Fast-forwards a working clone (a followed collection) to its origin's branch. */
export const pullFastForward = (repo: string) => network(repo, repo, ["pull", "--quiet", "--ff-only"])

/** Updates every branch of a blobless clone from its origin. */
export const fetchBranches = (repo: string) =>
  network(repo, repo, ["fetch", "--quiet", "--prune", "--filter=blob:none", "origin", "+refs/heads/*:refs/heads/*"])

/**
 * Downloads the given objects (blobs a blobless clone lacks) in one request. No negotiation, as
 * git's own lazy fetch: otherwise the server takes our commits as "have" and leaves out the blobs
 * they reach, and the fetch fails ("did not send all necessary objects"; GitHub does this).
 */
export const fetchObjects = (repo: string, ids: ReadonlyArray<string>) =>
  network(repo, repo, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin"], new TextEncoder().encode(ids.join("\n") + "\n"))
