// `tbx source`: the sources a collection imports from, and tokens for paid ones.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { loadAdapter, vendorLines } from "../acquisition/adapter.ts"
import { approve } from "../acquisition/approvals.ts"
import { listFiles } from "../acquisition/git.ts"
import { cleanToken, Secrets, secretService } from "../acquisition/secrets.ts"
import { catalogEntries } from "../curation/catalog.ts"
import { EditRefused, NAME_RE, sourceHead } from "../curation/edit.ts"
import { discover } from "../packages/inspect.ts"
import { applyWrites, json } from "../curation/settle.ts"
import { accessOf, withSchema } from "../store/schema.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { store, withCollection } from "./shared.ts"

const refuse = (reason: string) => new EditRefused({ reason })
const secretPlace = process.platform === "darwin" ? "the Keychain" : "the Secret Service"

const list = Command.make(
  "list",
  { store },
  Effect.fn("source list")(function*(_: { readonly store: Option.Option<string> }) {
    const s = yield* Store
    const secrets = yield* Secrets
    const sources = yield* s.sources
    const ids = Object.keys(sources)
    if (!ids.length) yield* Console.log("No sources yet. Add one with `tbx source add <id> --url <git-url>` (or --api <adapter>).")
    for (const id of ids) {
      const src = sources[id]!
      const token = src.api ? ((yield* secrets.has(id).pipe(Effect.orElseSucceed(() => false))) ? "token stored" : "NO TOKEN") : ""
      yield* Console.log([id, src.url ?? `api ${src.api}`, src.license ?? "", src.branch ? `branch ${src.branch}` : "", src.api ? `paid (${token})` : "", accessOf(src)].filter(Boolean).join("\t"))
    }
  }, withCollection)
).pipe(Command.withDescription("The sources, with token state for paid ones"))

const add = Command.make(
  "add",
  {
    id: Argument.String("id"),
    url: Flag.String("url").pipe(Flag.withDescription("A git repository (https or ssh)"), Flag.optional),
    api: Flag.String("api").pipe(Flag.withDescription("A vendor adapter, for a paid source"), Flag.optional),
    license: Flag.String("license").pipe(Flag.withDescription("Terms to record (default: the catalog entry's)"), Flag.optional),
    branch: Flag.String("branch").pipe(Flag.withDescription("Branch to follow (default: the repository's default)"), Flag.optional),
    access: Flag.Literals("access", ["public", "premium", "private"]).pipe(Flag.withDescription("Who can fetch it (default: premium with --api, else public); private is never published"), Flag.optional),
    store
  },
  Effect.fn("source add")(function*({ id, url, api, license, branch, access }) {
    const s = yield* Store
    if (Option.isSome(url) === Option.isSome(api)) return yield* refuse("usage: tbx source add <id> (--url <git-url> | --api <adapter>) [--license <terms>] [--branch <name>] [--access public|premium|private]")
    if (!NAME_RE.test(id)) return yield* refuse(`invalid source id: ${id}`)
    const sources = { ...(yield* s.sources) }
    if (sources[id]) return yield* refuse(`source ${id} already exists`)
    if (Option.isSome(url) && !/^(https:\/\/|ssh:\/\/|git@)/.test(url.value)) return yield* refuse("the url must use https or ssh")
    // A collection with a catalog reviews a source before adding it.
    const catalog = yield* s.catalog
    let terms = Option.getOrUndefined(license)
    if (Option.isSome(catalog)) {
      const entry = catalogEntries(catalog.value).find((e) => e.id === id)
      if (!entry) return yield* refuse(`${id} has no CATALOG.md entry; review it first`)
      if (entry.verdict === "skip") return yield* refuse(`${id}: the catalog verdict is skip`)
      terms ??= entry.lines.map((l) => l.match(/^- \*\*license:\*\* (.+)$/)?.[1]).find((x) => x !== undefined)
    }
    if (Option.isSome(api)) {
      const { adapter } = yield* loadAdapter(api.value, collectionRoot(s))
      sources[id] = { api: api.value, license: terms ?? "proprietary", ...(Option.isSome(access) && access.value !== "premium" && { access: access.value }) }
      yield* applyWrites(s.root, [{ path: "sources.json", data: json(withSchema("sources", { sources })) }])
      yield* Console.log(`Added paid source ${id} (adapter ${api.value}).`)
      for (const l of vendorLines(adapter)) yield* Console.log(l)
      yield* Console.log(`Next: \`tbx source token ${id}\`, then \`tbx import ${id} skills/<name> --into <plugin>\`.`)
      return
    }
    // Fetch first: a source that cannot be fetched is not registered.
    const src = { url: url.pipe(Option.getOrThrow), ...(terms && { license: terms }), ...(Option.isSome(branch) && { branch: branch.value }), ...(Option.isSome(access) && access.value !== "public" && { access: access.value }) }
    const withNew = { ...sources, [id]: src }
    yield* applyWrites(s.root, [{ path: "sources.json", data: json(withSchema("sources", { sources: withNew })) }])
    const head = yield* sourceHead(id, true).pipe(
      Effect.tapError(() => applyWrites(s.root, [{ path: "sources.json", data: json(withSchema("sources", { sources })) }]).pipe(Effect.ignore))
    )
    yield* Console.log(`Added source ${id} (${terms ?? "no license recorded"}); newest commit ${head.head.slice(0, 7)}.`)
  }, withCollection)
).pipe(Command.withDescription("Add a git source (fetched first) or a paid source with a vendor adapter"))

