// The package model, in-process (no bundle, no child process): what a folder is, its problems,
// and the packages of a source tree.
import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import type { Folder } from "../src/acquisition/folder.ts"
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA } from "../src/packages/formats.ts"
import { discover, inspect, inspectSkill, linkedRootEntries } from "../src/packages/inspect.ts"
import { render } from "../src/packages/problem.ts"

const enc = new TextEncoder()
const folder = (files: Record<string, string | object>): Folder =>
  Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, v]) => ({ path, mode: "file" as const, data: enc.encode(typeof v === "string" ? v : JSON.stringify(v)) }))
const skill = (name: string, description = "Does a thing.") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`
const lines = (p: { problems: ReadonlyArray<Parameters<typeof render>[0]> }) => p.problems.map(render)

test("skill: valid; missing description; renamed folder; long description; no frontmatter; link outside", () => {
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": skill("tdd") }), "tdd")), [])
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": "---\nname: tdd\n---\n" }), "tdd")), ["error: SKILL.md: description: missing"])
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": skill("tdd") }), "test-first")), ["warning: SKILL.md: name tdd differs from the folder name test-first; the build sets it to the folder name"])
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": skill("tdd") }), "x", { nameMismatch: "error" })), ["error: SKILL.md: name tdd differs from the folder name x"])
  assert.match(lines(inspectSkill(folder({ "SKILL.md": skill("tdd", "x".repeat(1100)) }), "tdd"))[0]!, /^warning: SKILL\.md: description: 1100 characters, more than the 1024/)
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": "# no frontmatter\n" }), "tdd")), ["error: SKILL.md: no frontmatter (a `---` block with name and description)"])
  assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": skill("Bad_Name") }), "Bad_Name")), ["error: SKILL.md: name: 1 to 64 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit"])
  const linked: Folder = [...folder({ "SKILL.md": skill("tdd") }), { path: "out", mode: "link", data: enc.encode("../../etc") }]
  assert.deepEqual(lines(inspectSkill(linked, "tdd")), ["error: out: link outside the skill folder"])
})

test("Agent Plugin: manifest, skills, mcp.json and their problems", () => {
  const ok = inspect(folder({
    "plugin.json": { $schema: AGENT_PLUGIN_SCHEMA, name: "mp", version: "0.1.0", license: "MIT" },
    "mcp.json": { $schema: AGENT_MCP_SCHEMA, mcpServers: { info: { command: "node" } } },
    "scripts/run.mjs": "",
    "skills/a/SKILL.md": skill("a"),
    "skills/b/SKILL.md": skill("b")
  }), { built: true })
  assert.equal(ok._tag, "AgentPlugin")
  if (ok._tag !== "AgentPlugin") return
  assert.deepEqual(ok.problems, [])
  assert.deepEqual(ok.skills.map((s) => s.name), ["a", "b"])
  assert.deepEqual(ok.entries, ["mcp.json", "scripts", "skills"])
  assert.deepEqual(ok.mcpServers, ["info"])

  const bad = inspect(folder({
    "plugin.json": { $schema: "x", name: "MP", private: true },
    "mcp.json": { mcpServers: {}, extra: 1 },
    "skills/a/SKILL.md": skill("other"),
    "skills/c/README.md": "no skill"
  }), { built: true })
  assert.deepEqual(lines(bad), [
    `error: plugin.json: $schema: Expected "${AGENT_PLUGIN_SCHEMA}"`,
    "error: plugin.json: name: 1 to 64 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit",
    "warning: plugin.json: field private is not in Agent Plugins 1.0 and is ignored",
    "warning: skills/c: no SKILL.md: not a skill",
    "error: skills/a/SKILL.md: name other differs from the folder name a",
    "error: mcp.json: extra: not allowed here",
    "error: mcp.json: $schema: missing"
  ])
})

test("harness plugin: skills, the folders they link to and license files travel; the rest is harness-only", () => {
  const p = inspect(folder({
    ".claude-plugin/plugin.json": { name: "ce", version: "2.0.0", description: "Compound engineering." },
    ".codex-plugin/plugin.json": { name: "ce-codex" },
    "LICENSE": "MIT",
    "commands/plan.md": "",
    "hooks/hooks.json": "{}",
    "references/flow.md": "",
    "scripts/x.sh": "",
    "skills/a/SKILL.md": `${skill("a")}See [flow](../../references/flow.md).\n`,
    "skills/b/SKILL.md": `${skill("b")}Run \`\${CLAUDE_PLUGIN_ROOT}/scripts/x.sh\`.\n`
  }))
  assert.equal(p._tag, "HarnessPlugin")
  if (p._tag !== "HarnessPlugin") return
  assert.deepEqual(p.harnesses, ["Claude Code", "Codex"])
  assert.equal(p.manifest.name, "ce")
  assert.deepEqual(p.skills.map((s) => s.name), ["a", "b"])
  assert.deepEqual(p.portable, ["LICENSE", "references", "scripts"])
  assert.deepEqual(p.harnessOnly, [".claude-plugin", ".codex-plugin", "commands", "hooks"])
  assert.deepEqual(p.problems, [])
  // A link that does not reach the root (one `../` from skills/a/) names a sibling skill, not a root folder.
  assert.deepEqual(linkedRootEntries(folder({ "references/x.md": "", "skills/a/SKILL.md": "../references/x.md" })), [])
})

