// Fetching a paid source through its adapter (docs/design/adapters.md). The token comes from
// the credential store and goes only to the approved host; redirects are refused, the body is
// bounded, and the response is checked before anything is written. Each fetch becomes a commit
// in the snapshot repository <cache>/<id>.snapshots, so that builds read vendors like git.
import { Config, Duration, Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import type { Adapter } from "./adapter.ts"
import { vendorLines } from "./adapter.ts"
import { ensureApproved } from "./approvals.ts"
import { cacheDir } from "./cache.ts"
import { Git } from "./git.ts"
import { Secrets } from "./secrets.ts"

export class VendorFetchFailed extends Schema.TaggedError<VendorFetchFailed>()("VendorFetchFailed", {
  source: Schema.String,
  reason: Schema.String,
  /** Printed after the reason: the vendor's details, when the token was refused. */
  details: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    return [`${this.source}: ${this.reason}`, ...this.details].join("\n")
  }
}

const NAME_RE = /^(?!.*--)(?!.*\.\.)[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/
export const LIMITS = { body: 64 * 1024 * 1024, files: 2000, file: 16 * 1024 * 1024, retryAfter: 30, timeout: 60 }

const safePath = (p: unknown): p is string =>
  typeof p === "string" && p.length > 0 && p.length <= 512 && !/[\x00-\x1f\x7f\\:]/.test(p) && !p.startsWith("/") &&
  p.split("/").every((s) => s !== "" && s !== "." && s !== "..")

const at = (value: unknown, dotted: string): unknown =>
  dotted.split(".").reduce<unknown>((v, k) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value)

interface VendorSkill {
  readonly name: string
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>
}

/** Reads skills from a response body as the adapter describes; lists every problem. */
export const readSkills = (a: Adapter, data: unknown) => {
  const r = a.response
  const problems: Array<string> = []
  const skills: Array<VendorSkill> = []
  const names = new Set<string>()
  let total = 0
  const list = at(data, r.skills)
  for (const s of Array.isArray(list) ? list : []) {
    const name = at(s, r.name)
    if (typeof name !== "string" || !NAME_RE.test(name) || names.has(name)) {
      problems.push(`skill name not allowed or repeated: ${String(name).slice(0, 80)}`)
      continue
    }
    names.add(name)
    const files: Array<{ path: string; bytes: Uint8Array }> = []
    const raw = at(s, r.files)
    for (const f of Array.isArray(raw) ? raw : []) {
      const p = at(f, r.path)
      if (!safePath(p)) {
        problems.push(`${name}: a file path is not allowed: ${String(p).slice(0, 80)}`)
        continue
      }
      const enc = typeof r.encoding === "string" ? r.encoding : at(f, r.encoding.field) === "base64" ? "base64" : r.encoding.default
      const content = String(at(f, r.content) ?? "")
      const bytes = enc === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8")
      if (bytes.length > LIMITS.file) problems.push(`${name}/${p}: larger than ${LIMITS.file / 1024 / 1024} MB`)
      files.push({ path: p, bytes })
    }
    total += files.length
    if (!files.some((f) => f.path === "SKILL.md")) problems.push(`${name}: no SKILL.md`)
    skills.push({ name, files })
  }
  if (!skills.length) problems.push("no skills in the response")
  if (total > LIMITS.files) problems.push(`${total} files (at most ${LIMITS.files})`)
  const unavailable: Array<string> = []
  if (r.unavailable) {
    const u = at(data, r.unavailable.list)
    for (const x of Array.isArray(u) ? u : []) unavailable.push(r.unavailable.text.replace(/\{(\w+)\}/g, (_, k: string) => String(at(x, k) ?? "")))
  }
  return { skills, problems, unavailable }
}

/** The request URL and headers with the token in place; the URL is never printed. */
const buildRequest = (a: Adapter, token: string, testBase: Option.Option<URL>) => {
  const url = new URL(a.request.url)
  for (const [k, v] of Object.entries(a.request.query ?? {})) url.searchParams.set(k, v.replace("{token}", token))
  const headers: Record<string, string> = { "User-Agent": "tbx" }
  for (const [k, v] of Object.entries(a.request.headers ?? {})) headers[k] = v.replace("{token}", token)
  if (Option.isSome(testBase)) {
    url.protocol = testBase.value.protocol
    url.host = testBase.value.host
  }
  return { url: url.toString(), headers }
}

type Reply = { readonly status: number; readonly retryAfter: number | undefined; readonly body: string } | { readonly error: string }

/** One GET: no redirects, a deadline, a bounded body. */
const get = (url: string, headers: Record<string, string>) =>
  Effect.promise(async (): Promise<Reply> => {
    try {
      const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(LIMITS.timeout * 1000) })
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel()
        return { error: `the vendor answered with a redirect (HTTP ${res.status}); redirects are refused, so the token goes nowhere else` }
      }
      const reader = res.body?.getReader()
      const chunks: Array<Uint8Array> = []
      let size = 0
      for (;;) {
        const r = await reader?.read()
        if (!r || r.done) break
        size += r.value.length
        if (size > LIMITS.body) {
          await reader?.cancel()
          return { error: `the response is larger than ${LIMITS.body / 1024 / 1024} MB` }
        }
        chunks.push(r.value)
      }
      const after = Number(res.headers.get("retry-after"))
      return { status: res.status, retryAfter: Number.isFinite(after) ? after : undefined, body: Buffer.concat(chunks).toString("utf8") }
    } catch (e) {
      const err = e as { name?: string; cause?: { code?: string }; message?: string }
      return { error: err.name === "TimeoutError" ? `no answer within ${LIMITS.timeout} seconds` : `cannot reach the vendor (${err.cause?.code ?? err.message ?? "network error"})` }
    }
  })