/** One line without echo from a terminal, or the whole of standard input from a pipe. */
const readSecretLine = (prompt: string) =>
  Effect.sync(() => {
    if (!process.stdin.isTTY) return fs.readFileSync(0, "utf8")
    process.stdout.write(prompt)
    spawnSync("stty", ["-echo"], { stdio: "inherit" })
    let line = ""
    try {
      const buf = Buffer.alloc(1024)
      for (;;) {
        let n: number
        try {
          n = fs.readSync(0, buf, 0, buf.length, null)
        } catch (e) {
          if ((e as { code?: string }).code === "EAGAIN") continue
          throw e
        }
        if (n === 0) break
        line += buf.toString("utf8", 0, n)
        if (line.includes("\n")) break
      }
    } finally {
      spawnSync("stty", ["echo"], { stdio: "inherit" })
      process.stdout.write("\n")
    }
    return line.split(/\r?\n/)[0] ?? ""
  })

const paidSource = Effect.fnUntraced(function*(id: string) {
  const s = yield* Store
  const src = (yield* s.sources)[id]
  if (!src?.api) return yield* refuse(`${id} is not a paid source (see \`tbx source list\`)`)
  return (yield* loadAdapter(src.api, collectionRoot(s))).adapter
})

const token = Command.make(
  "token",
  { id: Argument.String("id"), store },
  Effect.fn("source token")(function*({ id }) {
    yield* paidSource(id)
    const t = cleanToken(yield* readSecretLine(`Token for ${id} (input hidden): `))
    if (typeof t !== "string") return yield* refuse(t.problem)
    yield* (yield* Secrets).store(id, t)
    yield* Console.log(`Stored the token for ${id} in ${secretPlace} (service ${secretService(id)}).`)
  }, withCollection)
).pipe(Command.withDescription("Store a paid source's token in the system's credential store (read hidden, or from a pipe)"))

const approveCommand = Command.make(
  "approve",
  { id: Argument.String("id"), store },
  Effect.fn("source approve")(function*({ id }) {
    const adapter = yield* paidSource(id)
    const host = new URL(adapter.request.url).host
    yield* approve(id, host)
    yield* Console.log(`Approved: the token for ${id} goes to ${host} (${adapter.vendor.name}).`)
  }, withCollection)
).pipe(Command.withDescription("Approve sending a paid source's token to its vendor's host"))

const fetchCommand = Command.make(
  "fetch",
  { id: Argument.String("id"), store },
  Effect.fn("source fetch")(function*({ id }) {
    const s = yield* Store
    const { repo, head } = yield* sourceHead(id, true)
    const found = discover(yield* listFiles(repo, head))
    const imported = new Map<string, string>()
    for (const r of yield* s.recipes) for (const p of r.recipe.parts) if (p.source === id) imported.set(p.path, `${r.plugin}/${p.to}`)
    const followed = new Map<string, string>()
    for (const r of yield* s.recipes) if (r.recipe.follows?.source === id) followed.set(r.recipe.follows.path, r.plugin)
    const line = (indent: string, k: string) => `${indent}${k}${imported.has(k) ? `\t(imported: ${imported.get(k)})` : ""}`
    const plugins = found.plugins.filter((p) => p.skills.length)
    const inPlugins = plugins.reduce((n, p) => n + p.skills.length, 0)
    const extra = found.marketplaces.length ? `; ${found.marketplaces.length} marketplace file(s), not followed` : ""
    if (!plugins.length) {
      yield* Console.log(`${id} at ${head.slice(0, 7)}: ${found.skills.length} skills${extra}`)
      for (const k of found.skills) yield* Console.log(line("  ", k))
    } else {
      yield* Console.log(`${id} at ${head.slice(0, 7)}: ${plugins.length} plugin(s) with ${inPlugins} skills, ${found.skills.length} skills on their own${extra}`)
      for (const p of plugins) {
        const f = followed.get(p.path)
        yield* Console.log(`  plugin ${p.path || "(repository root)"}\t${p.manifests.join(", ")}\t${p.skills.length} skills${f ? `\t(imported whole: ${f})` : ""}`)
        for (const k of p.skills) yield* Console.log(line("    ", k))
      }
      if (found.skills.length) yield* Console.log("  on their own:")
      for (const k of found.skills) yield* Console.log(line("    ", k))
    }
    const empty = found.plugins.length - plugins.length
    if (empty) yield* Console.log(`  (${empty} plugin folder(s) without skills, such as test fixtures, not listed)`)
    if (plugins.length) yield* Console.log(`Import a skill by its path, or a plugin whole by its folder: \`tbx import ${id} <path> --into <plugin>\`.`)
  }, withCollection)
).pipe(Command.withDescription("Fetch a source and list its plugins and skills"))

export const source = Command.make("source").pipe(
  Command.withDescription("Sources: list, add, token, approve, fetch"),
  Command.withSubcommands([list, add, token, approveCommand, fetchCommand])
)
