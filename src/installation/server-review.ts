// MCP servers from an imported collection (docs/design/sharing-collections.md, section E): a
// server is a command an agent runs, or an endpoint it sends project data to, so one that came
// with someone else's collection runs only after the user approves its exact definition. Any
// change to the definition (command, arguments, URL, environment, headers) needs a new approval.
// Kept in $XDG_STATE_HOME/toolbox/servers.json (default ~/.local/state/toolbox), per origin: the
// URL the user followed or copied the collection from (not the collection's own id, which its
// publisher chooses).
import { createHash } from "node:crypto"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { stateDir } from "../acquisition/approvals.ts"

const File = Schema.Struct({ approvals: Schema.Record(Schema.String, Schema.String) })

const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null"

/** The fingerprint of a server definition, as approved. */
export const serverDigest = (definition: unknown) => createHash("sha256").update(canonical(definition)).digest("hex").slice(0, 32)

/** A plugin server that runs code shipped in the plugin (a relative command or argument). */
export const runsBundledCode = (server: unknown) => {
  const s = (server ?? {}) as { command?: unknown; args?: unknown }
  const rel = (v: unknown) => typeof v === "string" && (/^\.{1,2}\//.test(v) || v.includes("${CLAUDE_PLUGIN_ROOT}") || v.includes("${PLUGIN_ROOT}"))
  return rel(s.command) || (Array.isArray(s.args) && s.args.some(rel))
}

/** What an approval of a plugin server covers: its definition, and the plugin's files when it runs them. */
export const pluginServerDigest = (server: unknown, pluginDigest: string) =>
  serverDigest(runsBundledCode(server) ? { server, code: pluginDigest } : server)

/** One line saying what a server does when it runs. */
export const serverSummary = (server: unknown): string => {
  const s = (server ?? {}) as { type?: unknown; command?: unknown; args?: unknown; url?: unknown; env?: unknown; headers?: unknown }
  const names = (o: unknown) => (o && typeof o === "object" ? Object.keys(o) : [])
  const parts: Array<string> = []
  if (typeof s.command === "string") parts.push(`runs \`${[s.command, ...(Array.isArray(s.args) ? s.args.map(String) : [])].join(" ")}\``)
  if (typeof s.url === "string") parts.push(`connects to ${s.url}`)
  if (names(s.env).length) parts.push(`environment: ${names(s.env).join(", ")}`)
  if (names(s.headers).length) parts.push(`headers: ${names(s.headers).join(", ")}`)
  return parts.join("; ") || `a ${String(s.type ?? "server")} server`
}

const file = Effect.gen(function*() {
  return (yield* Path.Path).join(yield* stateDir, "servers.json")
})

const key = (collection: string, server: string) => `${collection} ${server}`

const read = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* file).pipe(Effect.option)
  if (Option.isNone(text)) return {} as Record<string, string>
  const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(File))(text.value).pipe(Effect.option)
  return Option.match(decoded, { onNone: () => ({}) as Record<string, string>, onSome: (d) => ({ ...d.approvals }) })
})

/** Whether this exact definition of `server` (a project server id, or `<plugin>/<server>`) is approved for the collection. */
export const approvedServers = Effect.fnUntraced(function*(origin: string) {
  const all = yield* read
  return (server: string, digest: string) => all[key(origin, server)] === digest
})

export const approveServer = Effect.fnUntraced(function*(origin: string, server: string, digest: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const f = yield* file
  const approvals = { ...(yield* read), [key(origin, server)]: digest }
  yield* fs.makeDirectory(path.dirname(f), { recursive: true, mode: 0o700 })
  const tmp = `${f}.tmp-${process.pid}`
  yield* fs.writeFileString(tmp, JSON.stringify({ approvals }, null, 2) + "\n", { mode: 0o600 })
  yield* fs.rename(tmp, f)
})
