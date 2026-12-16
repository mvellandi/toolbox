import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { curationFixture, installed, reviewDefinition, reviewPath, snapshotTree, succeeded } from "./support/curation-journey.ts"
import { git, PLUGIN_SCHEMA, write } from "./support/fixtures.ts"
import { tbx, tmpDir } from "./support/helpers.ts"

const fixture = (t: TestContext) => {
  const root = tmpDir("tbx-selection-cli-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const f = curationFixture(root)
  write(f.collection, { [reviewPath]: reviewDefinition })
  const project = ["--project", f.project]
  return { ...f, root, projectArgs: project, use: (...names: Array<string>) => f.install(["use", ...names]),
    configured: (...args: Array<string>) => tbx(args, f.env) }
}
const only = (plugin: string, ...skills: Array<string>) => ({ plugin, only: skills.map((skill) => `skills/${skill}`) })
const box = (name: string, ...plugins: Array<string | ReturnType<typeof only>>) => ({ name, plugins })
const skills = (project: string) => installed(project).plugins.flatMap((p) => p.skills)

test("review installs its fixed skills, unions with writing, and keeps its pin across sync and recovery", (t) => {
  const f = fixture(t)
  const list = () => JSON.parse(succeeded(f.run(["list", "--json"]), "list")).toolboxes.find((r: { name: string }) => r.name === "review")
  const collection = snapshotTree(f.collection)
  assert.equal(list().descriptionChars, null, "uncached projections have unknown size")
  succeeded(f.use("review", "--complete"), "install the fixed selection offline")
  assert.deepEqual(skills(f.project), ["edit", "circle"])
  assert.deepEqual(installed(f.project).leftOut, [])
  const selected = JSON.parse(succeeded(f.run(["skills", "--toolbox", "review", "--json"]), "skills"))
  assert.deepEqual(selected.plugins.flatMap((p: { skills: Array<{ name: string }> }) => p.skills.map((s) => s.name)), ["edit", "circle"])
  assert.deepEqual(list().plugins.map((p: { only: unknown }) => p.only), [["skills/edit"], ["skills/circle"]])
  const doctor = succeeded(f.run(["doctor", ...f.projectArgs]), "doctor")
  assert.match(doctor, new RegExp(`skill descriptions: ${list().descriptionChars} characters`))
  assert.doesNotMatch(doctor, /cannot plan a sync/)
  const review = snapshotTree(f.project)
  succeeded(f.install(["sync", "--complete"]), "sync the review toolbox")
  assert.deepEqual(snapshotTree(f.project), review)
  assert.match(succeeded(f.use("review", "writing"), "combine with writing"), /words\/skills\/voice: review leaves it out; writing includes it/)
  assert.deepEqual(skills(f.project), ["edit", "voice", "circle"])
  const combined = snapshotTree(f.project)
  const interrupted = tbx(["use", "review", ...f.projectArgs, "--store", f.collection, "--offline", "--no-trust"], { ...f.env, TBX_FAULT_AT: "2" })
  assert.equal(interrupted.status, 70, interrupted.stderr)
  succeeded(f.configured("recover", "--undo", ...f.projectArgs), "undo the interrupted switch")
  assert.deepEqual(snapshotTree(f.project), combined)
  const pin = path.join(f.project, ".agents/toolbox.json")
  const pinBytes = '{\n  "toolbox": "review",\n  "agentsMd": false\n}\n'
  fs.writeFileSync(pin, pinBytes)
  succeeded(f.install(["sync", "--complete"]), "sync a hand-authored compatible pin")
  assert.deepEqual(skills(f.project), ["edit", "circle"])
  assert.equal(fs.readFileSync(pin, "utf8"), pinBytes)
  assert.deepEqual(snapshotTree(f.collection), collection)
})

test("complete omits exclusions, but refuses selected inaccessible parts before changing a project", (t) => {
  const f = fixture(t)
  write(f.collection, {
    "toolboxes/grid.json": box("grid", only("extras", "grid")),
    "toolboxes/notes.json": box("notes", only("extras", "notes")),
    "toolboxes/both.json": box("both", only("extras", "notes", "grid"))
  })
  const result = succeeded(f.use("grid", "--complete"), "excluded private part")
  assert.doesNotMatch(result, /private-notes|left out/)
  assert.deepEqual(skills(f.project), ["grid"])
  const before = snapshotTree(f.project)
  const blocked = f.use("both", "--complete")
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.match(blocked.stderr, /incomplete \(--complete\)[\s\S]*private-notes/)
  assert.deepEqual(snapshotTree(f.project), before)
  succeeded(f.use("both"), "install what is available")
  assert.deepEqual(skills(f.project), ["grid"])
  assert.deepEqual(installed(f.project).leftOut.map((p) => p.to), ["skills/notes"])
  succeeded(f.use("notes"), "no selected parts available")
  assert.equal(fs.existsSync(path.join(f.project, ".agents/plugins")), false)
  const receipt = JSON.parse(fs.readFileSync(path.join(f.project, ".agents/toolbox.receipt.json"), "utf8"))
  assert.deepEqual(receipt.plugins, [])
  assert.deepEqual(receipt.leftOut.map((p: { to: string }) => p.to), ["skills/notes"])
})

test("selected skills keep recipe order in readers and receipts after an offline install", (t) => {
  const f = fixture(t)
  write(f.collection, { "toolboxes/order.json": box("order", only("linked", "fill", "outline")) })
  assert.match(f.run(["skills", "--toolbox", "order"]).stderr, /not built for this selection: linked; run `tbx use order`/)
  assert.match(succeeded(f.run(["list"]), "list before building"), /unknown size \(not built: linked; `tbx use order`\)/)
  succeeded(f.use("order"), "use order")
  assert.deepEqual(skills(f.project), ["outline", "fill"])
  const json = succeeded(f.run(["skills", "--toolbox", "order", "--json"]), "skills after building")
  assert.deepEqual(JSON.parse(json).plugins[0].skills.map((s: { name: string }) => s.name), ["outline", "fill"])
})

test("invalid entries and ambiguous owners refuse before replacing a working install", (t) => {
  const f = fixture(t)
  succeeded(f.use("review"), "install review")
  const before = snapshotTree(f.project)
  for (const [plugins, message] of [
    [[only("words")], /empty/],
    [[only("words", "ghost")], /has no skills\/ghost/],
    [[only("words", "edit", "edit")], /listed twice/],
    [[only("words", "edit"), "words"], /already listed/],
    [[{ ...only("words", "edit"), extra: true }], /extra/],
    [[only("geometry-server", "measure")], /cannot be split/]
  ] as const) {
    write(f.collection, { "toolboxes/invalid.json": { name: "invalid", plugins } })
    const refused = f.use("invalid")
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, message)
    assert.deepEqual(snapshotTree(f.project), before)
  }
  f.enableDuplicate()
  const refused = f.configured("sync", ...f.projectArgs, "--offline", "--no-trust")
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /plugin shapes: .*collection and .*duplicate/)
  assert.deepEqual(snapshotTree(f.project), before)
})

