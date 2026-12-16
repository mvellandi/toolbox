// The planner (docs/design/install.md): what the project should have (toolboxes, project
// servers, the pin) and what it has (receipt, harness files) in; the operations
// for the journaled writer and the next receipt out. It writes nothing, and every refusal
// happens here, so a refused command leaves the project as it was.
import { approvedServers, pluginServerDigest, serverDigest, serverSummary } from "./server-review.ts"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { CliError } from "effect/cli"
import { parse as parseToml } from "smol-toml"
import type { Entry, Folder } from "../acquisition/folder.ts"
import { digest } from "../acquisition/folder.ts"
import { toolboxContents } from "../curation/contents.ts"
import { authorizeImport, refusalLines, serverInput } from "../curation/gate.ts"
import { prepareSelection, resolveDefinitions } from "../curation/selection-build.ts"
import { describeGap, skillsInRecipeOrder } from "../curation/selection.ts"
import type { Catalog } from "../store/catalog-schema.ts"
import { SERVER_PART } from "../store/catalog-schema.ts"
import { hasSubsets, toolboxPluginName } from "../store/schema.ts"
import type { Concrete, Declared, Owner } from "../harness/mcp.ts"
import { claudeEntry, codexEntry, concreteServer, ENV_REF, kimiDisabled, kimiEntry, serverProblem, setTomlBlock, TOML_MARKERS } from "../harness/mcp.ts"
import { NAME_RE } from "../packages/formats.ts"
import { inspect } from "../packages/inspect.ts"
import { errors as problemErrors, render } from "../packages/problem.ts"
import { canonical } from "../store/canonical.ts"
import { serverId, Store } from "../store/store.ts"
import type { ItemKind, StoreApi } from "../store/store.ts"
import type { Op } from "./journal.ts"
import { wouldChange } from "./journal.ts"
import type { Pin } from "./pin.ts"
import type { PerHarness, Receipt } from "./receipt.ts"
import { emptyHarness } from "./receipt.ts"
import { FIXED_EXCLUDES, hookBlock, MANIFEST, manifestText, MARK_BEGIN, RECEIPT, withAgentsSection, withExcludes, withHookBlock, withoutBlock } from "./texts.ts"

export class PlanRefused extends Schema.TaggedError<PlanRefused>()("PlanRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}
const refuse = (reason: string) => new PlanRefused({ reason })

const AGENT_PROCESS_RE = /^(claude|codex|node|bun|opencode|gemini|kimi)/i
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n"
const enc = new TextEncoder()

const exists = (p: string) => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}
const inside = (root: string, p: string) => {
  const r = path.relative(root, p)
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r))
}
const readText = (p: string) => (fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : undefined)
const readJsonFile = (p: string, rel: string): Record<string, unknown> | PlanRefused => {
  const t = readText(p)
  if (t === undefined) return {}
  try {
    const v = JSON.parse(t) as unknown
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : refuse(`${rel}: not a JSON object`)
  } catch (e) {
    return refuse(`${rel}: not valid JSON (${(e as Error).message}); fix it, then run tbx again`)
  }
}

// ---------- plugins ----------

export interface LoadedPlugin {
  readonly name: string
  readonly version: string
  readonly description: string | undefined
  readonly skills: ReadonlyArray<string>
  readonly servers: Readonly<Record<string, Declared>>
  readonly folder: Folder
  readonly build: string | undefined
}

/** A plugin folder read into memory and checked (Agent Plugins 1.0). */
export const loadPlugin = (name: string, dir: string, warnings: Array<string>): LoadedPlugin | PlanRefused => {
  const errors: Array<string> = []
  const manifest = readJsonFile(path.join(dir, "plugin.json"), `plugin ${name}: plugin.json`)
  if (manifest instanceof PlanRefused) return manifest
  const folder: Array<Entry> = []
  const walk = (d: string, prefix: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      const abs = path.join(d, n), rel = prefix ? `${prefix}/${n}` : n
      const st = fs.lstatSync(abs)
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(abs)
        let real: string | undefined
        try {
          real = fs.realpathSync(abs)
        } catch {
          real = undefined
        }
        if (!real || !inside(fs.realpathSync(dir), real)) errors.push(`link outside plugin root: ${rel}`)
        folder.push({ path: rel, mode: "link", data: enc.encode(target) })
      } else if (st.isDirectory()) walk(abs, rel)
      else folder.push({ path: rel, mode: st.mode & 0o111 ? "exec" : "file", data: fs.readFileSync(abs) })
    }
  }
  walk(dir, "")
  // The same check as every build: an Agent Plugin whose skills have a matching name and a description.
  const pkg = inspect(folder, { built: true })
  for (const p of problemErrors(pkg.problems)) if (!p.message.startsWith("link outside")) errors.push(render(p).replace(/^error: /, ""))
  const skills = pkg._tag === "AgentPlugin" ? pkg.skills.filter((k) => !problemErrors(k.problems).length).map((k) => k.name) : []
  const servers: Record<string, Declared> = {}
  if (fs.existsSync(path.join(dir, "mcp.json"))) {
    const mcp = readJsonFile(path.join(dir, "mcp.json"), `plugin ${name}: mcp.json`)
    if (mcp instanceof PlanRefused) return mcp
    if (pkg._tag === "AgentPlugin" && typeof mcp.mcpServers === "object" && mcp.mcpServers !== null && !pkg.problems.some((p) => p.path === "mcp.json" && p.severity === "error")) {
      for (const [n, s] of Object.entries(mcp.mcpServers as Record<string, unknown>)) {
        const problem = serverProblem(s)
        if (problem) warnings.push(`${name}: MCP server ${n} skipped: ${problem}`)
        else servers[n] = s as Declared
      }
    }
  }
  if (errors.length) return refuse(`${name}:\n  ${errors.join("\n  ")}`)
  return {
    name,
    version: typeof manifest.version === "string" ? manifest.version : "unversioned",
    description: typeof manifest.description === "string" ? manifest.description : undefined,
    skills,
    servers,
    folder,
    build: undefined
  }
}

