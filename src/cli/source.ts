// `tbx source`: the sources a collection imports from, and tokens for paid ones.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { Console, Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { loadAdapter } from "../acquisition/adapter.ts"
import { approve } from "../acquisition/approvals.ts"
import { listFiles } from "../acquisition/git.ts"
import { cleanToken, Secrets, secretService } from "../acquisition/secrets.ts"
import { EditRefused, sourceHead } from "../curation/edit.ts"
import { sourceListing } from "../curation/listing.ts"
import { accessOf } from "../store/schema.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { store, withCollection } from "./shared.ts"

const refuse = (reason: string) => new EditRefused({ reason })
export const secretPlace = process.platform === "darwin" ? "the Keychain" : "the Secret Service"

const list = Command.make(
  "list",
  { store },
  Effect.fn("source list")(function*(_: { readonly store: Option.Option<string> }) {
    const s = yield* Store
    const secrets = yield* Secrets
    const sources = yield* s.sources
    const ids = Object.keys(sources)
    if (!ids.length) yield* Console.log("No sources yet. List one with `tbx catalog add <git-url> --category <id>` (or --api <adapter> --id <id>).")
    for (const id of ids) {
      const src = sources[id]!
      const token = src.api ? ((yield* secrets.has(id).pipe(Effect.orElseSucceed(() => false))) ? "token stored" : "NO TOKEN") : ""
      yield* Console.log([id, src.url ?? `api ${src.api}`, src.license ?? "", src.branch ? `branch ${src.branch}` : "", src.api ? `paid (${token})` : "", accessOf(src)].filter(Boolean).join("\t"))
    }
  }, withCollection)
).pipe(Command.withDescription("The sources, with token state for paid ones"))

/** One line without echo from a terminal, or the whole of standard input from a pipe. */
export const readSecretLine = (prompt: string) =>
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
  return (yield* loadAdapter(src.api, collectionRoot(Option.getOrElse(yield* s.memberOf("source", id), () => s)))).adapter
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
    const imported = new Map<string, string>()
    for (const r of yield* s.recipes) for (const p of r.recipe.parts) if (p.source === id) imported.set(p.path, `${r.plugin}/${p.to}`)
    const followed = new Map<string, string>()
    for (const r of yield* s.recipes) if (r.recipe.follows?.source === id) followed.set(r.recipe.follows.path, r.plugin)
    for (const l of sourceListing({ label: id, head, files: yield* listFiles(repo, head), imported, followed, importAs: id })) yield* Console.log(l)
  }, withCollection)
).pipe(Command.withDescription("Fetch a source and list its plugins and skills"))

export const source = Command.make("source").pipe(
  Command.withDescription("Sources (catalog entries with a git or api locator; `tbx catalog add` lists one): list, token, approve, fetch"),
  Command.withSubcommands([list, token, approveCommand, fetchCommand])
)