test("fresh and cached links to excluded skills are refused with the dependency and fixes", (t) => {
  const f = fixture(t)
  const linked = JSON.parse(fs.readFileSync(path.join(f.collection, "plugins/linked/recipe.json"), "utf8"))
  write(f.collection, {
    "plugins/cross/plugin.json": { $schema: PLUGIN_SCHEMA, name: "cross", version: "0.1.0" },
    "plugins/cross/recipe.json": { parts: [{ ...linked.parts[0], to: "skills/stroke" }] },
    "toolboxes/warm.json": box("warm", "cross", "linked"),
    "toolboxes/cut.json": box("cut", "cross", only("linked", "outline"))
  })
  for (const warm of [false, true]) {
    if (warm) succeeded(f.use("warm"), "warm cross-plugin link cache")
    const before = snapshotTree(f.project)
    const r = f.use("cut")
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /cross\/skills\/stroke\/SKILL.md links to linked\/fill.*add linked\/skills\/fill/)
    assert.match(r.stderr, /linked\/skills\/outline\/SKILL.md links to linked\/fill/)
    assert.deepEqual(snapshotTree(f.project), before)
  }
  assert.match(f.run(["check"]).stdout, /toolboxes\/cut\.json: cross\/skills\/stroke\/SKILL.md links to linked\/fill/)
})

