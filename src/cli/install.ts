// Commands that change a project: use, sync, clear, mcp, trust, recover, and the git hook's
// worktree-created. Each one recovers an interrupted run first, builds what the cache lacks,
// plans against the project as it is, and applies the plan through the journaled writer.
import fs from "node:fs"
import path from "node:path"
import { Config, Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { Git } from "../acquisition/git.ts"
import { leftOutLines, unavailableParts } from "../curation/availability.ts"
import { readDiskFolder } from "../acquisition/folder.ts"
import { builtLinks } from "../curation/adjust.ts"
import { buildInCollections, cacheBuilds } from "../curation/build.ts"
import { lastSegment } from "../store/recipe.ts"
import { errors, render } from "../packages/problem.ts"
import { ProjectMissing } from "../installation/errors.ts"
import { applyOps, inspectJournal, recover, RecoveryNeeded } from "../installation/journal.ts"
import type { Op } from "../installation/journal.ts"
import type { Pin } from "../installation/pin.ts"
import { toolboxList } from "../installation/pin.ts"
import { loadPlugin, mainCheckout, plan, PlanRefused, resolveInstallSelection, selectedInstall, trustOps } from "../installation/plan.ts"
import type { Environment, Want } from "../installation/plan.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import type { Receipt } from "../installation/receipt.ts"
import { emptyHarness } from "../installation/receipt.ts"
import { approveServer, pluginServerDigest, runsBundledCode, serverDigest, serverSummary } from "../installation/server-review.ts"
import { digest } from "../acquisition/folder.ts"
import { statusLines } from "../installation/status.ts"
import { toolboxPluginName } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import { project, store, withCollection } from "./shared.ts"

const force = Flag.Boolean("force").pipe(Flag.withDescription("Go on although agent processes run in the project"), Flag.withDefault(false))
const noTrust = Flag.Boolean("no-trust").pipe(Flag.withDescription("Do not record workspace trust for the harnesses"), Flag.withDefault(false))
const complete = Flag.Boolean("complete").pipe(Flag.withDescription("Fail, before changing anything, when a premium or private part would be left out (for teams and CI)"), Flag.withDefault(false))
const offline = Flag.Boolean("offline").pipe(Flag.withDescription("Build missing plugins from the source cache only"), Flag.withDefault(false))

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
  const current = Option.getOrElse(files.receipt, () => emptyReceipt)
  return { project, state, files, current }
})

/**
 * What these toolboxes can install for this user: the parts left out (premium without a token,
 * private not in the cache), the plugins that cannot be installed at all, and the builds the
 * cache lacks, made now. A part that should be there and cannot be built still refuses.
 */
