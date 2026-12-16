import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { curationFixture, installed, reviewDefinition, reviewPath, snapshotTree, succeeded } from "./support/curation-journey.ts"
import { write } from "./support/fixtures.ts"
import { tbx, tmpDir } from "./support/helpers.ts"

function fixture(t: TestContext) {
  const root = tmpDir("tbx-curation-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  return curationFixture(root)
}

const design = [
  { name: "words", skills: ["edit", "voice"], servers: [] },
  { name: "shapes", skills: ["circle", "square"], servers: [] }
]
const noServers = { claude: [], codex: [], kimi: [] }

test("whole-plugin baseline: writing, design, and their union are exact on disk", (t) => {
  const f = fixture(t)
  const before = snapshotTree(f.collection)
  for (const [toolboxes, plugins] of [
    [["design"], design],
    [["design", "writing"], design],
    [["writing"], design.slice(0, 1)]
  ] as const) {
    succeeded(f.install(["use", ...toolboxes, "--complete"]), `use ${toolboxes.join(" + ")}`)
    assert.deepEqual(installed(f.project), { toolboxes, plugins, servers: { plugins: noServers, project: noServers }, leftOut: [] })
    const installedTree = snapshotTree(f.project)
    succeeded(f.install(["sync", "--complete"]), "sync")
    assert.deepEqual(snapshotTree(f.project), installedTree)
  }
  assert.deepEqual(snapshotTree(f.collection), before)
})

test("supplement preserves linked skills, installs an authored server and reports the unavailable part", (t) => {
  const f = fixture(t)
  succeeded(f.install(["use", "supplement"]), "use supplement")
  assert.deepEqual(installed(f.project), {
    toolboxes: ["supplement"],
    plugins: [
      { name: "linked", skills: ["fill", "outline"], servers: [] },
      { name: "extras", skills: ["grid"], servers: [] },
      { name: "geometry-server", skills: ["measure"], servers: ["geometry"] }
    ],
    servers: { plugins: { claude: ["geometry-server-geometry"], codex: ["geometry-server-geometry"], kimi: [] }, project: noServers },
    leftOut: [{ plugin: "extras", to: "skills/notes", source: "private-notes", access: "private", reason: "not in the source cache; run `tbx source fetch private-notes`" }]
  })
  const root = path.join(f.project, ".agents/plugins/linked/skills")
  assert.match(fs.readFileSync(path.join(root, "fill/SKILL.md"), "utf8"), /\]\(\.\.\/outline\/SKILL\.md\)/)
  assert.match(fs.readFileSync(path.join(root, "outline/SKILL.md"), "utf8"), /\]\(\.\.\/fill\/SKILL\.md\)/)
  const servers = JSON.parse(fs.readFileSync(path.join(f.project, ".mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> }
  assert.deepEqual(Object.keys(servers.mcpServers), ["geometry-server-geometry"])

  const before = snapshotTree(f.project)
  const result = f.install(["sync", "--complete"])
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /incomplete \(--complete\)[\s\S]*private-notes/)
  assert.deepEqual(snapshotTree(f.project), before)
})

test("rhyme is discoverable and unreviewed, and duplicate plugin ownership refuses an install", (t) => {
  const f = fixture(t)
  const before = snapshotTree(f.collection)
  const json = succeeded(f.run(["catalog", "rhyme", "--json"]), "catalog rhyme")
  const catalog = JSON.parse(json) as { rows: Array<{ id: string; parts: Array<{ path: string; depth: string; decision: string; taken: Array<string> }> }> }
  const rhyme = catalog.rows.find((row) => row.id === "wordsmith")?.parts.find((part) => part.path === "skills/rhyme")
  assert.deepEqual([rhyme?.depth, rhyme?.decision, rhyme?.taken], ["listed", "pending", []])
  succeeded(f.install(["use", "writing"]), "use writing")
  const project = snapshotTree(f.project)
  f.enableDuplicate()
  const result = tbx(["use", "design", "--project", f.project, "--offline", "--no-trust"], f.env)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /plugin shapes: .*collection and .*duplicate/)
  assert.deepEqual(snapshotTree(f.project), project)
  assert.deepEqual(snapshotTree(f.collection), before)
})

test("pre-selection CLI refuses an existing pin's selection and a switch to review without project writes", { skip: !process.env.TBX_PRE_SELECTION }, (t) => {
  const f = fixture(t)
  // Point this at the captured pre-change bundle once the working CLI can read selections.
  const old = process.env.TBX_PRE_SELECTION
  succeeded(f.install(["use", "design"], old), "pre-selection use design")
  const before = snapshotTree(f.project)
  const designFile = path.join(f.collection, "toolboxes/design.json")
  const designBytes = fs.readFileSync(designFile)
  write(f.collection, { "toolboxes/design.json": { ...reviewDefinition, name: "design" } })
  const refusesWithoutWrites = (args: Array<string>, file: string) => {
    const result = f.install(args, old)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, new RegExp(`toolboxes/${file}\\.json: Expected string\\s+at \\["plugins"\\]\\[0\\]`))
    assert.deepEqual(snapshotTree(f.project), before, args.join(" "))
  }
  refusesWithoutWrites(["sync"], "design")

  fs.writeFileSync(designFile, designBytes)
  write(f.collection, { [reviewPath]: reviewDefinition })
  refusesWithoutWrites(["use", "review"], "review")
})
