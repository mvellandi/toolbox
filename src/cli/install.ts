// Commands that change a project: use, sync, clear, mcp, trust, recover, and the git hook's
// worktree-created. Each one recovers an interrupted run first, builds what the cache lacks,
// plans against the project as it is, and applies the plan through the journaled writer.
import fs from "node:fs"
import path from "node:path"
import { Config, Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { buildPlugins, cacheBuilds } from "../curation/build.ts"
import { errors, render } from "../packages/problem.ts"
import { ProjectMissing } from "../installation/errors.ts"
import { applyOps, inspectJournal, recover, RecoveryNeeded } from "../installation/journal.ts"
import type { Op } from "../installation/journal.ts"
import type { LegacyPin } from "../installation/legacy.ts"
import { toolboxList } from "../installation/legacy.ts"
import { mainCheckout, plan, PlanRefused, trustOps } from "../installation/plan.ts"
import type { Environment, Want } from "../installation/plan.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import type { Receipt } from "../installation/receipt.ts"
import { emptyHarness, fromLegacy } from "../installation/receipt.ts"
import { statusLines } from "../installation/status.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { project, store } from "./shared.ts"

const force = Flag.Boolean("force").pipe(Flag.withDescription("Go on although agent processes run in the project"), Flag.withDefault(false))
const noTrust = Flag.Boolean("no-trust").pipe(Flag.withDescription("Do not record workspace trust for the harnesses"), Flag.withDefault(false))
const offline = Flag.Boolean("offline").pipe(Flag.withDescription("Build missing plugins from the source cache only"), Flag.withDefault(false))
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, s: Option.Option<string>) =>
  effect.pipe(Effect.provide(Store.layer(s)), Effect.provide(Git.layer), Effect.provide(Secrets.layer))

const emptyReceipt: Receipt = {
  format: 1, installedAt: "", toolboxes: [], plugins: [], servers: {},
  owned: { paths: [], createdFiles: [], createdDirs: [], mcp: { plugins: emptyHarness, project: emptyHarness } }, skipped: []
}

const environment = Effect.gen(function*() {
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  const kimi = yield* Config.option(Config.String("KIMI_CODE_HOME"))
  return {
    home,
    kimiHome: Option.getOrElse(kimi, () => path.join(home, ".kimi-code")),
    script: fs.realpathSync(process.argv[1] ?? "tbx"),
    node: process.execPath
  } satisfies Environment
})

/** The project folder (real path), after finishing or undoing an interrupted run. */
const prepare = Effect.fnUntraced(function*(projectArg: string) {
  const dir = path.resolve(projectArg)
  if (!fs.existsSync(dir)) return yield* new ProjectMissing({ project: dir })
  const project = fs.realpathSync(dir)
  const state = yield* stateDir
  const r = recover(state, project, "auto")
  if (r.state === "ambiguous") return yield* new RecoveryNeeded({ project, files: r.files })
  if (r.state === "finished") yield* Console.log("An interrupted tbx run had finished its changes; its journal is closed.")
  if (r.state === "undone") yield* Console.log(`An interrupted tbx run was undone.${r.kept.length ? ` Kept, because they changed since: ${r.kept.join(", ")}` : ""}`)
  const files = yield* readProjectFiles(project)
  const current = Option.isSome(files.receipt)
    ? files.receipt.value
    : Option.isSome(files.lock) || Option.isSome(files.mcpLock)
    ? fromLegacy(Option.getOrUndefined(files.lock), Option.getOrUndefined(files.mcpLock))
    : emptyReceipt
  const legacyLocks = Option.isSome(files.lock) || Option.isSome(files.mcpLock)
  return { project, state, files, current, legacyLocks }
})