const prepareBuilds = Effect.fnUntraced(function*(selection: Effect.Success<ReturnType<typeof resolveInstallSelection>>, fetch: boolean) {
  const s = yield* Store
  const empty = (skip: ReadonlySet<string>) => selection.defs
    .filter((d) => d.plugins.length && d.plugins.every((p) => skip.has(toolboxPluginName(p)))).map((d) => d.name)
  if (selection.fixed) {
    const found = yield* selectedInstall(selection, { fetch })
    if (found.built.length) yield* Console.log(`Built ${found.built.join(", ")}.`)
    const lines = yield* leftOutLines(found.leftOut, found.notInstalled, empty(found.skip))
    return { leave: found.leave, skip: found.skip, leftOut: found.leftOut, notInstalled: found.notInstalled, lines }
  }
  const names = selection.resolution.plugins.map((p) => p.plugin)
  const left = yield* unavailableParts(names)
  const leave = new Map<string, Set<string>>()
  for (const l of left) leave.set(l.plugin, (leave.get(l.plugin) ?? new Set()).add(l.to))
  const all = yield* s.recipes
  // A plugin with every part left out is not installed; its parts are reported by source.
  const skip = new Set([...leave].filter(([p, tos]) => all.find((r) => r.plugin === p)?.recipe.parts.every((x) => tos.has(x.to))).map(([p]) => p))
  const missing: Array<string> = []
  for (const n of names) {
    if (skip.has(n)) continue
    const dir = yield* s.contentsDir(n, leave.get(n)).pipe(Effect.as(true), Effect.catchTag("PluginNotBuilt", () => Effect.succeed(false)))
    if (!dir) missing.push(n)
  }
  const broken: Array<{ plugin: string; reason: string }> = []
  if (missing.length) {
    const builds = yield* buildInCollections(s, missing, { fetch, leave })
    yield* cacheBuilds(builds)
    for (const b of builds) if (b.broken) broken.push({ plugin: b.plugin, reason: b.broken })
    const blocked = builds.filter((b) => !b.folder && !b.broken)
    if (blocked.length) {
      const why = blocked.flatMap((b) => [
        ...b.parts.filter((p) => p.state !== "exact" && p.state !== "adjusted").map((p) => `${b.plugin}/${p.to}: ${p.state}${p.reason ? ` (${p.reason})` : ""}`),
        ...errors(b.problems ?? []).map((x) => `${b.plugin}: ${render(x)}`)
      ])
      return yield* new PlanRefused({ reason: `cannot build: ${why.join("; ")}` })
    }
    const built = builds.filter((b) => b.folder).map((b) => b.plugin)
    if (built.length) yield* Console.log(`Built ${built.join(", ")}.`)
  }
  // A cached build was checked when it was made; what is left out now may be what it links to.
  const leftSkills = new Set([...leave].flatMap(([p, tos]) => [...tos].filter((t) => t.startsWith("skills/")).map((t) => `${p}/${lastSegment(t)}`)))
  if (leftSkills.size) {
    for (const n of names) {
      if (skip.has(n) || missing.includes(n) || broken.some((b) => b.plugin === n) || !all.some((r) => r.plugin === n)) continue
      const dir = yield* s.contentsDir(n, leave.get(n)).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      if (Option.isNone(dir)) continue
      const dangling = (yield* readDiskFolder(dir.value)).filter((e) => e.mode !== "link" && e.path.endsWith(".md")).flatMap((e) =>
        builtLinks(new TextDecoder().decode(e.data), n).filter(([p, k]) => leftSkills.has(`${p}/${k}`)).map(([p, k]) => `${e.path} links to ${p === n ? "" : `${p}/`}${k}`)
      )
      if (dangling.length) broken.push({ plugin: n, reason: `it needs parts that were left out (${[...new Set(dangling)].join("; ")})` })
    }
  }
  for (const b of broken) skip.add(b.plugin)
  return {
    leave, skip, leftOut: left.filter((l) => !broken.some((b) => b.plugin === l.plugin)),
    notInstalled: broken, lines: yield* leftOutLines(left, broken, empty(skip))
  }
})

const pinFor = (toolboxes: ReadonlyArray<string>, mcp: ReadonlyArray<string>, old: Option.Option<Pin>): Pin | undefined => {
  const agentsMd = Option.getOrUndefined(old)?.agentsMd
  const tb = toolboxes.length === 1 ? { toolbox: toolboxes[0]! } : toolboxes.length ? { toolboxes: [...toolboxes] } : {}
  const pin = { ...tb, ...(mcp.length && { mcp: [...mcp] }), ...(agentsMd === false && { agentsMd }) }
  return Object.keys(pin).length ? pin : undefined
}

/** Plans and applies one change to a project; prints what happened. */
const install = Effect.fnUntraced(function*(projectArg: string, wantOf: (pin: Option.Option<Pin>, current: Receipt) => Want, o: {
  readonly force: boolean
  readonly trust: boolean
  readonly fetch: boolean
  readonly agentsMd: boolean
  /** Refuse, before writing, when anything would be left out. */
  readonly complete: boolean
  readonly upToDate: (want: Want) => string
  readonly done: (want: Want) => string
}) {
  const { project, state, files, current } = yield* prepare(projectArg)
  const want = wantOf(files.pin, current)
  const selection = yield* resolveInstallSelection(want)
  const avail = yield* prepareBuilds(selection, o.fetch)
  if (o.complete && avail.lines.length) {
    return yield* new PlanRefused({ reason: `incomplete (--complete), nothing was changed:\n  ${avail.lines.slice(0, -1).join("\n  ")}` })
  }
  const env = yield* environment
  const p = yield* plan(project, want, {
    env, current, agentsMd: o.agentsMd, trust: o.trust, force: o.force,
    selection, ...avail
  })
  for (const w of p.warnings) yield* Console.error(`warning: ${w}`)
  const reviewLines = p.review.map((r) => `MCP server ${r.server} needs your review before it runs: it ${r.summary}. Approve it with \`tbx mcp approve ${r.server}\`, then \`tbx sync\`.`)
  if (o.complete && reviewLines.length) {
    return yield* new PlanRefused({ reason: `incomplete (--complete), nothing was changed:\n  ${reviewLines.join("\n  ")}` })
  }
  const overlapLines = selection.resolution.overlaps.map((o) => `${o.plugin}/${o.to}: ${o.toolbox} leaves it out; ${o.by.join(" + ")} includes it.`)
  const notes = [...overlapLines, ...reviewLines, ...avail.lines]
  if (!p.changed) {
    yield* Console.log(o.upToDate(want))
    for (const line of notes) yield* Console.log(line)
    return
  }
  const applied = yield* applyOps(state, project, p.ops)
  yield* Console.log(o.done(want))
  for (const label of applied.changed) {
    if (/^(Claude Code|Codex|Kimi Code): trusted /.test(label)) yield* Console.log(label)
    if (label === "AGENTS.md section") yield* Console.log(want.pin ? "AGENTS.md: updated the toolbox section; commit it with the pin." : "AGENTS.md: removed the toolbox section.")
    if (label.startsWith("post-checkout hook")) yield* Console.log(`Git: ${label}.`)
  }
  const after = yield* readProjectFiles(project)
  // What was left out is told once, below, with how to get it.
  for (const line of statusLines(after).filter((l) => !/^ {2}(left out|not installed|needs review): /.test(l))) yield* Console.log(line)
  if (notes.length) yield* Console.log(["", ...notes].join("\n"))
})