// ---------- project servers ----------

/** servers/<id>.json, checked; secrets only as ${env:NAME}, every NAME declared in "env". */
const loadServer = (root: string, id: string, catalog: Catalog): { def: Record<string, unknown>; server: Declared; env: Record<string, string> } | PlanRefused => {
  const file = path.join(root, "servers", `${id}.json`)
  if (!NAME_RE.test(id) || !fs.existsSync(file)) return refuse(`unknown MCP server: ${id} (see \`tbx mcp list\`)`)
  const def = readJsonFile(file, `servers/${id}.json`)
  if (def instanceof PlanRefused) return def
  const errors: Array<string> = []
  if (def.name !== id) errors.push("name must equal the file name")
  if (typeof def.description !== "string") errors.push("missing description")
  const problem = serverProblem(def.server)
  if (problem) errors.push(`server: ${problem}`)
  const declared = (def.env ?? {}) as Record<string, string>
  for (const [n, kind] of Object.entries(declared)) if (!["required", "optional"].includes(kind)) errors.push(`env ${n} must be "required" or "optional"`)
  const s = (def.server ?? {}) as Declared
  const values = [s.command, ...(s.args ?? []), s.url, s.cwd].filter((v): v is string => typeof v === "string")
  if (values.some((v) => v.includes("${"))) errors.push("${...} is allowed only in env and header values")
  for (const [k, v] of Object.entries({ ...s.env, ...s.headers })) {
    if (!v.includes("${")) continue
    const m = v.match(ENV_REF)
    if (!m) errors.push(`${k}: a reference must be the whole value: \${env:NAME} or Bearer \${env:NAME}`)
    else if (!declared[m[2]!]) errors.push(`${k}: ${m[2]} is not declared in "env"`)
  }
  if (typeof s.command === "string" && s.command.startsWith("./")) errors.push("a project server cannot use a relative command")
  if (errors.length) return refuse(`servers/${id}.json:\n  ${errors.join("\n  ")}`)
  // The import gate: the catalog of the collection that defines it allows exactly this definition.
  const refused = authorizeImport(catalog, id, [{ path: SERVER_PART, input: serverInput({ server: def.server, env: def.env }) }])
  if (refused.length) return refuse(`MCP server ${id} is not approved in its collection's catalog:\n  ${refusalLines(id, refused).join("\n  ")}`)
  return { def, server: s, env: declared }
}

/** The server for this machine: an unset optional variable is left out; an unset required one keeps it pending. */
const resolveServer = (server: Declared, env: Record<string, string>): { server: Concrete } | { pending: Array<string> } => {
  const unset = Object.entries(env).filter(([n]) => !process.env[n])
  const required = unset.filter(([, k]) => k === "required").map(([n]) => n)
  if (required.length) return { pending: required }
  const optional = new Set(unset.map(([n]) => n))
  const keep = (o: Readonly<Record<string, string>> | undefined) => {
    const r = Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => !optional.has(v.match(ENV_REF)?.[2] ?? "")))
    return Object.keys(r).length ? r : undefined
  }
  const e = keep(server.env), h = keep(server.headers)
  if (server.type === "stdio") return { server: { type: "stdio", command: server.command!, args: server.args ?? [], ...(e && { env: e }), ...(server.cwd && { cwd: server.cwd }) } }
  return { server: { type: server.type === "sse" ? "sse" : "http", url: server.url!, ...(h && { headers: h }) } }
}

// ---------- git and harnesses ----------

const git = (cwd: string, args: ReadonlyArray<string>) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  return r.status === 0 ? r.stdout.trim() : undefined
}
export const gitCommonDir = (project: string) => {
  const d = git(project, ["rev-parse", "--git-common-dir"])
  return d === undefined ? undefined : path.resolve(project, d)
}
export const mainCheckout = (project: string) => {
  const common = gitCommonDir(project)
  return common && path.basename(common) === ".git" ? path.dirname(common) : project
}

