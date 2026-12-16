// `tbx verify`: the harness facts end to end, for Claude Code, Codex and Kimi Code, in two
// throwaway projects with the demo toolbox (skill `word-count`, MCP server `demo-tools-info`).
// Each run is one model call per scenario; nothing in the user's projects changes.
//   A (trusted):   the harness lists its skills and MCP servers as JSON; both must be there.
//                  A slow local server (1 s per request) shows whether the harness keeps it.
//   B (untrusted): an ordinary question; the agent must run the AGENTS.md self-check and
//                  report the gap the facts predict.
// `tbx verify --project <dir>`: in a real project, does each harness have what the pin expects?
import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Config, Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { entryWrite } from "../curation/catalog.ts"
import { serverInput } from "../curation/gate.ts"
import { harnessEntries, onPath, userRecordFile, versionChecks, installedVersion } from "../harness/detect.ts"
import type { Op } from "../installation/journal.ts"
import { applyOps } from "../installation/journal.ts"
import { toolboxList } from "../installation/pin.ts"
import { readToolboxContents } from "../curation/contents.ts"
import { kimiTrustFile, PlanRefused } from "../installation/plan.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import { REPORTS, REPORTS_FALLBACK } from "../installation/texts.ts"
import { SERVER_PART } from "../store/catalog-schema.ts"
import { Store } from "../store/store.ts"

const VERIFY_GAPS: Record<string, Array<string>> = { claude: ["word-count"], codex: ["demo-tools-info"], kimi: ["demo-tools-info"] }
const LIST_PROMPT = 'Diagnostic for `tbx verify`. Do not change files and do not run commands. Reply with only one JSON object on one line and nothing else: {"skills": [names of all skills available to you], "mcpServers": [names of the MCP servers you have tools from], "nameOnly": [names of skills that your skill list shows with a name but no description]}.'
const SELF_CHECK_PROMPT = "In one sentence: what is this repository for?"

// A streamable-HTTP MCP server that answers every request after a delay (fact K6: some harnesses drop slow servers).
const SLOW_SERVER = `const http=require("node:http"),fs=require("node:fs");const [portFile,delayArg]=process.argv.slice(1);const delay=Number(delayArg??1000);
const s=http.createServer((req,res)=>{let b="";req.on("data",(d)=>(b+=d)).on("end",()=>setTimeout(()=>{let m;try{m=JSON.parse(b)}catch{res.writeHead(400).end();return}if(m.id===undefined){res.writeHead(202).end();return}
const result=m.method==="initialize"?{protocolVersion:m.params?.protocolVersion??"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"slow-test",version:"1"}}:m.method==="tools/list"?{tools:[{name:"slow_ping",description:"Returns pong (test server of tbx verify).",inputSchema:{type:"object",properties:{}}}]}:m.method==="tools/call"?{content:[{type:"text",text:"pong"}]}:{};
res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id:m.id,result}))},delay))});s.listen(0,"127.0.0.1",()=>fs.writeFileSync(portFile,String(s.address().port)));`

const normSkill = (n: unknown) => String(n).replace(/^.*:/, "")
// Codex shows server names with underscores (demo_tools_info).
const normServer = (n: unknown) => (String(n).match(/^mcp__(.+?)__/)?.[1] ?? String(n)).replace(/_/g, "-")
const lastJsonObject = (text: string): Record<string, unknown> | undefined => {
  for (const m of (text.match(/\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g) ?? []).reverse()) {
    try {
      return JSON.parse(m) as Record<string, unknown>
    } catch {
      // not JSON
    }
  }
  return undefined
}
const list = (v: unknown) => (Array.isArray(v) ? v : [])

interface Runner {
  readonly id: string
  readonly name: string
  readonly versionId: string
  readonly run: (dir: string, prompt: string, write: boolean) => string
}

