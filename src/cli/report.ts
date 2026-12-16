// `tbx report`: an agent reports what it lacks (logged in the project for `doctor`, with advice),
// or friction with a skill (logged in tbx's state, friction.jsonl: the user's own notes, the evidence
// that starts a plugin review; never in a collection, which may be public).
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { HARNESSES, versionChecks } from "../harness/detect.ts"
import { toolboxList } from "../installation/pin.ts"
import { readToolboxContents } from "../curation/contents.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import { REPORTS, REPORTS_FALLBACK } from "../installation/texts.ts"
import { Store } from "../store/store.ts"
import { loadCollection, project, store } from "./shared.ts"

/** The harness and manager of the calling agent, from the process tree and the environment (best effort). */
const detectCaller = () => {
  const names: Array<string> = []
  let pid = process.ppid
  for (let i = 0; i < 8 && pid > 1; i++) {
    try {
      const [ppid, ...cmd] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/)
      names.push(path.basename(cmd.join(" ")).toLowerCase())
      pid = Number(ppid)
    } catch {
      break
    }
  }
  const harness = HARNESSES.find((h) => names.some((n) => h.bins.some((b) => n === b || n.startsWith(`${b}-`))))?.id
  const manager = Object.keys(process.env).some((k) => k.startsWith("T3CODE_")) ? "t3" : process.env.OPENCODE ? "opencode" : undefined
  return { harness, manager }
}

const normServer = (n: string) => (n.match(/^mcp__(.+?)__/)?.[1] ?? n).replace(/_/g, "-")