/** Git repositories inside a project folder that is not one itself (a multi-repo project). */
export const childRepos = (project: string) => {
  const repos: Array<string> = []
  const dirs = (d: string) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
    } catch {
      return []
    }
  }
  for (const e of dirs(project)) {
    const p = path.join(project, e.name)
    if (exists(path.join(p, ".git"))) repos.push(p)
    else for (const f of dirs(p)) if (exists(path.join(p, f.name, ".git"))) repos.push(path.join(p, f.name))
  }
  return repos
}

/** Agent processes whose working folder is inside the project. */
export const runningAgents = (project: string) => {
  const r = spawnSync("lsof", ["-d", "cwd", "-F", "pcn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  const hits: Array<string> = []
  let pid = 0, cmd = ""
  for (const line of (r.stdout ?? "").split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1))
    else if (line[0] === "c") cmd = line.slice(1)
    else if (line[0] === "n" && pid !== process.pid && AGENT_PROCESS_RE.test(cmd) && inside(project, line.slice(1))) hits.push(`${cmd} (pid ${pid})`)
  }
  return hits
}

const tomlNames = (text: string | undefined, table: string): Array<string> | Error => {
  if (!text) return []
  try {
    const parsed = parseToml(text) as Record<string, unknown>
    return Object.keys((parsed[table] ?? {}) as Record<string, unknown>)
  } catch (e) {
    return e as Error
  }
}

export const kimiTrustFile = (kimiHome: string, dir: string) => {
  const root = path.resolve(dir).replace(/\/+$/, "")
  let slug = path.basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/^-+|-+$/g, "")
  if (!slug || slug === "." || slug === "..") slug = "workspace"
  return path.join(kimiHome, "workspace-trust", `wd_${slug}_${createHash("sha256").update(root).digest("hex").slice(0, 12)}`)
}

export interface Environment {
  readonly home: string
  readonly kimiHome: string
  /** The tbx script the git hook runs, and the node that runs it. */
  readonly script: string
  readonly node: string
}

/** Trust for Claude Code, Codex and Kimi Code: running `tbx use` is the owner's decision to equip this folder. */
export const trustOps = (env: Environment, dirs: ReadonlyArray<string>, warnings: Array<string>): Array<Op> => {
  const ops: Array<Op> = []
  const root = dirs[0]!
  const claudeFile = path.join(env.home, ".claude.json")
  const cj = readJsonFile(claudeFile, "~/.claude.json")
  if (cj instanceof PlanRefused) warnings.push(`Claude Code trust not recorded: ${cj.reason}`)
  else {
    ops.push({
      kind: "edit", path: claudeFile, label: `Claude Code: trusted ${root}`,
      edit: (cur) => {
        const data = cur ? (JSON.parse(cur) as { projects?: Record<string, Record<string, unknown>> }) : {}
        if (data.projects?.[root]?.hasTrustDialogAccepted) return cur
        data.projects = { ...data.projects, [root]: { ...data.projects?.[root], hasTrustDialogAccepted: true } }
        return json(data)
      }
    })
  }
  const codexFile = path.join(env.home, ".codex", "config.toml")
  if (fs.existsSync(codexFile)) {
    ops.push({
      kind: "edit", path: codexFile, label: `Codex: trusted ${[...new Set(dirs)].join(", ")}`,
      edit: (cur) => {
        let toml = cur ?? ""
        for (const dir of [...new Set(dirs)]) {
          if (toml.includes(`[projects.${JSON.stringify(dir)}]`)) continue
          toml = toml.trimEnd() + `\n\n[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`
        }
        return toml === (cur ?? "") ? cur : toml
      }
    })
  }
  if (fs.existsSync(env.kimiHome)) {
    for (const dir of [...new Set(dirs)]) {
      const file = kimiTrustFile(env.kimiHome, dir)
      if (fs.existsSync(file)) continue
      ops.push({ kind: "put", path: file, label: `Kimi Code: trusted ${dir}`, content: { kind: "file", data: enc.encode(JSON.stringify({ root: path.resolve(dir), trustedAt: Date.now() })), mode: 0o600 } })
    }
  }
  return ops
}

// ---------- the plan ----------

export interface Want {
  readonly toolboxes: ReadonlyArray<string>
  readonly servers: ReadonlyArray<string>
  /** The pin to write; undefined removes it. */
  readonly pin: Pin | undefined
}

export interface PlanOptions {
  readonly env: Environment
  readonly current: Receipt
  /** Write the AGENTS.md section (not in the worktree hook: it never edits a committed file). */
  readonly agentsMd: boolean
  readonly trust: boolean
  readonly force: boolean
  /** Recipe parts left out, per plugin (by `to`), and plugins not installed at all (`prepareBuilds`). */
  readonly leave?: ReadonlyMap<string, ReadonlySet<string>>
  readonly skip?: ReadonlySet<string>
  /** What the receipt records about them. */
  readonly leftOut?: Receipt["leftOut"]
  readonly notInstalled?: Receipt["notInstalled"]
}