/** Builds the plugins of these toolboxes that the cache lacks (a collection only). */
const buildMissing = Effect.fnUntraced(function*(toolboxes: ReadonlyArray<string>, fetch: boolean) {
  const s = yield* Store
  if (s.layout !== "collection") return
  const names = new Set<string>()
  for (const t of toolboxes) if (yield* s.hasToolbox(t)) for (const p of (yield* s.toolbox(t)).plugins) names.add(p)
  const missing: Array<string> = []
  for (const n of names) {
    const dir = yield* s.contentsDir(n).pipe(Effect.as(true), Effect.catchTag("PluginNotBuilt", () => Effect.succeed(false)))
    if (!dir) missing.push(n)
  }
  if (!missing.length) return
  const all = yield* s.recipes
  const builds = yield* buildPlugins(all.filter((r) => missing.includes(r.plugin)), { sources: yield* s.sources, all, fetch, collectionRoot: collectionRoot(s) })
  yield* cacheBuilds(builds)
  const blocked = builds.filter((b) => !b.folder)
  if (blocked.length) {
    const why = blocked.flatMap((b) => [
      ...b.parts.filter((p) => p.state !== "exact" && p.state !== "adjusted").map((p) => `${b.plugin}/${p.to}: ${p.state}${p.reason ? ` (${p.reason})` : ""}`),
      ...errors(b.problems ?? []).map((x) => `${b.plugin}: ${render(x)}`)
    ])
    return yield* new PlanRefused({ reason: `cannot build: ${why.join("; ")}` })
  }
  yield* Console.log(`Built ${builds.map((b) => b.plugin).join(", ")}.`)
})

const pinFor = (toolboxes: ReadonlyArray<string>, mcp: ReadonlyArray<string>, old: Option.Option<LegacyPin>): LegacyPin | undefined => {
  const agentsMd = Option.getOrUndefined(old)?.agentsMd
  const tb = toolboxes.length === 1 ? { toolbox: toolboxes[0]! } : toolboxes.length ? { toolboxes: [...toolboxes] } : {}
  const pin = { ...tb, ...(mcp.length && { mcp: [...mcp] }), ...(agentsMd === false && { agentsMd }) }
  return Object.keys(pin).length ? pin : undefined
}

/** Plans and applies one change to a project; prints what happened. */
const install = Effect.fnUntraced(function*(projectArg: string, wantOf: (pin: Option.Option<LegacyPin>, current: Receipt) => Want, o: {
  readonly force: boolean
  readonly trust: boolean
  readonly fetch: boolean
  readonly agentsMd: boolean
  readonly upToDate: (want: Want) => string
  readonly done: (want: Want) => string
}) {
  const { project, state, files, current, legacyLocks } = yield* prepare(projectArg)
  const want = wantOf(files.pin, current)
  yield* buildMissing(want.toolboxes, o.fetch)
  const env = yield* environment
  const p = yield* plan(project, want, { env, current, legacyLocks, agentsMd: o.agentsMd, trust: o.trust, force: o.force })
  for (const w of p.warnings) yield* Console.error(`warning: ${w}`)
  if (!p.changed) {
    yield* Console.log(o.upToDate(want))
    return
  }
  const applied = yield* applyOps(state, project, p.ops)
  yield* Console.log(o.done(want))
  for (const label of applied.changed) {
    if (/^(Claude Code|Codex|Kimi Code): trusted /.test(label)) yield* Console.log(label)
    if (label === "AGENTS.md section") yield* Console.log(want.pin ? "AGENTS.md: updated the toolbox section; commit it with the pin." : "AGENTS.md: removed the toolbox section.")
    if (label.startsWith("post-checkout hook")) yield* Console.log(`Git: ${label}.`)
    if (label.startsWith("legacy lock")) yield* Console.log(label.replace("legacy lock", "Moved to the receipt:"))
  }
  const after = yield* readProjectFiles(project)
  for (const line of statusLines(after)) yield* Console.log(line)
})

const label = (names: ReadonlyArray<string>) => names.join(" + ")