export const report = Command.make(
  "report",
  {
    harness: Flag.String("harness").pipe(Flag.withDescription("claude, codex, kimi or another harness"), Flag.optional),
    missing: Flag.String("missing").pipe(Flag.withDescription("Missing skills or MCP servers, comma-separated"), Flag.optional),
    note: Flag.String("note").pipe(Flag.withDescription("A note: what happened"), Flag.optional),
    skill: Flag.String("skill").pipe(Flag.withDescription("Log friction with this skill (with --note), or list it"), Flag.optional),
    clear: Flag.Boolean("clear").pipe(Flag.withDescription("Remove this project's reports"), Flag.withDefault(false)),
    project,
    store
  },
  Effect.fn("report")(function*({ harness, missing, note, skill, clear, project, store }) {
    const dir = path.resolve(project)
    if (Option.isSome(skill)) {
      const s = yield* loadCollection(store)
      const name = skill.value.replace(/^.*:/, "")
      // The user's own notes, with project folders: in tbx's state, never in a collection (which may be public).
      const file = path.join(yield* stateDir, "friction.jsonl")
      if (Option.isNone(note)) {
        const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []
        const hits = lines.flatMap((l) => {
          try {
            return [JSON.parse(l) as { at: string; skill: string; plugin?: string; harness?: string; note: string }]
          } catch {
            return []
          }
        }).filter((e) => e.skill === name || String(e.plugin ?? "").split(",").includes(name))
        if (!hits.length) yield* Console.log(`No friction logged for ${name}.`)
        for (const e of hits) yield* Console.log(`${e.at.slice(0, 10)}  ${e.plugin ?? "?"}/${e.skill}${e.harness ? `  (${e.harness})` : ""}\n    ${e.note}`)
        return
      }
      const plugins: Array<string> = []
      for (const p of yield* s.pluginNames) {
        const found = yield* s.plugin(p).pipe(Effect.orElseSucceed(() => Option.none()))
        if (Option.isSome(found) && found.value.skills.some((k) => k.name === name)) plugins.push(p)
      }
      const h = Option.getOrUndefined(harness)?.toLowerCase() ?? detectCaller().harness ?? ""
      const entry = { at: new Date().toISOString(), skill: name, ...(plugins.length && { plugin: plugins.join(",") }), ...(h && { harness: h }), folder: dir, note: note.value }
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 })
      } catch {
        yield* Console.log(`Could not write ${file}; a sandbox may block it. Ask the user to run:\n  tbx report --skill ${name} --note ${JSON.stringify(note.value)}`)
        return
      }
      yield* Console.log(`Recorded friction with ${plugins.length ? `${plugins.join(",")}/` : ""}${name} in ${file}.`)
      if (!plugins.length) yield* Console.log(`note: no plugin in the collection has a skill ${name}.`)
      return
    }
    if (clear) {
      for (const rel of [REPORTS, REPORTS_FALLBACK]) fs.rmSync(path.join(dir, rel), { force: true })
      yield* Console.log("Reports cleared.")
      return
    }
    const files = yield* readProjectFiles(dir)
    if (Option.isNone(files.pin)) {
      yield* Console.log("This folder has no .agents/toolbox.json; tbx expects nothing here.")
      return
    }
    if (Option.isNone(missing)) {
      yield* Console.log("usage: tbx report [--harness <name>] --missing <a,b> [--note <text>]")
      return
    }
    const names = missing.value.split(",").map((x) => x.trim()).filter(Boolean)
    // What the pin provides, and from where. Without a collection the report is still logged.
    const owners = new Map<string, { kind: "skill" | "mcp"; plugin?: string; project?: true }>()
    const found = yield* loadCollection(store).pipe(Effect.option)
    const s = Option.getOrUndefined(found)
    if (s) {
      const contents = yield* readToolboxContents(toolboxList(files.pin.value), [], true).pipe(
        Effect.provideService(Store, s), Effect.option)
      if (Option.isSome(contents)) {
        for (const p of contents.value.plugins) for (const k of p.skills) owners.set(k.name, { kind: "skill", plugin: p.name })
        for (const m of contents.value.mcp) owners.set(m.name, { kind: "mcp", plugin: m.from.slice("plugin ".length) })
      }
    }
    for (const id of files.pin.value.mcp ?? []) owners.set(id, { kind: "mcp", project: true })

    const caller = detectCaller()
    const h = (Option.getOrUndefined(harness) ?? caller.harness ?? "unknown").toLowerCase()
    const known = HARNESSES.find((x) => x.id === h || x.name.toLowerCase() === h)
    const entry = { at: new Date().toISOString(), harness: known?.id ?? h, ...(caller.manager && { manager: caller.manager }), folder: dir, missing: names, ...(Option.isSome(note) && { note: note.value }) }
    let logged = false
    for (const rel of [REPORTS, REPORTS_FALLBACK]) {
      try {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
        fs.appendFileSync(path.join(dir, rel), JSON.stringify(entry) + "\n")
        logged = true
        break
      } catch {
        // a sandbox may allow no writes here
      }
    }
    const out = [logged ? `Recorded: ${entry.harness}${entry.manager ? ` in ${entry.manager}` : ""} is missing ${names.join(", ")}.` : "Could not log the report (the sandbox allows no writes here); pass this advice to the user."]
    const versionIds = ({ claude: ["claude"], codex: ["codex"], kimi: entry.manager === "t3" ? ["kimi-t3"] : ["kimi", "kimi-t3"] } as Record<string, Array<string>>)[entry.harness]
    const home = process.env.HOME ?? ""
    for (const v of versionIds ? versionChecks(yield* stateDir, home, versionIds) : []) {
      if (v.cmp > 0) out.push(`- ${v.name} ${v.installed} is newer than the verified ${v.verified}: a vendor change is a likely cause (\`tbx verify\` checks the harness facts).`)
    }
    if (!known?.adapter) out.push(`- tbx has no adapter for ${known?.name ?? h}: it does not set up MCP servers or trust for it. It gets AGENTS.md, and the skills in .agents/skills/ if it reads that folder.`)
    for (const name of names) {
      const o = owners.get(name) ?? owners.get(name.replace(/^.*:/, "")) ?? owners.get(normServer(name))
      if (!o) out.push(`- ${name}: not something this toolbox provides.`)
      else if (o.kind === "skill") out.push(`- skill ${name} (plugin ${o.plugin}): it lives in .agents/skills/${o.plugin}/ and .claude/skills/${o.plugin}/. Usual causes: the folder is not trusted by the harness, or the install is outdated.`)
      else {
        let vars: Array<string> = []
        if (o.project) {
          // The collection that defines the server, when several are listed.
          const holder = s ? Option.getOrElse(yield* s.memberOf("server", name).pipe(Effect.orElseSucceed(() => Option.none())), () => s) : undefined
          try {
            vars = Object.keys((JSON.parse(fs.readFileSync(path.join(holder?.root ?? "", "servers", `${name}.json`), "utf8")) as { env?: Record<string, string> }).env ?? {})
          } catch {
            vars = []
          }
        }
        out.push(`- MCP server ${name}: usual causes are folder trust, an outdated install${vars.length ? `, or missing environment variables (${vars.join(", ")}) in the agent's environment; a manager may need them in its own settings, such as T3 provider settings` : ""}.`)
      }
    }
    out.push("Next: run `tbx sync` in a terminal in this folder, then start a new session.")
    yield* Console.log(out.join("\n"))
  }, (effect) => effect.pipe(Effect.provide(Git.layer), Effect.provide(Secrets.layer)))
).pipe(Command.withDescription("For agents: report missing skills or MCP servers (with advice), or log friction with a skill"))