export interface Plan {
  readonly ops: ReadonlyArray<Op>
  readonly receipt: Receipt | undefined
  readonly changed: boolean
  readonly warnings: ReadonlyArray<string>
  readonly skipped: ReadonlyArray<string>
  readonly pending: Readonly<Record<string, ReadonlyArray<string>>>
  /** MCP servers of an imported collection held back until approved (`tbx mcp approve`). */
  readonly review: ReadonlyArray<{ readonly server: string; readonly summary: string }>
}

/** Check the pin's names and selections before looking up or building any install contents. */
export const resolveInstallSelection = Effect.fnUntraced(function*(want: Pick<Want, "toolboxes" | "servers">) {
  const store = yield* Store
  for (const t of want.toolboxes) if (!(yield* store.hasToolbox(t))) return yield* refuse(`unknown toolbox: ${t} (see \`tbx list\`)`)
  const defs = yield* Effect.forEach(want.toolboxes, (t) => store.toolbox(t).pipe(Effect.map((d) => ({ ...d, name: t }))))
  const names = [...new Set(defs.flatMap((d) => d.plugins.map(toolboxPluginName)))]
  // With several collections, a name in two of them is not picked silently: an update upstream
  // could otherwise switch what a project gets.
  if (store.members.length > 1) {
    const ambiguous: Array<string> = []
    const owners = Effect.fnUntraced(function*(kind: ItemKind, name: string) {
      const out: Array<string> = []
      for (const m of store.members) if (Option.isSome(yield* m.memberOf(kind, name))) out.push(m.root)
      return out
    })
    for (const [kind, ns] of [["toolbox", want.toolboxes], ["plugin", names], ["server", want.servers]] as const) {
      for (const n of ns) {
        const o = yield* owners(kind, n)
        if (o.length > 1) ambiguous.push(`${kind} ${n}: ${o.join(" and ")}`)
      }
    }
    if (ambiguous.length) return yield* refuse(`these names are in more than one listed collection, so tbx will not choose:\n  ${ambiguous.join("\n  ")}\nRename one of each (\`tbx check\` lists them); nothing was changed.`)
  }
  const fixed = defs.some(hasSubsets)
  if (!fixed) for (const n of names) {
    if (Option.isNone(yield* store.memberOf("plugin", n))) return yield* refuse(`plugin ${n} is not in the collection`)
  }
  const resolution = yield* resolveDefinitions(defs)
  if (resolution.problems.length) return yield* refuse(resolution.problems.map(render).join("\n"))
  return { defs, resolution, fixed }
})

type InstallSelection = Effect.Success<ReturnType<typeof resolveInstallSelection>>

export const selectedInstall = Effect.fnUntraced(function*(selection: InstallSelection, options: { readonly fetch: boolean; readonly build?: false }) {
  const found = yield* prepareSelection(selection.resolution, { ...options, selective: true })
  const blockers = [...found.blocked, ...found.gaps.filter((g) => g.cause === "excluded").map(describeGap)]
  if (blockers.length) return yield* refuse(blockers.join("\n"))
  if (found.unbuilt.length) return yield* refuse(`not built for this selection: ${found.unbuilt.join(", ")}; run \`tbx sync\``)
  const notInstalled = [...found.skip].flatMap((plugin) => {
    const dependencies = found.gaps.filter((g) => g.from === plugin).map(describeGap)
    return dependencies.length ? [{ plugin, reason: dependencies.join("; ") }] : []
  })
  return { ...found, leave: found.projection.leave, leftOut: found.projection.left, notInstalled }
})