const label = (names: ReadonlyArray<string>) => names.join(" + ")

export const use = Command.make(
  "use",
  { toolboxes: Argument.String("toolbox").pipe(Argument.variadic({ min: 1 })), project, force, noTrust, offline, complete, store },
  Effect.fn("use")(function*({ toolboxes, project, force, noTrust, offline, complete }) {
    if (new Set(toolboxes).size !== toolboxes.length) return yield* new PlanRefused({ reason: "a toolbox is named twice" })
    yield* install(project, (pin) => ({ toolboxes, servers: Option.getOrUndefined(pin)?.mcp ?? [], pin: pinFor(toolboxes, Option.getOrUndefined(pin)?.mcp ?? [], pin) }), {
      force, trust: !noTrust, fetch: !offline, agentsMd: true, complete,
      upToDate: () => `Toolbox${toolboxes.length > 1 ? "es" : ""} "${label(toolboxes)}" already installed and up to date.`,
      done: () => `Installed toolbox${toolboxes.length > 1 ? "es" : ""} "${label(toolboxes)}" in ${fs.realpathSync(project)}\nStart a new agent session to load the toolbox. Do not resume older sessions.\n`
    })
  }, withCollection)
).pipe(Command.withDescription("Install toolboxes into a project and pin them (.agents/toolbox.json)"))

const syncWith = (projectArg: string, o: { force: boolean; trust: boolean; fetch: boolean; agentsMd: boolean; complete: boolean }) =>
  Effect.gen(function*() {
    // An interrupted run is finished or undone first, even when it never got to write the pin.
    yield* prepare(projectArg)
    const dir = path.resolve(projectArg)
    const pinFile = path.join(dir, ".agents/toolbox.json")
    if (!fs.existsSync(pinFile) && !fs.existsSync(path.join(dir, ".agents/toolbox.receipt.json"))) {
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
  { project, force, noTrust, offline, complete, store },
  Effect.fn("sync")(function*({ project, force, noTrust, offline, complete }) {
    yield* syncWith(project, { force, trust: !noTrust, fetch: !offline, agentsMd: true, complete })
  }, withCollection)
).pipe(Command.withDescription("Make the project match its pin: install, update or remove what changed (builds what is missing)"))

export const clear = Command.make(
  "clear",
  { project, force, store },
  Effect.fn("clear")(function*({ project, force }) {
    yield* install(project, (pin) => {
      const mcp = Option.getOrUndefined(pin)?.mcp ?? []
      return { toolboxes: [], servers: mcp, pin: pinFor([], mcp, pin) }
    }, {
      force, trust: false, fetch: false, agentsMd: true, complete: false,
      upToDate: () => "No toolbox is active.",
      done: () => `Removed the toolboxes from ${fs.realpathSync(project)}.`
    })
  }, withCollection)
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
        force, trust: !noTrust, fetch: false, agentsMd: true, complete: false,
        upToDate: () => `Project MCP servers unchanged.`,
        done: (w) => `Project MCP servers: ${w.servers.length ? w.servers.join(", ") : "none"}`
      })
    }, withCollection)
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
  }, withCollection)
).pipe(Command.withDescription("The collection's project MCP servers; * marks those this project pins"))