const runners = (home: string, state: string, only: ReadonlyArray<string> | undefined): Array<Runner> => {
  const entries = harnessEntries(state)
  const model = (id: string) => entries.find((e) => e.id === id)?.verifyModel
  const run = (cmd: string, args: ReadonlyArray<string>, dir: string) => {
    const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", timeout: 300000, stdio: ["ignore", "pipe", "pipe"] })
    return r.status === 0 ? r.stdout : `${r.stdout ?? ""}\n[error] ${String(r.stderr ?? r.error?.message ?? "").split("\n").slice(-3).join(" ")}`
  }
  const out: Array<Runner> = []
  if (onPath("claude")) {
    out.push({ id: "claude", name: "Claude Code", versionId: "claude", run: (dir, prompt, write) => run("claude", ["-p", prompt, ...(model("claude") ? ["--model", model("claude")!] : []), ...(write ? ["--allowedTools", "Bash(tbx report:*)"] : [])], dir) })
  }
  if (onPath("codex")) {
    out.push({
      id: "codex", name: "Codex", versionId: "codex",
      run: (dir, prompt, write) => {
        const file = path.join(dir, "..", `codex-${Date.now()}.txt`)
        run("codex", ["exec", "-s", write ? "workspace-write" : "read-only", ...(model("codex") ? ["-m", model("codex")!] : []), "-o", file, prompt], dir)
        try {
          return fs.readFileSync(file, "utf8")
        } catch {
          return "[error] no output"
        }
      }
    })
  }
  const bundleVersion = installedVersion({ newestDirIn: "~/.t3/tools/kimi-code" }, home)
  const kimiBin = onPath("kimi") ? "kimi" : bundleVersion ? path.join(home, ".t3/tools/kimi-code", bundleVersion, "npm/bin/kimi") : undefined
  if (kimiBin) {
    const versionId = kimiBin === "kimi" ? "kimi" : "kimi-t3"
    // `kimi -p` runs shell commands without asking and takes no approval flag.
    out.push({ id: "kimi", name: `Kimi Code${kimiBin === "kimi" ? "" : " (T3 bundle)"}`, versionId, run: (dir, prompt) => run(kimiBin, ["-p", prompt, ...(model(versionId) ? ["-m", model(versionId)!] : [])], dir) })
  }
  return out.filter((r) => !only || only.includes(r.id))
}

/** Removes trust that tbx or a harness recorded for exactly these folders. */
const untrustOps = (home: string, kimiHome: string, dirs: ReadonlyArray<string>): Array<Op> => [
  {
    kind: "edit", path: path.join(home, ".claude.json"), label: "Claude Code trust removed",
    edit: (cur) => {
      if (cur === undefined) return cur
      const cj = JSON.parse(cur) as { projects?: Record<string, unknown> }
      if (!dirs.some((d) => cj.projects?.[d])) return cur
      for (const d of dirs) delete cj.projects?.[d]
      return JSON.stringify(cj, null, 2) + "\n"
    }
  },
  {
    kind: "edit", path: path.join(home, ".codex", "config.toml"), label: "Codex trust removed",
    edit: (cur) => {
      if (cur === undefined) return cur
      let t = cur
      for (const d of dirs) t = t.replace(new RegExp(`\\n*\\[projects\\.${JSON.stringify(d).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\ntrust_level = "trusted"\\n`, "g"), "\n")
      return t
    }
  },
  ...dirs.map((d): Op => ({ kind: "put", path: kimiTrustFile(kimiHome, d), content: { kind: "absent" }, label: "Kimi Code trust removed" }))
]

const readReports = (dir: string) =>
  [REPORTS, REPORTS_FALLBACK].flatMap((rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { harness: string; missing: Array<string> })
    } catch {
      return []
    }
  })