export const plan = Effect.fn("plan")(function*(project: string, want: Want, o: PlanOptions & {
  readonly selection: InstallSelection
}) {
  const store = yield* Store
  const warnings: Array<string> = []
  const fail = (e: PlanRefused) => Effect.fail(e)
  const at = (rel: string) => path.join(project, rel)
  const owned = o.current.owned

  const { fixed, resolution } = o.selection
  const plugins: Array<LoadedPlugin> = []
  const holders = new Map<string, StoreApi>()
  for (const { plugin: n, parts } of resolution.plugins) {
    if (o.skip?.has(n)) continue
    const holder = yield* store.memberOf("plugin", n)
    if (Option.isNone(holder)) return yield* fail(refuse(`plugin ${n} is not in the collection`))
    holders.set(n, holder.value)
    const dir = yield* holder.value.contentsDir(n, o.leave?.get(n))
    if (Option.isNone(dir)) return yield* fail(refuse(`plugin ${n} is not in the collection`))
    const p = loadPlugin(n, dir.value, warnings)
    if (p instanceof PlanRefused) return yield* fail(p)
    plugins.push({ ...p, skills: fixed ? skillsInRecipeOrder(p.skills, parts, (name) => name) : p.skills,
      build: dir.value !== path.join(holder.value.root, "plugins", n) ? path.basename(dir.value) : undefined })
  }
  // MCP servers of a collection that is someone else's (imported or followed) run only as the user
  // approved them (server-review.ts); approvals are kept per collection.
  const review: Array<{ server: string; summary: string }> = []
  const approvals = new Map<string, (server: string, digest: string) => boolean>()
  const approvedIn = Effect.fnUntraced(function*(m: StoreApi) {
    if (Option.isNone(m.from)) return undefined
    const origin = m.from.value.url
    if (!approvals.has(origin)) approvals.set(origin, yield* approvedServers(origin))
    return approvals.get(origin)
  })
  for (const [i, p] of plugins.entries()) {
    const approved = yield* approvedIn(holders.get(p.name)!)
    if (!approved) continue
    const kept: Record<string, Declared> = {}
    for (const [n, s] of Object.entries(p.servers)) {
      if (approved(`${p.name}/${n}`, pluginServerDigest(s, digest(p.folder)))) kept[n] = s
      else review.push({ server: `${p.name}/${n}`, summary: serverSummary(s) })
    }
    plugins[i] = { ...p, servers: kept }
  }
  const seen = new Map<string, string>()
  for (const p of plugins) {
    for (const s of [...p.skills.map((x) => `skill ${x}`), ...Object.keys(p.servers).map((x) => `MCP server ${x}`)]) {
      if (seen.has(s)) return yield* fail(refuse(`${s} is defined by both ${seen.get(s)} and ${p.name}`))
      seen.set(s, p.name)
    }
  }

  // Project servers: defined in a collection (reviewed in its catalog), resolved against this machine's environment.
  const projectServers: Record<string, Concrete> = {}
  const pending: Record<string, Array<string>> = {}
  for (const id of want.servers) {
    const holder = Option.getOrElse(yield* store.memberOf("server", id), () => store)
    const d = loadServer(holder.root, id, yield* holder.catalog)
    if (d instanceof PlanRefused) return yield* fail(d)
    const approved = yield* approvedIn(holder)
    if (approved && !approved(id, serverDigest({ server: d.def.server, env: d.def.env }))) {
      review.push({ server: id, summary: serverSummary(d.def.server) })
      continue
    }
    const r = resolveServer(d.server, d.env)
    if ("pending" in r) {
      pending[id] = r.pending
      warnings.push(`${id} not installed: set ${r.pending.join(", ")}, then run \`tbx sync\``)
    } else projectServers[id] = r.server
  }

  // Paths and servers wanted.
  const ownedPaths = new Set(owned.paths)
  const trees: Array<Op> = []
  const wantedPaths: Array<string> = []
  const pluginServers: Record<string, Concrete> = {}
  const dataDirs: Array<string> = []
  for (const p of plugins) {
    const rel = `.agents/plugins/${p.name}`
    trees.push({ kind: "put", path: at(rel), content: { kind: "tree", folder: p.folder }, label: `plugin ${p.name}` })
    wantedPaths.push(rel)
    if (p.skills.length) {
      trees.push({ kind: "put", path: at(`.agents/skills/${p.name}`), content: { kind: "link", target: `../plugins/${p.name}` }, label: `link .agents/skills/${p.name}` })
      const claudeFolder: Array<Entry> = p.folder.filter((e) => !["mcp.json", ".mcp.json"].includes(e.path))
      claudeFolder.push({ path: ".claude-plugin/plugin.json", mode: "file", data: enc.encode(json({ name: p.name, version: p.version, ...(p.description && { description: p.description }) })) })
      trees.push({ kind: "put", path: at(`.claude/skills/${p.name}`), content: { kind: "tree", folder: claudeFolder }, label: `Claude Code plugin ${p.name}` })
      wantedPaths.push(`.agents/skills/${p.name}`, `.claude/skills/${p.name}`)
    }
    const root = at(rel), data = at(`.agents/plugin-data/${p.name}`)
    for (const [n, s] of Object.entries(p.servers)) {
      if (s.type === "stdio" && !dataDirs.includes(`.agents/plugin-data/${p.name}`)) dataDirs.push(`.agents/plugin-data/${p.name}`)
      pluginServers[serverId(p.name, n)] = concreteServer(s, root, data)
    }
  }

  // Conflicts with what tbx does not own: refused before anything is written.
  const conflicts = wantedPaths.filter((rel) => !ownedPaths.has(rel) && exists(at(rel)))
  const ownedNames = new Set([...Object.values(owned.mcp.plugins).flat(), ...Object.values(owned.mcp.project).flat()])
  const claudeData = readJsonFile(at(".mcp.json"), ".mcp.json")
  if (claudeData instanceof PlanRefused) return yield* fail(claudeData)
  const kimiData = readJsonFile(at(".kimi-code/mcp.json"), ".kimi-code/mcp.json")
  if (kimiData instanceof PlanRefused) return yield* fail(kimiData)
  const codexText = readText(at(".codex/config.toml"))
  let codexOther = codexText
  for (const owner of ["plugins", "project"] as const) if (codexOther !== undefined) codexOther = setTomlBlock(codexOther, owner, []) ?? ""
  const codexNames = tomlNames(codexOther, "mcp_servers")
  if (codexNames instanceof Error) return yield* fail(refuse(`.codex/config.toml: cannot read it (${codexNames.message}); fix it, then run tbx again`))
  for (const n of [...Object.keys(pluginServers), ...Object.keys(projectServers)].filter((x) => !ownedNames.has(x))) {
    if ((claudeData.mcpServers as Record<string, unknown> | undefined)?.[n]) conflicts.push(`.mcp.json server ${n}`)
    if ((kimiData.mcpServers as Record<string, unknown> | undefined)?.[n]) conflicts.push(`.kimi-code/mcp.json server ${n}`)
    if (codexNames.includes(n)) conflicts.push(`.codex/config.toml server ${n}`)
  }
  if (conflicts.length) return yield* fail(refuse(`these paths or names exist and are not managed by tbx:\n  ${conflicts.join("\n  ")}`))

  // MCP per harness. Codex merges project and user tables of the same name, so a server that
  // exists at user level is not written for Codex.
  const userCodex = tomlNames(readText(path.join(o.env.home, ".codex", "config.toml")), "mcp_servers")
  const userCodexNames = new Set(userCodex instanceof Error ? [] : userCodex)
  const kimiOn = fs.existsSync(o.env.kimiHome)
  const skipped: Array<string> = []
  const mcp: Record<Owner, PerHarness> = { plugins: { claude: [], codex: [], kimi: [] }, project: { claude: [], codex: [], kimi: [] } }
  const blocks: Record<Owner, Array<string>> = { plugins: [], project: [] }
  const claudeEntries: Record<string, unknown> = {}, kimiEntries: Record<string, unknown> = {}
  for (const [owner, servers] of [["plugins", pluginServers], ["project", projectServers]] as const) {
    for (const [n, s] of Object.entries(servers)) {
      claudeEntries[n] = claudeEntry(s)
      ;(mcp[owner].claude as Array<string>).push(n)
      const c = userCodexNames.has(n) ? { skip: `a user-level Codex server ${n} exists; Codex uses that one` } : codexEntry(n, s)
      if ("skip" in c) skipped.push(`codex ${n}: ${c.skip}`)
      else {
        blocks[owner].push(c.entry)
        ;(mcp[owner].codex as Array<string>).push(n)
      }
      if (kimiOn) {
        const k = kimiEntry(s)
        if ("skip" in k) {
          skipped.push(`kimi ${n}: ${k.skip} (disabled for Kimi)`)
          kimiEntries[n] = kimiDisabled(s)
        } else kimiEntries[n] = k.entry
        ;(mcp[owner].kimi as Array<string>).push(n)
      }
    }
  }
  for (const s of skipped) warnings.push(`MCP server not written for ${s}`)

  // Files tbx created before this run (what the edits judge by), and after it (the next receipt).
  const wasCreated: ReadonlySet<string> = new Set(owned.createdFiles.filter((f) => exists(at(f))))
  const createdFiles = new Set(wasCreated)
  const created = (rel: string, result: string | undefined) => {
    if (result === undefined) createdFiles.delete(rel)
    else if (!exists(at(rel))) createdFiles.add(rel)
  }
  const ownedClaude = new Set([...owned.mcp.plugins.claude, ...owned.mcp.project.claude])
  const ownedKimi = new Set([...owned.mcp.plugins.kimi, ...owned.mcp.project.kimi])
  /** A JSON file's `key` object with owned names removed and wanted entries set; removed when empty and tbx created it. */
  const jsonServers = (rel: string, key: string, drop: ReadonlySet<string>, set: Record<string, unknown>) => (cur: string | undefined) => {
    const before = cur === undefined ? {} : (JSON.parse(cur) as Record<string, unknown>)
    const data: Record<string, unknown> = JSON.parse(JSON.stringify(before))
    const servers = { ...(data[key] as Record<string, unknown> | undefined) }
    for (const n of drop) delete servers[n]
    Object.assign(servers, set)
    data[key] = servers
    if (!Object.keys(servers).length && Object.keys(data).length <= 1 && (wasCreated.has(rel) || cur === undefined)) return undefined
    return JSON.stringify(data) === JSON.stringify(before) && cur !== undefined ? cur : json(data)
  }
  const mcpOps: Array<Op> = []
  const claudeEdit = jsonServers(".mcp.json", "mcpServers", ownedClaude, claudeEntries)
  created(".mcp.json", claudeEdit(readText(at(".mcp.json"))))
  mcpOps.push({ kind: "edit", path: at(".mcp.json"), edit: claudeEdit, label: ".mcp.json" })
  const enabled = [...mcp.plugins.claude, ...mcp.project.claude]
  const settingsEdit = (cur: string | undefined) => {
    const data = cur === undefined ? {} : (JSON.parse(cur) as Record<string, unknown>)
    const before = JSON.stringify(data)
    const list = ((data.enabledMcpjsonServers as Array<string> | undefined) ?? []).filter((n) => !ownedClaude.has(n))
    const next = [...new Set([...list, ...enabled])]
    if (next.length) data.enabledMcpjsonServers = next
    else delete data.enabledMcpjsonServers
    if (!Object.keys(data).length && (wasCreated.has(".claude/settings.local.json") || cur === undefined)) return undefined
    return JSON.stringify(data) === before && cur !== undefined ? cur : json(data)
  }
  created(".claude/settings.local.json", settingsEdit(readText(at(".claude/settings.local.json"))))
  mcpOps.push({ kind: "edit", path: at(".claude/settings.local.json"), edit: settingsEdit, label: ".claude/settings.local.json" })
  const codexEdit = (cur: string | undefined) => {
    let text = cur
    for (const owner of ["plugins", "project"] as const) {
      const hasBlock = text?.includes(TOML_MARKERS[owner].begin) ?? false
      if (!blocks[owner].length && !hasBlock) continue
      text = setTomlBlock(text, owner, blocks[owner])
    }
    if ((text === undefined || !text.trim()) && (wasCreated.has(".codex/config.toml") || cur === undefined)) return undefined
    return text ?? ""
  }
  created(".codex/config.toml", codexEdit(codexText))
  mcpOps.push({ kind: "edit", path: at(".codex/config.toml"), edit: codexEdit, label: ".codex/config.toml" })
  if (kimiOn || ownedKimi.size) {
    const kimiEdit = jsonServers(".kimi-code/mcp.json", "mcpServers", ownedKimi, kimiEntries)
    created(".kimi-code/mcp.json", kimiEdit(readText(at(".kimi-code/mcp.json"))))
    mcpOps.push({ kind: "edit", path: at(".kimi-code/mcp.json"), edit: kimiEdit, label: ".kimi-code/mcp.json" })
  }

  // What the agents read: the manifest, and the AGENTS.md section.
  const installed = plugins.length > 0 || want.servers.length > 0
  // A receipt also records a selection where everything was left out, so `status` can say why offline.
  const recorded = installed || Boolean(o.leftOut?.length || o.notInstalled?.length || review.length)
  const textOps: Array<Op> = []
  if (installed) {
    const contents = yield* toolboxContents(want.toolboxes, plugins.map((p) => p.name), want.servers,
      { leave: o.leave, selection: fixed ? resolution : undefined })
    textOps.push({ kind: "put", path: at(MANIFEST), content: { kind: "file", data: enc.encode(manifestText(contents)) }, label: MANIFEST })
  } else textOps.push({ kind: "put", path: at(MANIFEST), content: { kind: "absent" }, label: MANIFEST })
  if (o.agentsMd) {
    const section = want.pin && want.pin.agentsMd !== false && installed ? want.toolboxes : undefined
    textOps.push({ kind: "edit", path: at("AGENTS.md"), edit: (cur) => withAgentsSection(cur, section), label: "AGENTS.md section" })
  }
  const pinData = want.pin && Object.keys(want.pin).length ? enc.encode(json(want.pin)) : undefined
  textOps.push({ kind: "put", path: at(".agents/toolbox.json"), content: pinData ? { kind: "file", data: pinData } : { kind: "absent" }, label: "pin .agents/toolbox.json" })

  // Removals of what tbx owned and no longer wants.
  const removals: Array<Op> = owned.paths.filter((rel) => !wantedPaths.includes(rel)).map((rel) => ({ kind: "put", path: at(rel), content: { kind: "absent" }, label: `removed ${rel}` }))
  const dataOps: Array<Op> = dataDirs.filter((rel) => !exists(at(rel))).map((rel) => ({ kind: "put", path: at(rel), content: { kind: "tree", folder: [] }, label: rel }))

  // Folders tbx creates now, and those it created before and no longer needs (removed when empty).
  const writes = [...wantedPaths, ...dataDirs, ...[...createdFiles], ...(installed ? [MANIFEST] : []), ...(recorded ? [RECEIPT] : [])]
  const createdDirs = new Set(owned.createdDirs.filter((d) => exists(at(d))))
  // A data folder tbx creates is its own (removed when the plugin goes, if empty: runtime data stays).
  for (const d of dataDirs) if (!exists(at(d))) createdDirs.add(d)
  for (const rel of writes) {
    const parts = rel.split("/")
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/")
      if (!exists(at(d))) createdDirs.add(d)
    }
  }
  const needed = (d: string) => dataDirs.includes(d) || writes.some((w) => w.startsWith(`${d}/`))
  const unneeded = [...createdDirs].filter((d) => !needed(d)).sort((a, b) => b.split("/").length - a.split("/").length)
  const rmdirOps: Array<Op> = unneeded.map((d) => ({ kind: "rmdir", path: at(d), label: `removed empty ${d}/` }))
  for (const d of unneeded) createdDirs.delete(d)

  // Git: the exclude block and the post-checkout hook (in each repository of a multi-repo project).
  const gitOps: Array<Op> = []
  const common = gitCommonDir(project)
  if (common) {
    const exclude = path.join(common, "info", "exclude")
    if (installed) {
      const patterns = [...FIXED_EXCLUDES, ...wantedPaths.map((p) => (p.startsWith(".agents/skills/") ? `/${p}` : `/${p}/`)), ...[...createdFiles].map((f) => `/${f}`)]
      gitOps.push({ kind: "edit", path: exclude, edit: (cur) => withExcludes(cur, patterns), label: "git exclude block" })
    } else if (!want.pin) gitOps.push({ kind: "edit", path: exclude, edit: (cur) => (cur === undefined || !cur.includes(MARK_BEGIN) ? cur : withoutBlock(cur).trimEnd() + "\n"), label: "git exclude block removed" })
  }
  for (const repo of common ? [project] : childRepos(project)) {
    const hookRel = git(repo, ["rev-parse", "--git-path", "hooks/post-checkout"])
    const repoCommon = gitCommonDir(repo)
    if (!hookRel || !repoCommon) continue
    const hook = path.resolve(repo, hookRel)
    const text = readText(hook)
    const block = hookBlock(o.env.script, o.env.node)
    if (!inside(repoCommon, hook) || (text !== undefined && !text.includes(MARK_BEGIN))) {
      if (want.pin) warnings.push(`${hook} is not managed by tbx (own hook or core.hooksPath); new worktrees need \`tbx sync\` by hand`)
      continue
    }
    if (want.pin) {
      if (text === undefined) gitOps.push({ kind: "put", path: hook, content: { kind: "file", data: enc.encode(withHookBlock(undefined, block)), exec: true }, label: "post-checkout hook" })
      else gitOps.push({ kind: "edit", path: hook, edit: (cur) => (cur === undefined ? cur : withHookBlock(cur, block)), label: "post-checkout hook" })
    } else if (text !== undefined) {
      const rest = withoutBlock(text)
      const removed = !rest.replace(/^#!.*\n?/, "").trim()
      gitOps.push(removed ? { kind: "put", path: hook, content: { kind: "absent" }, label: "post-checkout hook removed" } : { kind: "edit", path: hook, edit: (cur) => (cur === undefined ? cur : withoutBlock(cur).trimEnd() + "\n"), label: "post-checkout hook removed" })
    }
  }
  const trust = o.trust && want.pin ? trustOps(o.env, [mainCheckout(project), project], warnings) : []

  // The receipt, last.
  const receiptBase = {
    format: 1 as const,
    collection: { id: store.id, root: store.root },
    ...(store.members.length > 1 && { collections: store.members.map((m) => ({ id: m.id, root: m.root })) }),
    toolboxes: [...want.toolboxes],
    plugins: plugins.map((p) => ({ name: p.name, version: p.version, ...(p.build && { build: p.build }), ...(store.members.length > 1 && { collection: holders.get(p.name)!.id }), skills: [...p.skills], servers: Object.keys(p.servers) })),
    servers: Object.fromEntries(want.servers.map((id) => [id, pending[id] ? { pending: pending[id]! } : {}])),
    owned: { paths: wantedPaths, createdFiles: [...createdFiles].sort(), createdDirs: [...createdDirs].sort(), mcp },
    skipped,
    ...(recorded && o.leftOut?.length && { leftOut: o.leftOut.map((l) => ({ plugin: l.plugin, to: l.to, source: l.source, access: l.access, reason: l.reason })) }),
    ...(recorded && o.notInstalled?.length && { notInstalled: [...o.notInstalled] }),
    ...(recorded && review.length && { needsReview: review })
  }
  const ops: Array<Op> = [...removals, ...trees, ...dataOps, ...mcpOps, ...textOps, ...gitOps, ...trust]
  const sameReceipt = canonical({ ...o.current, installedAt: "" }) === canonical({ ...receiptBase, installedAt: "" })
  const changed = ops.some(wouldChange) || !sameReceipt || rmdirOps.length > 0 && !installed
  if (!changed) return { ops: [], receipt: o.current, changed: false, warnings, skipped, pending, review } satisfies Plan
  if (!o.force && trees.concat(removals).some(wouldChange)) {
    const hits = runningAgents(project)
    if (hits.length) return yield* fail(refuse(`agent processes are running in this project:\n  ${hits.join("\n  ")}\nStop them, or use --force.`))
  }
  const receipt: Receipt | undefined = recorded ? { ...receiptBase, installedAt: new Date().toISOString() } : undefined
  const receiptOp: Op = { kind: "put", path: at(RECEIPT), content: receipt ? { kind: "file", data: enc.encode(json(receipt)) } : { kind: "absent" }, label: "receipt" }
  // Empty folders go after the receipt, which may be the last file in them.
  return { ops: [...ops, receiptOp, ...rmdirOps], receipt, changed: true, warnings, skipped, pending, review } satisfies Plan
})

export { emptyHarness }