/** Fetches a paid source and commits the skills to its snapshot repository. */
export const fetchVendor = Effect.fnUntraced(function*(source: string, adapter: Adapter) {
  const secrets = yield* Secrets
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const git = yield* Git
  const failed = (reason: string, details: ReadonlyArray<string> = []) => new VendorFetchFailed({ source, reason, details })

  const token = yield* secrets.read(source)
  if (Option.isNone(token)) return yield* failed(`no token stored; store yours with \`tbx source token ${source}\``, vendorLines(adapter))
  const host = new URL(adapter.request.url).host
  yield* ensureApproved(source, host, adapter.vendor.name)

  // Testing only: send the request to a local mock vendor.
  const test = yield* Config.option(Config.String("TOOLBOX_API_TEST_URL"))
  const testBase = Option.map(test, (t) => new URL(t))
  if (Option.isSome(testBase) && (testBase.value.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(testBase.value.hostname))) {
    return yield* failed("TOOLBOX_API_TEST_URL must be http on localhost")
  }
  const req = buildRequest(adapter, token.value, testBase)

  let reply = yield* get(req.url, req.headers)
  if ("status" in reply && (reply.status === 429 || reply.status >= 500)) {
    yield* Effect.sleep(Duration.seconds(Math.min(reply.retryAfter ?? 1, LIMITS.retryAfter)))
    reply = yield* get(req.url, req.headers)
  }
  if ("error" in reply) return yield* failed(reply.error)
  if (reply.status === 401 || reply.status === 403) {
    return yield* failed(
      `the token was refused (HTTP ${reply.status}). Membership ended, or the token changed: store a new one with \`tbx source token ${source}\`.`,
      vendorLines(adapter)
    )
  }
  if (reply.status !== 200) return yield* failed(`HTTP ${reply.status}`)
  const data = yield* Effect.try({ try: () => JSON.parse(reply.body) as unknown, catch: () => failed("the response is not JSON") })
  const { skills, problems, unavailable } = readSkills(adapter, data)
  if (problems.length) return yield* failed(`unexpected response, nothing stored:\n  ${problems.join("\n  ")}`)

  // The snapshot repository: skills/<name>/..., one commit per change.
  const cache = yield* cacheDir
  yield* fs.makeDirectory(cache, { recursive: true, mode: 0o700 })
  const repo = path.join(cache, `${source}.snapshots`)
  if (!(yield* fs.exists(path.join(repo, ".git")))) {
    yield* fs.makeDirectory(repo, { recursive: true, mode: 0o700 })
    yield* git.run(repo, ["init", "-q"])
  }
  const root = path.join(repo, "skills")
  yield* fs.remove(root, { recursive: true, force: true })
  for (const s of skills) {
    for (const f of s.files) {
      const dest = path.join(root, s.name, ...f.path.split("/"))
      yield* fs.makeDirectory(path.dirname(dest), { recursive: true })
      yield* fs.writeFile(dest, f.bytes)
    }
  }
  const step = (args: ReadonlyArray<string>) =>
    git.run(repo, args).pipe(Effect.flatMap((r) => (r.exitCode === 0 ? Effect.succeed(r.stdout) : Effect.fail(failed(`git ${args[0]} failed in the snapshot repository`)))))
  yield* step(["add", "-A"])
  if ((yield* step(["status", "--porcelain"])).trim()) {
    yield* step(["-c", "user.name=tbx", "-c", "user.email=tbx@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `snapshot ${new Date().toISOString()}`])
  }
  const head = (yield* step(["rev-parse", "HEAD"])).trim()
  return { repo, head, skills: skills.map((s) => s.name), unavailable }
})