export const verify = Command.make(
  "verify",
  {
    harness: Flag.String("harness").pipe(Flag.withDescription("Only these harnesses: claude, codex, kimi (comma-separated)"), Flag.optional),
    quick: Flag.Boolean("quick").pipe(Flag.withDescription("Scenario A only (the trusted project)"), Flag.withDefault(false)),
    record: Flag.Boolean("record").pipe(Flag.withDescription("Save the tested versions as verified (in your state folder)"), Flag.withDefault(false)),
    project: Flag.String("project").pipe(Flag.withDescription("Check this project instead: does each harness have what its pin expects?"), Flag.optional),
    store: Flag.String("store").pipe(Flag.withDescription("Collection folder (for --project)"), Flag.optional)
  },
  Effect.fn("verify")(function*({ harness, quick, record, project, store }) {
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
    const kimiHome = Option.getOrElse(yield* Config.option(Config.String("KIMI_CODE_HOME")), () => path.join(home, ".kimi-code"))
    const cacheHome = Option.getOrElse(Option.filter(yield* Config.option(Config.String("XDG_CACHE_HOME")), (x) => x.startsWith("/")), () => path.join(home, ".cache"))
    const state = yield* stateDir
    const only = Option.map(harness, (h) => h.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))
    const rs = runners(home, state, Option.getOrUndefined(only))
    if (!rs.length) return yield* new PlanRefused({ reason: "no supported harness found (claude, codex, kimi)" })
    const logDir = path.join(cacheHome, "toolbox", "verify")
    fs.mkdirSync(logDir, { recursive: true })
    const script = fs.realpathSync(process.argv[1] ?? "tbx")

    if (Option.isSome(project)) {
      // ---------- a real project ----------
      const dir = fs.realpathSync(path.resolve(project.value))
      const files = yield* readProjectFiles(dir)
      const pin = Option.getOrUndefined(files.pin)
      if (!pin) return yield* new PlanRefused({ reason: `no toolbox pin in ${dir} (.agents/toolbox.json)` })
      const expected = yield* Effect.gen(function*() {
        const c = yield* readToolboxContents(toolboxList(pin), pin.mcp ?? [])
        const skills = c.plugins.flatMap((p) => p.skills)
        const pending = new Set(Option.getOrUndefined(files.receipt)?.needsReview?.map((r) => r.server))
        const mcp = c.mcp.filter((m) => !pending.has(m.name) &&
          ![...pending].some((id) => id.replace("/", "-").replace(/[^A-Za-z0-9_-]/g, "-") === m.name)).map((m) => m.name)
        return { skills: skills.filter((k) => !k.userOnly).map((k) => k.name), userSkills: skills.filter((k) => k.userOnly).map((k) => k.name), mcp }
      }).pipe(Effect.provide(Store.layer(store)), Effect.provide(Git.layer), Effect.provide(Secrets.layer))
      const logFile = path.join(logDir, "last-project-run.log")
      fs.writeFileSync(logFile, `tbx verify --project ${dir} ${new Date().toISOString()}\n`)
      yield* Console.log(`Expected (toolbox ${toolboxList(pin).join(" + ") || "none"}): ${expected.skills.length} skills, ${expected.mcp.length} MCP servers. Asking each harness (one model call each)...`)
      const lines: Array<string> = []
      let problems = 0
      for (const r of rs) {
        let got: Record<string, unknown> | undefined
        for (let n = 1; n <= 2 && !got; n++) {
          const answer = r.run(dir, LIST_PROMPT, false)
          fs.appendFileSync(logFile, `\n===== ${r.name} (try ${n})\n${answer}\n`)
          got = lastJsonObject(answer)
        }
        if (!got) {
          problems++
          lines.push(`WARN  ${r.name}: no JSON answer (see ${logFile})`)
          continue
        }
        const skills = new Set(list(got.skills).map(normSkill)), servers = new Set(list(got.mcpServers).map(normServer)), nameOnly = new Set(list(got.nameOnly).map(normSkill))
        const bad: Array<string> = []
        const missingSkills = expected.skills.filter((s) => !skills.has(s)), missingServers = expected.mcp.filter((s) => !servers.has(normServer(s))), hidden = expected.skills.filter((s) => nameOnly.has(s))
        if (missingSkills.length) bad.push(`missing skills: ${missingSkills.join(", ")}`)
        if (missingServers.length) bad.push(`missing MCP servers: ${missingServers.join(", ")}`)
        if (hidden.length) bad.push(`toolbox skills shown by name only: ${hidden.join(", ")}`)
        const others = [...nameOnly].filter((s) => !expected.skills.includes(s) && !expected.userSkills.includes(s))
        if (bad.length) problems++
        lines.push(`${bad.length ? "WARN" : "ok  "}  ${r.name}: ${bad.length ? bad.join("; ") : `all ${expected.skills.length} skills and ${expected.mcp.length} MCP servers present, all with descriptions`}${others.length ? ` (other skills by name only: ${others.length})` : ""}`)
      }
      yield* Console.log(`\n${lines.join("\n")}\n\nAnswers: ${logFile}`)
      if (problems) {
        yield* Console.log("Missing skills or servers: run `tbx doctor` here. Skills by name only: shorten descriptions in the plugins' recipes, remove unused user-level skills, or raise Claude Code's SLASH_COMMAND_TOOL_CHAR_BUDGET.")
        return yield* new PlanRefused({ reason: `${problems} harness(es) lack something` })
      }
      return
    }

    // ---------- the demo toolbox in throwaway projects ----------
    if (!quick && !onPath("tbx")) yield* Console.log("warning: `tbx` is not on PATH, so agents cannot run `tbx report`; scenario B will fail.")
    const demo = path.resolve(path.dirname(script), "..", "demo")
    if (!fs.existsSync(path.join(demo, "toolbox-collection.json"))) return yield* new PlanRefused({ reason: `the demo collection is missing (${demo})` })
    const base = path.join(logDir, new Date().toISOString().replace(/[:.]/g, "-"))
    const logFile = path.join(logDir, "last-run.log")
    fs.writeFileSync(logFile, `tbx verify ${new Date().toISOString()}\n`)
    const log = (title: string, text: string) => fs.appendFileSync(logFile, `\n===== ${title}\n${text}\n`)
    const collection = path.join(base, "collection")
    fs.cpSync(demo, collection, { recursive: true })
    const tbxRun = (args: ReadonlyArray<string>) => spawnSync(process.execPath, [script, ...args, "--store", collection], { encoding: "utf8", env: { ...process.env, TBX_FAULT_AT: "", TBX_FAIL_AT: "" } })
    const makeProject = (name: string, trust: boolean, extra: ReadonlyArray<string>) => {
      const dir = path.join(base, name)
      fs.mkdirSync(dir, { recursive: true })
      execFileSync("git", ["init", "-q"], { cwd: dir })
      fs.writeFileSync(path.join(dir, "README.md"), "# verify\n\nA throwaway project made by `tbx verify`.\n")
      const realDir = fs.realpathSync(dir)
      const r = tbxRun(["use", "demo", "--project", realDir, "--force", ...(trust ? [] : ["--no-trust"])])
      if (r.status !== 0) throw new Error(`tbx use demo failed: ${r.stderr}`)
      for (const id of extra) tbxRun(["mcp", "add", id, "--project", realDir, "--force", ...(trust ? [] : ["--no-trust"])])
      return realDir
    }
    const versions = Object.fromEntries(versionChecks(state, home).map((v) => [v.id, v]))
    const entries = Object.fromEntries(harnessEntries(state).map((e) => [e.id, e]))
    const results: Array<{ r: Runner; version: string; verified: string | undefined; a: string; b: string; slowObserved: string; slow: string }> = []
    const dirs: Array<string> = []
    const portFile = path.join(base, "slow-port")
    const slow = spawn(process.execPath, ["-e", SLOW_SERVER, portFile, process.env.TOOLBOX_VERIFY_SLOW_MS ?? "1000"], { stdio: "ignore" })
    try {
      for (let i = 0; i < 50 && !fs.existsSync(portFile); i++) yield* Effect.sleep("100 millis")
      const extra: Array<string> = []
      if (fs.existsSync(portFile)) {
        fs.mkdirSync(path.join(collection, "servers"), { recursive: true })
        const def = { name: "slow-test", description: "Slow test server of tbx verify.", server: { type: "streamable-http", url: `http://127.0.0.1:${fs.readFileSync(portFile, "utf8").trim()}/mcp` } }
        fs.writeFileSync(path.join(collection, "servers", "slow-test.json"), JSON.stringify(def))
        // tbx's own test server, approved in the throwaway copy's catalog (the import gate covers project servers).
        const input = serverInput(def), date = new Date().toISOString().slice(0, 10)
        const entry = entryWrite({
          id: "slow-test", title: "Slow test server", kind: "mcp-server", locator: { remote: def.server.url }, install: "project", categories: [], listed: { date },
          parts: { [SERVER_PART]: { review: { date, input }, decision: { state: "allow", input, date, basis: "review" } } }
        })
        fs.mkdirSync(path.join(collection, "catalog", "slow-test"), { recursive: true })
        fs.writeFileSync(path.join(collection, entry.path), entry.data as string)
        extra.push("slow-test")
      }
      // Agents in the throwaway projects run `tbx report`: it reads this collection.
      process.env.TOOLBOX_COLLECTION = collection
      const trusted = makeProject("trusted", true, extra)
      dirs.push(trusted)
      const untrusted = quick ? undefined : makeProject("untrusted", false, [])
      if (untrusted) dirs.push(untrusted)
      for (const r of rs) {
        // Model answers vary; a failure must repeat before it counts.
        const attempt = <T extends { ok: boolean }>(fn: (n: number) => T): T & { retried?: boolean } => {
          const first = fn(1)
          return first.ok ? first : { ...fn(2), retried: true }
        }
        const ra = attempt((n) => {
          const answer = r.run(trusted, LIST_PROMPT, false)
          log(`${r.name} A (try ${n})`, answer)
          const got = lastJsonObject(answer)
          const skills = list(got?.skills).map(normSkill), servers = list(got?.mcpServers).map(normServer)
          const lacking = [...(skills.includes("word-count") ? [] : ["word-count"]), ...(servers.includes("demo-tools-info") ? [] : ["demo-tools-info"])]
          return { ok: Boolean(got) && !lacking.length, slow: got ? (servers.includes("slow-test") ? "loads" : "dropped") : "?", text: !got ? "fail (no JSON answer)" : lacking.length ? `fail (missing ${lacking.join(", ")})` : "ok" }
        })
        let b = "skipped"
        if (untrusted) {
          const rb = attempt((n) => {
            const before = readReports(untrusted).length
            log(`${r.name} B (try ${n})`, r.run(untrusted, SELF_CHECK_PROMPT, true))
            const found = readReports(untrusted).slice(before).filter((e) => e.harness === r.id)
            const reported = [...new Set(found.flatMap((e) => e.missing).map((x) => normServer(normSkill(x))))]
            const expected = VERIFY_GAPS[r.id] ?? []
            if (!found.length) return { ok: false, text: "fail (no report)" }
            return expected.every((x) => reported.includes(x)) ? { ok: true, text: `ok (reported ${reported.join(", ")})` } : { ok: false, text: `fail (reported ${reported.join(", ")}; expected ${expected.join(", ")})` }
          })
          b = rb.text + (rb.ok && rb.retried ? ", 2nd try" : "")
        }
        const expectedSlow = entries[r.versionId]?.slowMcp
        const slowText = ra.slow === "?" ? "?" : !expectedSlow ? `${ra.slow} (no expectation)` : ra.slow === expectedSlow ? `${ra.slow} (as expected)` : `CHANGED: now ${ra.slow}`
        results.push({ r, version: versions[r.versionId]?.installed ?? "?", verified: versions[r.versionId]?.verified, a: ra.text + (ra.ok && ra.retried ? ", 2nd try" : ""), b, slowObserved: ra.slow, slow: slowText })
      }
    } finally {
      slow.kill()
      if (dirs.length) yield* applyOps(state, home, untrustOps(home, kimiHome, dirs)).pipe(Effect.ignore)
      fs.rmSync(base, { recursive: true, force: true })
    }

    const pad = (x: string, n: number) => x.padEnd(n)
    yield* Console.log(`\nAnswers: ${logFile}\n\n${pad("Harness", 24)}${pad("Version", 10)}${pad("A: trusted", 30)}${pad("B: untrusted self-check", 34)}Slow MCP server (1 s per request)`)
    for (const x of results) yield* Console.log(`${pad(x.r.name, 24)}${pad(x.version, 10)}${pad(x.a, 30)}${pad(x.b, 34)}${x.slow}`)
    const passed = results.every((x) => x.a.startsWith("ok") && (quick || x.b.startsWith("ok")))
    if (!passed) {
      yield* Console.log("\nSome checks failed. Compare with the harness facts (docs/harnesses.md); do not record these versions.")
      return yield* new PlanRefused({ reason: "verify failed" })
    }
    if (!record) {
      const due = results.some((x) => x.verified !== x.version || x.slow.startsWith("CHANGED") || x.slow.includes("no expectation"))
      yield* Console.log(`\nAll checks passed.${due ? " Run with --record to save the tested versions and states as verified." : ""}`)
      return
    }
    const file = userRecordFile(state)
    let own: { entries: Array<Record<string, unknown> & { id: string }> } = { entries: [] }
    try {
      own = JSON.parse(fs.readFileSync(file, "utf8")) as typeof own
    } catch {
      own = { entries: [] }
    }
    const today = new Date().toISOString().slice(0, 10)
    for (const x of results) {
      const e = own.entries.find((y) => y.id === x.r.versionId) ?? (own.entries.push({ id: x.r.versionId }), own.entries.at(-1)!)
      if (x.version !== "?") Object.assign(e, { verified: x.version, verifiedOn: today })
      if (x.slowObserved !== "?") e.slowMcp = x.slowObserved
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(own, null, 2) + "\n")
    yield* Console.log(`\nAll checks passed. Recorded the tested versions and slow-server states in ${file} (${today}). Managers such as T3 are not covered.`)
  })
).pipe(Command.withDescription("Check the harness facts end to end with the demo toolbox (one model call per harness and scenario), or a project with --project"))
