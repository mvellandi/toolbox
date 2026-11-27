// MCP servers for each harness (ported from the legacy CLI; facts in docs/harnesses.md of the
// owner's store). A concrete server is { type: "stdio", command, args, env?, cwd? } or
// { type: "http" | "sse", url, headers? }. Env and header values are literals or ${env:NAME}
// references. Each adapter translates one server for its harness, or says why it cannot.
import path from "node:path"

export type Concrete =
  | { readonly type: "stdio"; readonly command: string; readonly args: ReadonlyArray<string>; readonly env?: Readonly<Record<string, string>>; readonly cwd?: string }
  | { readonly type: "http" | "sse"; readonly url: string; readonly headers?: Readonly<Record<string, string>> }

/** A server as a plugin's mcp.json or a servers/<id>.json declares it. */
export interface Declared {
  readonly type: string
  readonly command?: string
  readonly args?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
}

/** A secret reference: the whole value, optionally with "Bearer " (SEP-2633's form). */
export const ENV_REF = /^(Bearer )?\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/

/** Why a declared server is not allowed, or undefined. */
export const serverProblem = (s: unknown): string | undefined => {
  const d = s as Record<string, unknown> | null
  const allowed = ({ stdio: ["type", "command", "args", "env", "cwd"], "streamable-http": ["type", "url", "headers"], sse: ["type", "url", "headers"] } as Record<string, Array<string>>)[String(d?.type)]
  if (!d || !allowed) return "unknown or missing type"
  const extra = Object.keys(d).filter((k) => !allowed.includes(k))
  if (extra.length) return `unexpected fields: ${extra.join(", ")}`
  if (d.type === "stdio") {
    if (typeof d.command !== "string" || /\s/.test(d.command)) return "command must be one token"
    const env = d.env as Record<string, unknown> | undefined
    if (env && ("PLUGIN_ROOT" in env || "PLUGIN_DATA" in env)) return "env must not set PLUGIN_ROOT or PLUGIN_DATA"
  } else {
    let u: URL
    try {
      u = new URL(String(d.url))
    } catch {
      return "url is not absolute"
    }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return "url must use https (http only for loopback)"
    if (u.username || u.password || u.hash) return "url must not contain user info or a fragment"
  }
  return undefined
}

const expand = (value: string, root: string, data: string) => value.replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_, k: string) => (k === "PLUGIN_ROOT" ? root : data))

/** A plugin's server with its paths filled in (root: the installed plugin; data: its data folder). */
export const concreteServer = (s: Declared, root: string, data: string): Concrete => {
  if (s.type !== "stdio") return { type: s.type === "sse" ? "sse" : "http", url: s.url!, ...(s.headers && { headers: s.headers }) }
  const command = s.command!.startsWith("./") ? path.join(root, s.command!) : s.command!
  const cwd = s.cwd ? (s.cwd.startsWith("./") ? path.join(root, s.cwd) : expand(s.cwd, root, data)) : root
  const env = { ...Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, expand(v, root, data)])), PLUGIN_ROOT: root, PLUGIN_DATA: data }
  return { type: "stdio", command, args: (s.args ?? []).map((a) => expand(a, root, data)), env, cwd }
}

const splitRefs = (obj: Readonly<Record<string, string>> | undefined) => {
  const literal: Record<string, string> = {}
  const refs: Array<{ key: string; bearer: boolean; name: string }> = []
  for (const [key, value] of Object.entries(obj ?? {})) {
    const m = value.match(ENV_REF)
    if (m) refs.push({ key, bearer: Boolean(m[1]), name: m[2]! })
    else literal[key] = value
  }
  return { literal, refs }
}
const nonEmpty = (o: Record<string, string>) => (Object.keys(o).length ? o : undefined)

export type Translated<T> = { readonly entry: T } | { readonly skip: string }

/** Claude Code (.mcp.json) expands ${NAME}. */
export const claudeEntry = (s: Concrete): Record<string, unknown> => {
  const sub = (o: Readonly<Record<string, string>> | undefined) => o && Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}")]))
  if (s.type === "stdio") return { type: "stdio", command: s.command, args: s.args, ...(s.env && { env: sub(s.env) }), ...(s.cwd && { cwd: s.cwd }) }
  return { type: s.type, url: s.url, ...(s.headers && { headers: sub(s.headers) }) }
}

const tomlStr = (s: string) => JSON.stringify(s)
const tomlTable = (obj: Record<string, string>) => `{ ${Object.entries(obj).map(([k, v]) => `${tomlStr(k)} = ${tomlStr(v)}`).join(", ")} }`