export const use = Command.make(
  "use",
  { toolboxes: Argument.String("toolbox").pipe(Argument.variadic({ min: 1 })), project, force, noTrust, offline, store },
  Effect.fn("use")(function*({ toolboxes, project, force, noTrust, offline }) {
    if (new Set(toolboxes).size !== toolboxes.length) return yield* new PlanRefused({ reason: "a toolbox is named twice" })
    yield* install(project, (pin) => ({ toolboxes, servers: Option.getOrUndefined(pin)?.mcp ?? [], pin: pinFor(toolboxes, Option.getOrUndefined(pin)?.mcp ?? [], pin) }), {
      force, trust: !noTrust, fetch: !offline, agentsMd: true,
      upToDate: () => `Toolbox${toolboxes.length > 1 ? "es" : ""} "${label(toolboxes)}" already installed and up to date.`,
      done: () => `Installed toolbox${toolboxes.length > 1 ? "es" : ""} "${label(toolboxes)}" in ${fs.realpathSync(project)}\nStart a new agent session to load the toolbox. Do not resume older sessions.\n`
    })
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Install toolboxes into a project and pin them (.agents/toolbox.json)"))

const syncWith = (projectArg: string, o: { force: boolean; trust: boolean; fetch: boolean; agentsMd: boolean }) =>
  Effect.gen(function*() {
    // An interrupted run is finished or undone first, even when it never got to write the pin.
    yield* prepare(projectArg)
    const dir = path.resolve(projectArg)
    const pinFile = path.join(dir, ".agents/toolbox.json")
    if (!fs.existsSync(pinFile) && !fs.existsSync(path.join(dir, ".agents/toolbox.receipt.json")) && !fs.existsSync(path.join(dir, ".agents/toolbox.lock.json"))) {
      yield* Console.log(`No .agents/toolbox.json in ${dir}; nothing to sync.`)
      return
    }
    yield* install(projectArg, (pin) => {
      const p = Option.getOrUndefined(pin)
      return { toolboxes: toolboxList(p ?? null), servers: p?.mcp ?? [], pin: p }
    }, {
      ...o,
      upToDate: (w) => (w.toolboxes.length ? `Toolbox${w.toolboxes.length > 1 ? "es" : ""} "${label(w.toolboxes)}" up to date.` : "Up to date."),
      done: (w) => (w.toolboxes.length ? `Synced toolbox${w.toolboxes.length > 1 ? "es" : ""} "${label(w.toolboxes)}".\nStart a new agent session to load the changes. Do not resume older sessions.\n` : "Synced.")
    })
  })

export const sync = Command.make(
  "sync",
  { project, force, noTrust, offline, store },
  Effect.fn("sync")(function*({ project, force, noTrust, offline }) {
    yield* syncWith(project, { force, trust: !noTrust, fetch: !offline, agentsMd: true })
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Make the project match its pin: install, update or remove what changed (builds what is missing)"))

export const clear = Command.make(
  "clear",
  { project, force, store },
  Effect.fn("clear")(function*({ project, force }) {
    yield* install(project, (pin) => {
      const mcp = Option.getOrUndefined(pin)?.mcp ?? []
      return { toolboxes: [], servers: mcp, pin: pinFor([], mcp, pin) }
    }, {
      force, trust: false, fetch: false, agentsMd: true,
      upToDate: () => "No toolbox is active.",
      done: () => `Removed the toolboxes from ${fs.realpathSync(project)}.`
    })
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Remove the installed toolboxes (project MCP servers stay)"))

const mcpEdit = (add: boolean) =>
  Command.make(
    add ? "add" : "remove",
    { ids: Argument.String("server").pipe(Argument.variadic({ min: 1 })), project, force, noTrust, store },
    Effect.fn(add ? "mcp add" : "mcp remove")(function*({ ids, project, force, noTrust }) {
      if (!add) {
        const pinned = yield* readProjectFiles(path.resolve(project)).pipe(Effect.map((f) => Option.getOrUndefined(f.pin)?.mcp ?? []))
        const unknown = ids.filter((id) => !pinned.includes(id))
        if (unknown.length) return yield* new PlanRefused({ reason: `not pinned in this project: ${unknown.join(", ")}` })
      }
      yield* install(project, (pin) => {
        const p = Option.getOrUndefined(pin)
        const old = p?.mcp ?? []
        const mcp = add ? [...new Set([...old, ...ids])] : old.filter((x) => !ids.includes(x))
        return { toolboxes: toolboxList(p ?? null), servers: mcp, pin: pinFor(toolboxList(p ?? null), mcp, pin) }
      }, {
        force, trust: !noTrust, fetch: false, agentsMd: true,
        upToDate: () => `Project MCP servers unchanged.`,
        done: (w) => `Project MCP servers: ${w.servers.length ? w.servers.join(", ") : "none"}`
      })
    }, (effect, { store }) => provide(effect, store))
  ).pipe(Command.withDescription(add ? "Add project MCP servers from the collection's servers/ to the pin" : "Remove project MCP servers from the pin"))

const mcpList = Command.make(
  "list",
  { project, store },
  Effect.fn("mcp list")(function*({ project }) {
    const s = yield* Store
    const pin = yield* readProjectFiles(path.resolve(project)).pipe(Effect.map((f) => Option.getOrUndefined(f.pin)?.mcp ?? []), Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
    const servers = yield* s.servers
    if (!servers.length) {
      yield* Console.log("No servers in the collection's servers/.")
      return
    }
    for (const d of servers) {
      const env = Object.entries(d.env ?? {}).map(([n, k]) => `${n} (${k})`).join(", ")
      yield* Console.log(`${pin.includes(d.name) ? "*" : " "} ${d.name}\t${d.server.type}\t${d.description ?? ""}${env ? `\tenv: ${env}` : ""}`)
    }
    yield* Console.log("\n* = pinned in this project")
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("The collection's project MCP servers; * marks those this project pins"))

export const mcp = Command.make("mcp").pipe(
  Command.withDescription("Project MCP servers: add, remove, list"),
  Command.withSubcommands([mcpEdit(true), mcpEdit(false), mcpList])
)

export const recoverCommand = Command.make(
  "recover",
  {
    project,
    undo: Flag.Boolean("undo").pipe(Flag.withDescription("Restore what the interrupted run changed; keep files changed since"), Flag.withDefault(false)),
    keep: Flag.Boolean("keep").pipe(Flag.withDescription("Leave everything as it is and close the journal"), Flag.withDefault(false))
  },
  Effect.fn("recover")(function*({ project, undo, keep }) {
    const dir = fs.realpathSync(path.resolve(project))
    const state = yield* stateDir
    const found = inspectJournal(state, dir)
    if (!found) {
      yield* Console.log("Nothing to recover.")
      return
    }
    if (found.running) {
      yield* Console.log(`A tbx run (process ${found.j.pid}) is still changing this project.`)
      return
    }
    if (!undo && !keep) {
      yield* Console.log(`An interrupted tbx run (started ${found.j.startedAt}) changed ${found.j.entries.length} paths.`)
      for (const f of found.ambiguous) yield* Console.log(`  changed since: ${f}`)
      yield* Console.log("Run `tbx recover --undo` to restore the rest, or `tbx recover --keep` to leave everything as it is.")
      return
    }
    const r = recover(state, dir, keep ? "keep" : "undo")
    if (r.state === "undone") yield* Console.log(`Undone.${r.kept.length ? ` Kept: ${r.kept.join(", ")}` : ""}`)
    else yield* Console.log("Kept as it is; the journal is closed.")
  })
).pipe(Command.withDescription("Finish an interrupted run: undo its changes, or keep them"))

/** Trust entries for folders that no longer exist (on a mounted volume they may only be unmounted). */
const staleTrust = (env: Environment) => {
  const gone = (dir: string) => !dir.startsWith("/Volumes/") && path.isAbsolute(dir) && !fs.existsSync(dir)
  const out = { claude: [] as Array<string>, codex: [] as Array<string>, kimi: [] as Array<string>, kimiFiles: [] as Array<string> }
  try {
    out.claude = Object.keys((JSON.parse(fs.readFileSync(path.join(env.home, ".claude.json"), "utf8")) as { projects?: object }).projects ?? {}).filter(gone)
  } catch { /* none */ }
  try {
    const t = fs.readFileSync(path.join(env.home, ".codex", "config.toml"), "utf8")
    out.codex = [...t.matchAll(/^\[projects\."([^"]+)"\]/gm)].map((m) => m[1]!).filter(gone)
  } catch { /* none */ }
  try {
    const dir = path.join(env.kimiHome, "workspace-trust")
    for (const f of fs.readdirSync(dir)) {
      try {
        const root = (JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { root?: string }).root
        if (root && gone(root)) {
          out.kimi.push(root)
          out.kimiFiles.push(path.join(dir, f))
        }
      } catch { /* not a trust record */ }
    }
  } catch { /* none */ }
  return out
}

export const trust = Command.make(
  "trust",
  {
    project,
    force: Flag.Boolean("force").pipe(Flag.withDescription("Trust a folder without a pin too"), Flag.withDefault(false)),
    stale: Flag.Boolean("stale").pipe(Flag.withDescription("List trust entries for folders that no longer exist"), Flag.withDefault(false)),
    prune: Flag.Boolean("prune").pipe(Flag.withDescription("Remove trust entries for folders that no longer exist"), Flag.withDefault(false))
  },
  Effect.fn("trust")(function*({ project, force, stale, prune }) {
    const env = yield* environment
    if (stale || prune) {
      const found = staleTrust(env)
      const total = found.claude.length + found.codex.length + found.kimi.length
      for (const [h, name] of [["claude", "Claude Code (~/.claude.json)"], ["codex", "Codex (~/.codex/config.toml)"], ["kimi", "Kimi Code (workspace-trust)"]] as const) {
        if (!found[h].length) continue
        yield* Console.log(`${name}: ${found[h].length}`)
        for (const d of [...found[h]].sort()) yield* Console.log(`  ${d}`)
      }
      if (!total) {
        yield* Console.log("No trust entries for missing folders.")
        return
      }
      const entries = total === 1 ? "1 entry" : `${total} entries`
      if (!prune) {
        yield* Console.log(`\n${entries} for folders that no longer exist. Remove them with \`tbx trust --prune\`.`)
        return
      }
      // The whole entry goes: the folder is gone, so its harness state is unused.
      const ops: Array<Op> = []
      if (found.claude.length) {
        ops.push({ kind: "edit", path: path.join(env.home, ".claude.json"), label: "Claude Code trust pruned", edit: (cur) => {
          if (cur === undefined) return cur
          const cj = JSON.parse(cur) as { projects?: Record<string, unknown> }
          for (const d of found.claude) delete cj.projects?.[d]
          return JSON.stringify(cj, null, 2) + "\n"
        } })
      }
      if (found.codex.length) {
        ops.push({ kind: "edit", path: path.join(env.home, ".codex", "config.toml"), label: "Codex trust pruned", edit: (cur) => {
          if (cur === undefined) return cur
          const kept: Array<string> = []
          let skipping = false
          for (const line of cur.split("\n")) {
            const header = line.match(/^\[(.+)\]\s*$/)
            if (header) skipping = found.codex.some((d) => header[1] === `projects.${JSON.stringify(d)}`)
            if (!skipping) kept.push(line)
          }
          return kept.join("\n").replace(/\n{3,}/g, "\n\n")
        } })
      }
      for (const f of found.kimiFiles) ops.push({ kind: "put", path: f, content: { kind: "absent" }, label: "Kimi Code trust pruned" })
      yield* applyOps(yield* stateDir, env.home, ops)
      yield* Console.log(`\nRemoved ${entries}. A running Claude process may write ~/.claude.json again from memory; run \`tbx trust --stale\` later to check.`)
      return
    }
    const { project: dir, state, files } = yield* prepare(project)
    if (Option.isNone(files.pin) && !force) return yield* new PlanRefused({ reason: `no .agents/toolbox.json in ${dir}; use --force to trust it anyway` })
    const warnings: Array<string> = []
    const ops = trustOps(env, [mainCheckout(dir), dir], warnings)
    for (const w of warnings) yield* Console.error(`warning: ${w}`)
    const applied = yield* applyOps(state, dir, ops)
    yield* Console.log(applied.changed.length ? applied.changed.join("\n") : `Trust is already recorded for ${dir}.`)
  }, (effect) => effect.pipe(Effect.provide(Git.layer)))
).pipe(Command.withDescription("Record workspace trust for this folder in Claude Code, Codex and Kimi Code; --stale and --prune for entries of folders that are gone"))

/**
 * Run by the post-checkout hook in a new worktree, before an agent starts: a multi-repo
 * project's thread folder gets trust, and a pinned worktree gets its toolbox, offline and
 * without touching AGENTS.md (a committed file).
 */
export const worktreeCreated = Command.make(
  "worktree-created",
  { store },
  Effect.fn("worktree-created")(function*(_: { readonly store: Option.Option<string> }) {
    const project = fs.realpathSync(process.cwd())
    const main = mainCheckout(project)
    for (let dir = path.dirname(main), i = 0; i < 3 && dir !== path.dirname(dir); dir = path.dirname(dir), i++) {
      if (!fs.existsSync(path.join(dir, ".agents/toolbox.json"))) continue
      const rel = path.relative(dir, main)
      if (!project.endsWith(path.sep + rel)) break
      const thread = project.slice(0, -(rel.length + 1))
      if (thread !== dir) {
        const state = yield* stateDir
        yield* applyOps(state, project, trustOps(yield* environment, [thread], []))
      }
      break
    }
    if (fs.existsSync(path.join(project, ".agents/toolbox.json"))) yield* syncWith(project, { force: true, trust: true, fetch: false, agentsMd: false })
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Used by the git post-checkout hook: set up a new worktree"))

