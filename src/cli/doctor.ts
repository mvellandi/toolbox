// `tbx doctor`: what is wrong in a project, read-only. The main check plans a sync against the
// pin: if the plan would change anything, the project is out of date, and the plan says what.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Config, Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { describe } from "../curation/build.ts"
import { frontmatter } from "../store/frontmatter.ts"
import { detectHarnesses, versionChecks } from "../harness/detect.ts"
import { inspectJournal, wouldChange } from "../installation/journal.ts"
import { toolboxList } from "../installation/pin.ts"
import type { Environment } from "../installation/plan.ts"
import { childRepos, gitCommonDir, kimiTrustFile, mainCheckout, plan, resolveInstallSelection, runningAgents, selectedInstall } from "../installation/plan.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import { emptyHarness } from "../installation/receipt.ts"
import type { Receipt } from "../installation/receipt.ts"
import { MARK_BEGIN, REPORTS, REPORTS_FALLBACK } from "../installation/texts.ts"
import { json, project, store, withCollection } from "./shared.ts"

const DESCRIPTION_BUDGET_WARN = 10000


export const doctor = Command.make(
  "doctor",
  { project, store, json },
  Effect.fn("doctor")(function*({ project: projectArg, json: asJson }) {
    const report: Array<{ readonly status: "ok" | "warn" | "info"; readonly message: string }> = []
    const ok = (message: string) => report.push({ status: "ok", message })
    const warn = (message: string) => report.push({ status: "warn", message })
    const info = (message: string) => report.push({ status: "info", message })
    const print = () => Console.log(asJson ? JSON.stringify(report, null, 2) : report.map((r) => `${({ ok: "ok   ", warn: "WARN ", info: "info " })[r.status]} ${r.message}`).join("\n"))
    const dir = path.resolve(projectArg)
    if (!fs.existsSync(dir)) {
      warn(`no folder ${dir}`)
      return yield* print()
    }
    const projectDir = fs.realpathSync(dir)
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
    const kimiHome = Option.getOrElse(yield* Config.option(Config.String("KIMI_CODE_HOME")), () => path.join(home, ".kimi-code"))
    const state = yield* stateDir
    const files = yield* readProjectFiles(projectDir)
    const pin = Option.getOrUndefined(files.pin)
    const current: Receipt | undefined = Option.getOrUndefined(files.receipt)

    const journal = inspectJournal(state, projectDir)
    if (journal && !journal.running) warn("an interrupted tbx run left a journal; the next tbx command that writes finishes or undoes it (`tbx recover` shows it)")

    if (!pin) warn("no pin (.agents/toolbox.json); run `tbx use <toolbox>` or `tbx mcp add <id>`")
    else ok(`pin: ${[toolboxList(pin).length ? `toolbox ${toolboxList(pin).join(" + ")}` : "", pin.mcp?.length ? `mcp ${pin.mcp.join(", ")}` : ""].filter(Boolean).join("; ")}`)

    // In sync: what would `tbx sync` change?
    if (pin) {
      const env: Environment = { home, kimiHome, script: fs.realpathSync(process.argv[1] ?? "tbx"), node: process.execPath }
      const receipt = current ?? { format: 1, installedAt: "", toolboxes: [], plugins: [], servers: {}, owned: { paths: [], createdFiles: [], createdDirs: [], mcp: { plugins: emptyHarness, project: emptyHarness } }, skipped: [] }
      const want = { toolboxes: toolboxList(pin), servers: pin.mcp ?? [], pin }
      const p = yield* Effect.gen(function*() {
        const selection = yield* resolveInstallSelection(want)
        const prepared = selection.fixed ? yield* selectedInstall(selection, { fetch: false, build: false }) : {}
        return yield* plan(projectDir, want, { env, current: receipt, agentsMd: true, trust: true, force: true, selection, ...prepared })
      }).pipe(Effect.map((x) => ({ ok: true as const, ...x })), Effect.catch((e) => Effect.succeed({ ok: false as const, reason: describe(e) })))
      if (!p.ok) warn(`cannot plan a sync: ${p.reason}`)
      else {
        const pending = p.ops.filter((o) => o.label !== "receipt" && wouldChange(o)).map((o) => o.label)
        if (!p.changed) ok(`installed and up to date: ${toolboxList(pin).join(" + ") || "project servers only"}`)
        else warn(`out of date; \`tbx sync\` would change: ${pending.length ? [...new Set(pending)].join(", ") : "the receipt"}`)
        for (const [id, vars] of Object.entries(p.pending)) warn(`MCP server ${id} is not installed: set ${vars.join(", ")}, then run \`tbx sync\``)
        for (const s of p.skipped) info(`not written: ${s}`)
      }
    }
    if (current?.plugins.length) {
      const lengths = current.plugins.flatMap((p) => p.skills.map((skill) => {
        try {
          const fm = frontmatter(fs.readFileSync(path.join(projectDir, ".agents/plugins", p.name, "skills", skill, "SKILL.md"), "utf8"))
          return fm["disable-model-invocation"] === "true" ? 0 : (fm.description ?? "").length
        } catch { return undefined }
      }))
      const chars = lengths.reduce<number>((total, size) => total + (size ?? 0), 0)
      if (lengths.includes(undefined)) warn("skill descriptions: unknown (installed files are missing or unreadable)")
      else if (chars > DESCRIPTION_BUDGET_WARN) warn(`skill descriptions of this toolbox: ${chars} characters. Claude Code shows descriptions only within a shared budget (about 16,000 characters with user and account skills); skills past it show only their name. Shorten descriptions in the plugins' recipes.`)
      else ok(`skill descriptions: ${chars} characters (warning above ${DESCRIPTION_BUDGET_WARN})`)
    }

    // Reports from agents (tbx report), newest first, last 14 days.
    const since = Date.now() - 14 * 864e5
    const reports = [REPORTS, REPORTS_FALLBACK].flatMap((rel) => {
      try {
        return fs.readFileSync(path.join(projectDir, rel), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { at: string; harness: string; manager?: string; folder: string; missing: Array<string> })
      } catch {
        return []
      }
    }).filter((e) => Date.parse(e.at) >= since).reverse()
    for (const e of reports.slice(0, 8)) warn(`agent report ${e.at.slice(0, 16).replace("T", " ")}: ${e.harness}${e.manager ? ` in ${e.manager}` : ""}${e.folder !== projectDir ? ` (${e.folder})` : ""} missing ${e.missing.join(", ")}`)
    if (reports.length) info("after fixing, clear the reports: `tbx report --clear`")

    // Harnesses on this machine, and the versions the harness facts were verified with.
    const found = detectHarnesses(home)
    const adapted = found.filter((h) => h.adapter).map((h) => h.name)
    if (adapted.length) ok(`harnesses with adapters: ${adapted.join(", ")}`)
    for (const h of found.filter((x) => !x.adapter)) info(`${h.name} found: no tbx adapter (no MCP servers or trust${"note" in h ? `; ${h.note}` : ""})`)
    for (const v of versionChecks(state, home)) {
      if (v.cmp === 0) ok(`${v.name} ${v.installed} (verified)`)
      else if (v.cmp > 0) warn(`${v.name} ${v.installed} is newer than the verified ${v.verified}; harness facts may have changed (\`tbx verify\` checks them)`)
      else info(`${v.name} ${v.installed} is older than the verified ${v.verified}`)
    }

    // Trust: Claude Code (project plugins), Codex (.codex/config.toml), Kimi Code (project servers).
    if (pin) {
      const root = mainCheckout(projectDir)
      try {
        const cj = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }
        ;[projectDir, root].some((x) => cj.projects?.[x]?.hasTrustDialogAccepted) ? ok(`Claude Code: trusted (${root})`) : warn("Claude Code: not trusted; run `tbx sync` (or `tbx trust`)")
      } catch {
        warn("Claude Code: could not read ~/.claude.json")
      }
      try {
        const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8")
        const roots = [...toml.matchAll(/^\[projects\."([^"]+)"\]\s*\n(?:[^[]*?)trust_level\s*=\s*"trusted"/gm)].map((m) => m[1]!)
        const within = (r: string, p: string) => !path.relative(r, p).startsWith("..")
        if (roots.some((r) => within(r, projectDir))) ok("Codex: project trusted")
        else if (roots.some((r) => within(r, root))) ok(`Codex: main checkout trusted (${root}); inheritance by worktrees is not documented`)
        else warn("Codex: project not trusted; run `tbx sync` (or `tbx trust`)")
      } catch {
        warn("Codex: could not read ~/.codex/config.toml")
      }
      if (fs.existsSync(kimiHome) && current) fs.existsSync(kimiTrustFile(kimiHome, projectDir)) ? ok("Kimi Code: trusted") : warn("Kimi Code: not trusted; run `tbx sync` (project MCP servers stay off until then)")
    }

    // Git: generated files hidden, and the post-checkout hook in place.
    if (current && gitCommonDir(projectDir)) {
      const paths = [".agents/toolbox.receipt.json", ...current.owned.paths, ...current.owned.createdFiles].filter((p) => fs.existsSync(path.join(projectDir, p)))
      let out = ""
      try {
        out = paths.length ? execFileSync("git", ["status", "--porcelain", "--", ...paths], { cwd: projectDir, encoding: "utf8" }) : ""
      } catch {
        out = ""
      }
      out.trim() ? warn(`generated files visible to git:\n${out.trimEnd()}`) : ok("generated files hidden from git")
    }
    if (pin) {
      for (const repo of gitCommonDir(projectDir) ? [projectDir] : childRepos(projectDir)) {
        let hook: string | undefined
        try {
          hook = path.resolve(repo, execFileSync("git", ["rev-parse", "--git-path", "hooks/post-checkout"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim())
        } catch {
          hook = undefined
        }
        if (!hook) continue
        const label = repo === projectDir ? "" : ` in ${path.relative(projectDir, repo)}`
        const text = fs.existsSync(hook) ? fs.readFileSync(hook, "utf8") : undefined
        if (text?.includes(MARK_BEGIN)) ok(`post-checkout hook installed${label}`)
        else if (text !== undefined) warn(`post-checkout hook ${hook} is not managed by tbx; run \`tbx sync\` in each new worktree`)
        else warn(`post-checkout hook missing${label}; run \`tbx sync\``)
      }
    }

    const hits = runningAgents(projectDir)
    if (hits.length) info(`agent processes running here: ${hits.join(", ")}`)
    yield* print()
  }, withCollection)
).pipe(Command.withDescription("Check a project: install up to date with the pin, trust, git, harness versions, agent reports (changes nothing)"))