test("a plugin.json without the Agent Plugins $schema is a harness manifest; a manifest's skills list wins", () => {
  const p = inspect(folder({
    "plugin.json": { name: "ce", description: "CE." },
    ".claude-plugin/plugin.json": { name: "ce", skills: ["./skills/eng/tdd", "./extra"] },
    "skills/eng/tdd/SKILL.md": skill("tdd"),
    "skills/eng/wip/SKILL.md": skill("wip"),
    "extra/one/SKILL.md": skill("one")
  }))
  assert.equal(p._tag, "HarnessPlugin")
  if (p._tag !== "HarnessPlugin") return
  assert.deepEqual(p.harnesses, ["Claude Code", "plugin.json"])
  assert.deepEqual(p.skills.map((s) => [s.name, s.path]), [["one", "extra/one"], ["tdd", "skills/eng/tdd"]])
  assert.deepEqual(p.harnessOnly, [".claude-plugin", "plugin.json"])
  assert.equal(inspect(folder({ "plugin.json": { name: "x" } }), { built: true })._tag, "AgentPlugin")
})

test("a plain folder is neither", () => {
  assert.deepEqual(inspect(folder({ "README.md": "" })), { _tag: "Folder", problems: [] })
})

test("discover: plugins of each kind with their skills, standalone skills, marketplaces", () => {
  const d = discover([
    ".claude-plugin/marketplace.json",
    "plugins/mp/plugin.json", "plugins/mp/skills/a/SKILL.md", "plugins/mp/skills/a/refs/SKILL.md",
    "tools/ce/.claude-plugin/plugin.json", "tools/ce/.cursor-plugin/plugin.json", "tools/ce/skills/x/SKILL.md",
    "skills/loose/SKILL.md"
  ])
  assert.deepEqual(discover(["tools/ce/.claude-plugin/plugin.json", "tools/ce/skills/x/SKILL.md", "tools/ce/skills/group/y/SKILL.md"]).plugins[0]!.skills, ["tools/ce/skills/group/y", "tools/ce/skills/x"])
  assert.deepEqual(d.plugins, [
    { path: "plugins/mp", manifests: ["plugin.json"], skills: ["plugins/mp/skills/a"] },
    { path: "tools/ce", manifests: ["Claude Code", "Cursor"], skills: ["tools/ce/skills/x"] }
  ])
  assert.deepEqual(d.skills, ["skills/loose"])
  // A SKILL.md at the root makes the whole tree one skill; the others are inside it.
  assert.deepEqual(discover(["SKILL.md", "skills/x/SKILL.md"]).skills, [""])
  assert.deepEqual(discover(["skills/loose/SKILL.md", "a/SKILL.md", "a/refs/SKILL.md"]).skills, ["a", "skills/loose"])
  assert.deepEqual(d.marketplaces, [".claude-plugin/marketplace.json"])
})

test("the skills tbx installs (agent-skills/) pass the package check, with descriptions under the limit", () => {
  for (const name of ["toolbox", "toolbox-curate"]) {
    const text = fs.readFileSync(new URL(`../agent-skills/${name}/SKILL.md`, import.meta.url), "utf8")
    assert.deepEqual(lines(inspectSkill(folder({ "SKILL.md": text }), name, { nameMismatch: "error" })), [], name)
  }
})
