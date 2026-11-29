// Black-box tests: the bundled CLI runs as a subprocess against throwaway projects.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const TBX = path.resolve(import.meta.dirname, "..", "dist", "tbx.mjs")
const run = (bin: string, args: Array<string>) => {
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

function project(files: Record<string, unknown>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tbx-test-")))
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2))
  }
  return dir
}

const harness = (mcp: Partial<Record<"claude" | "codex" | "kimi", Array<string>>> = {}) => ({ claude: [], codex: [], kimi: [], ...mcp })
const receipt = (r: { toolboxes: Array<string>; plugins: Array<unknown>; servers?: Record<string, unknown>; plugins_mcp?: object; project_mcp?: object; skipped?: Array<string> }) => ({
  format: 1,
  installedAt: "2026-11-27T10:00:00.000Z",
  toolboxes: r.toolboxes,
  plugins: r.plugins,
  servers: r.servers ?? {},
  owned: { paths: [".agents/plugins/p1", ".agents/skills/p1"], createdFiles: [], createdDirs: [".agents"], mcp: { plugins: harness(r.plugins_mcp), project: harness(r.project_mcp) } },
  skipped: r.skipped ?? []
})

const fixtures = {
  empty: {},
  single: {
    ".agents/toolbox.json": { toolbox: "box" },
    ".agents/toolbox.receipt.json": receipt({ toolboxes: ["box"], plugins: [{ name: "p1", version: "0.1.0", skills: ["alpha", "beta"], servers: [] }] })
  },
  several: {
    ".agents/toolbox.json": { toolboxes: ["one", "two"], mcp: ["context7", "chrome"] },
    ".agents/toolbox.receipt.json": receipt({
      toolboxes: ["one"],
      plugins: [
        { name: "p1", version: "0.1.0", skills: ["alpha"], servers: [] },
        { name: "demo-tools", version: "0.2.0", skills: ["word-count"], servers: ["info"] }
      ],
      servers: { context7: { pending: ["CONTEXT7_API_KEY"] }, chrome: {} },
      plugins_mcp: { claude: ["demo-tools-info"], kimi: ["demo-tools-info"] },
      project_mcp: { claude: ["chrome"], codex: ["chrome"] },
      skipped: ["codex demo-tools-info: exists at user level", "kimi chrome: no http transport"]
    })
  }
}

test("status: no toolbox", () => {
  const dir = project(fixtures.empty)
  const r = run(TBX, ["status", "--project", dir])
  assert.equal(r.status, 0)
  assert.equal(r.stdout, "No toolbox is active.\n")
  assert.deepEqual(JSON.parse(run(TBX, ["status", "--project", dir, "--json"]).stdout), {
    project: dir, pin: null, installed: null, projectServers: [], leftOut: [], notInstalled: [], needsReview: [], matchesPin: true
  })
})

test("status: one toolbox, text and JSON", () => {
  const dir = project(fixtures.single)
  assert.equal(run(TBX, ["status", "--project", dir]).stdout, [
    "Toolbox: box (installed 2026-11-27T10:00:00.000Z)",
    "  plugin p1@0.1.0",
    "    skill      alpha",
    "    skill      beta",
    ""
  ].join("\n"))
  const data = JSON.parse(run(TBX, ["status", "--project", dir, "--json"]).stdout)
  assert.deepEqual(data.pin, { toolboxes: ["box"], mcp: [] })
  assert.deepEqual(data.installed.toolboxes, ["box"])
  assert.equal(data.matchesPin, true)
})

test("status: several toolboxes, plugin and project MCP servers, skipped and pending entries", () => {
  const dir = project(fixtures.several)
  assert.equal(run(TBX, ["status", "--project", dir]).stdout, [
    "Toolbox: one (installed 2026-11-27T10:00:00.000Z)",
    "  plugin p1@0.1.0",
    "    skill      alpha",
    "  plugin demo-tools@0.2.0",
    "    skill      word-count",
    "    MCP server info (as demo-tools-info)",
    "  not written: codex demo-tools-info: exists at user level",
    "Project MCP servers:",
    "  context7\tpending: set CONTEXT7_API_KEY, then `tbx sync`",
    "  chrome\tclaude, codex",
    "  not written: kimi chrome: no http transport",
    ""
  ].join("\n"))
  const data = JSON.parse(run(TBX, ["status", "--project", dir, "--json"]).stdout)
  assert.equal(data.matchesPin, false, "pin names one + two, one is installed")
  assert.deepEqual(data.projectServers, [{ id: "context7", pending: ["CONTEXT7_API_KEY"] }, { id: "chrome", pending: null }])
})

test("status: a malformed receipt is an error that names the file, not an empty state", () => {
  const dir = project({ ".agents/toolbox.receipt.json": "{ not json" })
  const r = run(TBX, ["status", "--project", dir])
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /\.agents\/toolbox\.receipt\.json: /)
  const shape = project({ ".agents/toolbox.receipt.json": { format: 1, toolboxes: ["box"] } })
  assert.match(run(TBX, ["status", "--project", shape]).stderr + run(TBX, ["status", "--project", shape]).stdout, /\.agents\/toolbox\.receipt\.json: .*installedAt/s)
})

test("status: a missing project folder is an error", () => {
  const r = run(TBX, ["status", "--project", path.join(os.tmpdir(), "tbx-no-such-folder")])
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /project directory does not exist/)
})

test("the bundle runs on its own, without node_modules", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tbx-alone-")))
  fs.copyFileSync(TBX, path.join(dir, "tbx.mjs"))
  const r = spawnSync(process.execPath, [path.join(dir, "tbx.mjs"), "status", "--project", dir], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, "No toolbox is active.\n")
})