/** The definition of a project server (`<id>`) or a plugin server (`<plugin>/<server>`), as its file has it. */
const serverDefinition = Effect.fnUntraced(function*(name: string) {
  const s = yield* Store
  const readJson = (file: string): Record<string, unknown> | undefined => {
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  const slash = name.indexOf("/")
  if (slash < 0) {
    const holder = /^[a-z0-9][a-z0-9.-]*$/.test(name) ? yield* s.memberOf("server", name) : Option.none()
    const def = Option.isSome(holder) ? readJson(path.join(holder.value.root, "servers", `${name}.json`)) : undefined
    if (!def || Option.isNone(holder)) return yield* new PlanRefused({ reason: `unknown MCP server: ${name} (see \`tbx mcp list\`, or <plugin>/<server> for a plugin's server)` })
    return { digest: serverDigest({ server: def.server, env: def.env }), definition: { server: def.server, env: def.env }, server: def.server, holder: holder.value }
  }
  const plugin = name.slice(0, slash), server = name.slice(slash + 1)
  const holder = yield* s.memberOf("plugin", plugin)
  if (Option.isNone(holder)) return yield* new PlanRefused({ reason: `unknown plugin: ${plugin}` })
  const leave = new Set((yield* unavailableParts([plugin])).map((l) => l.to))
  const dir = yield* holder.value.contentsDir(plugin, leave).pipe(
    Effect.catchTag("PluginNotBuilt", () => Effect.fail(new PlanRefused({ reason: `plugin ${plugin} is not built yet; run \`tbx sync\` (or \`tbx build ${plugin}\`) first` })))
  )
  if (Option.isNone(dir)) return yield* new PlanRefused({ reason: `unknown plugin: ${plugin}` })
  const def = (readJson(path.join(dir.value, "mcp.json"))?.mcpServers as Record<string, unknown> | undefined)?.[server]
  if (def === undefined) return yield* new PlanRefused({ reason: `plugin ${plugin} has no MCP server ${server}` })
  // As the planner sees it: a server that runs the plugin's own code is approved with that code.
  const loaded = loadPlugin(plugin, dir.value, [])
  if (loaded instanceof PlanRefused) return yield* loaded
  const code = runsBundledCode(def) ? ` It runs code shipped in plugin ${plugin}: this approval covers the plugin as it is now (any change to it needs a new approval).` : ""
  return { digest: pluginServerDigest(def, digest(loaded.folder)), definition: def, server: def, holder: holder.value, code }
})

const mcpApprove = Command.make(
  "approve",
  { servers: Argument.String("server").pipe(Argument.variadic({ min: 1 })), store },
  Effect.fn("mcp approve")(function*({ servers }) {
    let approved = 0
    for (const name of servers) {
      const d = yield* serverDefinition(name)
      if (Option.isNone(d.holder.from)) {
        yield* Console.log(`${name}: nothing to approve; it is in a collection of yours (${d.holder.root}). Only the MCP servers of an imported or followed collection wait for approval.`)
        continue
      }
      yield* approveServer(d.holder.from.value.url, name, d.digest)
      approved++
      yield* Console.log(`Approved MCP server ${name} (from ${d.holder.from.value.url}), exactly as defined:\n${JSON.stringify(d.definition, null, 2)}\nIt ${serverSummary(d.server)}. A change to it needs a new approval.${"code" in d ? d.code : ""}`)
    }
    if (approved) yield* Console.log("Run `tbx sync` in the projects that use it.")
  }, withCollection)
).pipe(Command.withDescription("Approve an imported collection's MCP server (<id>, or <plugin>/<server>) to run, exactly as it is defined now"))

export const mcp = Command.make("mcp").pipe(
  Command.withDescription("Project MCP servers: add, remove, list; approve an imported collection's servers"),
  Command.withSubcommands([mcpEdit(true), mcpEdit(false), mcpList, mcpApprove])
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
    if (fs.existsSync(path.join(project, ".agents/toolbox.json"))) yield* syncWith(project, { force: true, trust: true, fetch: false, agentsMd: false, complete: false })
  }, withCollection)
).pipe(Command.withDescription("Used by the git post-checkout hook: set up a new worktree"))