/** Codex (.codex/config.toml): env_vars forwards variables; bearer_token_env_var and env_http_headers read headers from the environment; no SSE. */
export const codexEntry = (name: string, s: Concrete): Translated<string> => {
  const lines = [`[mcp_servers.${tomlStr(name)}]`]
  if (s.type === "sse") return { skip: "Codex has no SSE transport" }
  if (s.type === "stdio") {
    const { literal, refs } = splitRefs(s.env)
    const bad = refs.find((r) => r.bearer || r.key !== r.name)
    if (bad) return { skip: `env ${bad.key} must be \${env:${bad.key}} for Codex` }
    lines.push(`command = ${tomlStr(s.command)}`, `args = [${s.args.map(tomlStr).join(", ")}]`)
    if (nonEmpty(literal)) lines.push(`env = ${tomlTable(literal)}`)
    if (refs.length) lines.push(`env_vars = [${refs.map((r) => tomlStr(r.name)).join(", ")}]`)
    if (s.cwd) lines.push(`cwd = ${tomlStr(s.cwd)}`)
  } else {
    const { literal, refs } = splitRefs(s.headers)
    lines.push(`url = ${tomlStr(s.url)}`)
    const bearer = refs.find((r) => r.bearer)
    if (bearer && bearer.key.toLowerCase() !== "authorization") return { skip: `header ${bearer.key}: "Bearer" only in Authorization` }
    if (bearer) lines.push(`bearer_token_env_var = ${tomlStr(bearer.name)}`)
    if (nonEmpty(literal)) lines.push(`http_headers = ${tomlTable(literal)}`)
    const envHeaders = Object.fromEntries(refs.filter((r) => !r.bearer).map((r) => [r.key, r.name]))
    if (nonEmpty(envHeaders)) lines.push(`env_http_headers = ${tomlTable(envHeaders)}`)
  }
  return { entry: lines.join("\n") }
}

/** Kimi Code (.kimi-code/mcp.json): literal values; only a bearer token from the environment. */
export const kimiEntry = (s: Concrete): Translated<Record<string, unknown>> => {
  if (s.type === "stdio") {
    const { literal, refs } = splitRefs(s.env)
    const bad = refs.find((r) => r.bearer || r.key !== r.name)
    if (bad) return { skip: `env ${bad.key}: Kimi takes only literal env values` }
    return { entry: { command: s.command, args: s.args, ...(nonEmpty(literal) && { env: literal }), ...(s.cwd && { cwd: s.cwd }) } }
  }
  const { literal, refs } = splitRefs(s.headers)
  const bad = refs.find((r) => !r.bearer || r.key.toLowerCase() !== "authorization")
  if (bad) return { skip: `header ${bad.key}: Kimi reads only a bearer token from the environment` }
  return {
    entry: { ...(s.type === "sse" && { transport: "sse" }), url: s.url, ...(nonEmpty(literal) && { headers: literal }), ...(refs.length && { bearerTokenEnvVar: refs[0]!.name }) }
  }
}

/** A disabled Kimi entry, so that Kimi does not run the untranslated Claude entry of the same name. */
export const kimiDisabled = (s: Concrete): Record<string, unknown> =>
  s.type === "stdio" ? { command: s.command, enabled: false } : { ...(s.type === "sse" && { transport: "sse" }), url: s.url, enabled: false }

export type Owner = "plugins" | "project"
export const TOML_MARKERS: Record<Owner, { readonly begin: string; readonly end: string }> = {
  plugins: { begin: "# BEGIN toolbox-managed (do not edit)", end: "# END toolbox-managed" },
  project: { begin: "# BEGIN toolbox project MCP (do not edit)", end: "# END toolbox project MCP" }
}

/** The text without the owner's managed block (trimmed, as the legacy CLI leaves it). */
export const removeTomlBlock = (text: string, owner: Owner) => {
  const { begin, end } = TOML_MARKERS[owner]
  const start = text.indexOf(begin)
  const stop = text.indexOf(end, start)
  if (start === -1 || stop === -1) return text
  return (text.slice(0, start) + text.slice(stop + end.length)).replace(/\n{3,}/g, "\n\n").trim()
}

/** Replaces (or removes, with no blocks) the owner's block; undefined when the file would be empty. */
export const setTomlBlock = (text: string | undefined, owner: Owner, blocks: ReadonlyArray<string>): string | undefined => {
  const base = text === undefined ? "" : removeTomlBlock(text, owner).trimEnd()
  if (!blocks.length) return base ? base + "\n" : undefined
  const { begin, end } = TOML_MARKERS[owner]
  return (base ? base + "\n\n" : "") + [begin, ...blocks, end].join("\n") + "\n"
}
