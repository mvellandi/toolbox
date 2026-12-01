import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { approveAll, git, upstreamRepo, write } from "../test/fixtures.ts"
import { approved, serverInput, sourceEntry } from "../test/helpers.ts"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tbx-ux-"))
const repo = path.resolve(import.meta.dirname, "..")
const cli = path.join(repo, "dist/tbx.mjs")
try {
  const { up } = upstreamRepo(root)
  const coll = path.join(root, "collection"), home = path.join(root, "home"), bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho '{"dist-tags":{"latest":"1.1.0"},"time":{"1.1.0":"2026-11-20T00:00:00.000Z"}}'\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, "cache"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_STATE_HOME: path.join(home, "state"), TOOLBOX_COLLECTION: coll, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TERM: "xterm-256color", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" }
  const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args, "--store", coll], { env, encoding: "utf8", stdio: "pipe" })
  execFileSync(process.execPath, [cli, "collection", "init", "--dir", coll], { env, stdio: "pipe" })
  const server = { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] }
  write(coll, {
    "sources.json": { sources: { up: { url: `file://${up}`, license: "MIT" } } },
    "servers/tool.json": { name: "tool", description: "A pinned server.", server },
    "catalog/tool/entry.json": { id: "tool", title: "Tool", kind: "mcp-server", locator: { npm: "@example/tool" }, install: "project", categories: ["test"], listed: { date: "2026-11-01" }, parts: { server: approved(serverInput({ server }), undefined) } }
  })
  approveAll(coll, "up", up)
  run(["import", "up", "skills/tdd", "--into", "p1"])
  run(["import", "up", "skills/helper", "--into", "p2"])
  write(up, { "skills/helper/README.md": "plain, revised\n", "skills/tdd/new.sh": "echo new\n" })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v2"])
  run(["update"])
  const pending = path.join(root, "pending.json")
  fs.writeFileSync(pending, run(["outdated", "--json"]))
  const out = path.join(repo, "ux/.generated")
  fs.mkdirSync(out, { recursive: true })
  const scenarios = [
    { id: "upgrade", title: "Upgrade preview", command: "tbx upgrade --preview", args: [cli, "upgrade", "--preview"] },
    { id: "review", title: "OpenTUI review prototype", command: "Inspect updates · OpenTUI prototype", args: ["--experimental-ffi", "--disable-warning=ExperimentalWarning", path.join(repo, "ux/review.mjs"), pending] },
    { id: "update", title: "Update with a failed source", command: "tbx update", args: [cli, "update"] }
  ]
  const recordings = []
  for (const scenario of scenarios) {
    if (scenario.id === "update") write(coll, { "catalog/missing/entry.json": sourceEntry("missing", { git: "file:///nonexistent-tbx-ux-fixture.git" }) })
    for (const cols of [100, 60]) {
      const file = `${scenario.id}-${cols}.cast`
      const result = spawnSync("python3", [path.join(repo, "ux/capture.py"), String(cols), scenario.id, process.execPath, ...scenario.args], { cwd: root, env, encoding: "utf8", timeout: 25000 })
      if (result.error || result.status !== 0) throw new Error(`capture failed: ${result.error ?? result.stderr}\n${result.stdout?.slice(-1500)}`)
      fs.writeFileSync(path.join(out, file), result.stdout)
      recordings.push({ file, scenario: scenario.id, cols, command: scenario.command, title: `${scenario.title} · ${cols} columns` })
    }
  }
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim() !== ""
  const conditions = [
    ...(Number(process.env.UX_STARTUP_DELAY) > 0 ? [`each command starts ${process.env.UX_STARTUP_DELAY} s late`] : []),
    ...(process.env.UX_REVIEW_KEYS ? [`review keys: ${process.env.UX_REVIEW_KEYS}`] : [])
  ]
  const capture = { capturedAt: new Date().toISOString(), commit: dirty ? `${head} with uncommitted changes` : head, conditions, recordings }
  fs.writeFileSync(path.join(out, "recordings.json"), JSON.stringify(capture))
  console.log(`Captured ${recordings.length} terminal sessions.`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
