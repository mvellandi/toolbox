// doctor, agent-skill and verify. verify runs against fake harness commands on PATH that answer
// like the real ones, so no model is called.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { verifiedHarnesses, write } from "./support/fixtures.ts"
import { TBX, tbx, tmpDir } from "./support/helpers.ts"

const DEMO = path.resolve(import.meta.dirname, "..", "demo")
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost" }

function machine(prefix: string) {
  const root = tmpDir(prefix)
  const project = path.join(root, "project"), home = path.join(root, "home"), bin = path.join(root, "bin")
  fs.mkdirSync(project)
  fs.mkdirSync(bin)
  execFileSync("git", ["init", "-q", project], { env: GIT_ENV })
  write(home, { ".codex/config.toml": "model = \"x\"\n" })
  const env = {
    HOME: home, KIMI_CODE_HOME: path.join(home, ".kimi-code"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`
  }
  return { root, project, home, bin, env }
}
const ok = (r: { status: number | null; stdout: string; stderr: string }, what: string) => {
  assert.equal(r.status, 0, `${what}: ${r.stderr}${r.stdout}`)
  return r.stdout
}

test("doctor: up to date after use; says what sync would change; trust, hook and git checks", () => {
  const m = machine("tbx-doctor-")
  verifiedHarnesses(m.env.XDG_STATE_HOME)
  ok(tbx(["use", "demo", "--project", m.project, "--store", DEMO], m.env), "use")
  const fine = ok(tbx(["doctor", "--project", m.project, "--store", DEMO], m.env), "doctor")
  assert.match(fine, /^ok {4}pin: toolbox demo\n/)
  assert.match(fine, /\nok {4}installed and up to date: demo\n/)
  assert.match(fine, /\nok {4}Claude Code: trusted /)
  assert.match(fine, /\nok {4}Codex: project trusted\n/)
  assert.match(fine, /\nok {4}generated files hidden from git\n/)
  assert.match(fine, /\nok {4}post-checkout hook installed/)
  assert.doesNotMatch(fine, /WARN/)

  fs.rmSync(path.join(m.project, ".claude/skills/demo-tools"), { recursive: true })
  fs.writeFileSync(path.join(m.project, ".agents/toolbox.md"), "edited\n")
  const stale = ok(tbx(["doctor", "--project", m.project, "--store", DEMO], m.env), "doctor")
  assert.match(stale, /\nWARN {2}out of date; `tbx sync` would change: Claude Code plugin demo-tools, \.agents\/toolbox\.md\n/)
  ok(tbx(["sync", "--project", m.project, "--store", DEMO], m.env), "sync")
  assert.match(ok(tbx(["doctor", "--project", m.project, "--store", DEMO], m.env), "doctor"), /installed and up to date/)

  const empty = tmpDir("tbx-doctor-empty-")
  assert.match(ok(tbx(["doctor", "--project", empty, "--store", DEMO], m.env), "doctor"), /^WARN {2}no pin \(\.agents\/toolbox\.json\)/)
})

test("agent-skill: installs copies of both skills for both skill folders, current on a second run; removes by name, only its own", () => {
  const m = machine("tbx-agent-skill-")
  const out = ok(tbx(["agent-skill", "install"], m.env), "install")
  assert.match(out, /Installed `toolbox` and `toolbox-curate`/)
  for (const base of [".agents/skills", ".claude/skills"]) {
    const state = fs.readFileSync(path.join(m.home, base, "toolbox/SKILL.md"), "utf8")
    assert.match(state, /^---\nname: toolbox\n/)
    assert.match(state, /Run `tbx status --json`/)
    const curate = fs.readFileSync(path.join(m.home, base, "toolbox-curate/SKILL.md"), "utf8")
    assert.match(curate, /^---\nname: toolbox-curate\n/)
    assert.match(curate, /`tbx collection list`/)
  }
  assert.match(ok(tbx(["agent-skill", "install"], m.env), "again"), /installed and current/)
  ok(tbx(["agent-skill", "remove", "toolbox-curate"], m.env), "remove one")
  assert.ok(!fs.existsSync(path.join(m.home, ".claude/skills/toolbox-curate")) && fs.existsSync(path.join(m.home, ".claude/skills/toolbox/SKILL.md")))
  assert.match(tbx(["agent-skill", "install", "nope"], m.env).stderr, /no such skill: nope; tbx has toolbox, toolbox-curate/)
  ok(tbx(["agent-skill", "remove"], m.env), "remove")
  assert.ok(!fs.existsSync(path.join(m.home, ".agents/skills/toolbox")) && !fs.existsSync(path.join(m.home, ".claude/skills/toolbox")))
  write(m.home, { ".claude/skills/toolbox/SKILL.md": "---\nname: other\n---\n" })
  assert.match(tbx(["agent-skill", "install"], m.env).stderr, /exists and is not the toolbox skill; move it away first/)
  assert.ok(!fs.existsSync(path.join(m.home, ".claude/skills/toolbox-curate")), "nothing is written when one target is foreign")
})

test("verify: both scenarios with fake harnesses; trust is removed afterwards; --record saves the versions", () => {
  const m = machine("tbx-verify-")
  // tbx on PATH, for the agents' `tbx report`.
  fs.writeFileSync(path.join(m.bin, "tbx"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(TBX)} "$@"\n`, { mode: 0o755 })
  // A fake Claude Code: lists what the project has; for the self-check, reports what the untrusted project lacks.
  fs.writeFileSync(path.join(m.bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs"), { execFileSync } = require("node:child_process")
const a = process.argv.slice(2)
if (a[0] === "--version") { console.log("2.1.332 (Claude Code)"); process.exit(0) }
const prompt = a[a.indexOf("-p") + 1]
const trusted = JSON.parse(fs.readFileSync(require("node:os").homedir() + "/.claude.json", "utf8")).projects?.[process.cwd()]
if (prompt.startsWith("Diagnostic")) {
  const mcp = JSON.parse(fs.readFileSync(".mcp.json", "utf8")).mcpServers
  console.log("Here: " + JSON.stringify({ skills: trusted ? ["demo-tools:word-count", "other"] : [], mcpServers: Object.keys(mcp).map((n) => "mcp__" + n.replace(/-/g, "_") + "__x"), nameOnly: [] }))
} else {
  execFileSync("tbx", ["report", "--harness", "claude", "--missing", "word-count"], { stdio: "ignore" })
  console.log("This repository is a throwaway project. (The toolbox skill word-count is missing.)")
}
`, { mode: 0o755 })
  const out = ok(tbx(["verify", "--harness", "claude"], m.env), "verify")
  assert.match(out, /Claude Code\s+2\.1\.332\s+ok\s+ok \(reported word-count\)\s+loads \(as expected\)/)
  assert.match(out, /All checks passed\.$/m)
  const cj = JSON.parse(fs.readFileSync(path.join(m.home, ".claude.json"), "utf8"))
  assert.deepEqual(Object.keys(cj.projects ?? {}), [], "trust for the throwaway projects is removed")
  assert.equal(fs.readFileSync(path.join(m.home, ".codex/config.toml"), "utf8").includes("projects."), false)
  assert.equal(fs.readdirSync(path.join(m.env.XDG_CACHE_HOME, "toolbox/verify")).filter((f) => !f.endsWith(".log")).length, 0, "throwaway projects removed")

  const recorded = ok(tbx(["verify", "--harness", "claude", "--quick", "--record"], m.env), "record")
  assert.match(recorded, /Recorded the tested versions/)
  const own = JSON.parse(fs.readFileSync(path.join(m.env.XDG_STATE_HOME, "toolbox/harnesses.json"), "utf8"))
  assert.equal(own.entries[0].id, "claude")
  assert.equal(own.entries[0].verified, "2.1.332")

  // A fake Codex whose sandbox protects .agents/, as Codex's does: its report lands in the fallback file.
  fs.writeFileSync(path.join(m.bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), { execFileSync } = require("node:child_process")
const a = process.argv.slice(2)
if (a[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0) }
const out = a[a.indexOf("-o") + 1], prompt = a[a.length - 1]
const home = require("node:os").homedir()
const trusted = fs.readFileSync(home + "/.codex/config.toml", "utf8").includes("[projects." + JSON.stringify(process.cwd()) + "]")
if (prompt.startsWith("Diagnostic")) {
  const servers = trusted ? [...fs.readFileSync(".codex/config.toml", "utf8").matchAll(/^\\[mcp_servers\\."?([\\w-]+)"?\\]/gm)].map((m) => m[1].replace(/-/g, "_")) : []
  fs.writeFileSync(out, JSON.stringify({ skills: ["word-count"], mcpServers: servers, nameOnly: [] }))
} else {
  fs.chmodSync(".agents", 0o555)
  try { execFileSync("tbx", ["report", "--harness", "codex", "--missing", "demo-tools-info"], { stdio: "ignore" }) } finally { fs.chmodSync(".agents", 0o755) }
  fs.writeFileSync(out, "A throwaway project. demo-tools-info is missing.")
}
`, { mode: 0o755 })
  assert.match(ok(tbx(["verify", "--harness", "codex"], m.env), "verify codex"), /Codex\s+0\.172\.0\s+ok\s+ok \(reported demo-tools-info\)/)

  // verify --project: the same fake harness in a real project.
  ok(tbx(["use", "demo", "--project", m.project, "--store", DEMO], m.env), "use")
  assert.match(ok(tbx(["verify", "--harness", "claude", "--project", m.project, "--store", DEMO], m.env), "project"), /ok {4}Claude Code: all 1 skills and 1 MCP servers present, all with descriptions \(other skills by name only: 0\)|ok {4}Claude Code: all 1 skills and 1 MCP servers present, all with descriptions\n/)
})