test("subset selection reads current approval, including on a warm cache, and cannot activate a followed server", (t) => {
  const f = fixture(t)
  write(f.collection, {
    "toolboxes/with-server.json": box("with-server", only("words", "edit"), "geometry-server")
  })
  const meta = path.join(f.collection, "toolbox-collection.json")
  write(f.collection, { "toolbox-collection.json": { ...JSON.parse(fs.readFileSync(meta, "utf8")), from: { url: "file:///synthetic/publisher", commit: "a" } } })
  assert.match(f.use("with-server", "--complete").stderr, /MCP server geometry-server\/geometry needs your review/)
  succeeded(f.use("with-server"), "install skills with imported server held back")
  assert.deepEqual(installed(f.project).servers.plugins.codex, [])
  succeeded(f.run(["mcp", "approve", "geometry-server/geometry"]), "approve only the server")
  succeeded(f.install(["sync", "--complete"]), "sync after server approval")
  assert.deepEqual(installed(f.project).servers.plugins.codex, ["geometry-server-geometry"])
  const before = snapshotTree(f.project)
  const catalogFile = path.join(f.collection, "catalog/wordsmith/entry.json")
  const entry = JSON.parse(fs.readFileSync(catalogFile, "utf8"))
  entry.parts["skills/edit"].decision = { state: "deny", date: "2026-12-15" }
  write(f.collection, { "catalog/wordsmith/entry.json": entry })
  assert.match(f.install(["sync"]).stderr, /wordsmith:skills\/edit: denied in the catalog/)
  assert.deepEqual(snapshotTree(f.project), before)
})

test("recipe mutations check affected selections in writable and followed collections; subset writers remain disabled", (t) => {
  const f = fixture(t)
  const followed = path.join(f.root, "publisher")
  write(followed, {
    "toolbox-collection.json": { format: 1, id: "c-publisher", name: "Publisher" },
    "toolboxes/remote-review.json": box("remote-review", only("words", "edit"))
  })
  git(f.root, ["init", "-q", "-b", "main", followed])
  git(followed, ["add", "-A"])
  git(followed, ["-c", "commit.gpgsign=false", "commit", "-qm", "Selections"])
  write(f.env.XDG_CONFIG_HOME, { "toolbox/config.json": { collections: [f.collection] } })
  succeeded(f.configured("collection", "add", `file://${followed}`), "follow a collection with an indirect reference")
  const before = snapshotTree(f.collection)
  for (const args of [["drop", "words", "edit", "--offline"], ["move", "words", "edit", "--into", "new", "--offline"]]) {
    const r = f.configured(...args)
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /toolbox review .*no skills\/edit/)
    assert.match(r.stderr, /toolbox remote-review .*no skills\/edit/)
    assert.deepEqual(snapshotTree(f.collection), before)
  }
  for (const args of [["remove-plugin", "review", "words"], ["add-plugin", "review", "linked"]]) {
    assert.match(f.configured(...args).stderr, /cannot write changes to it yet/)
    assert.deepEqual(snapshotTree(f.collection), before)
  }
  succeeded(f.configured("drop", "words", "voice", "--offline"), "drop an excluded, unreferenced skill")
  assert.equal(fs.readFileSync(path.join(f.collection, reviewPath), "utf8"), JSON.stringify(reviewDefinition, null, 2))
})
