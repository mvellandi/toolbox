// Selection (docs/design/collaborative-curation.md, B): the pure resolver in-process, and its
// preparation (availability, builds, cache, links) run in-process against the curation journey's
// offline fixture. No command reads selections yet; the old bundle's refusal is in
// curation-journey.test.ts (TBX_PRE_SELECTION).
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, Layer, Option } from "effect"
import { readDiskFolder } from "../src/acquisition/folder.ts"
import { Git } from "../src/acquisition/git.ts"
import { Secrets } from "../src/acquisition/secrets.ts"
import { render } from "../src/packages/problem.ts"
import { Store } from "../src/store/store.ts"
import { prepareSelection, selectionFacts } from "../src/curation/selection-build.ts"
import type { PluginFacts, ToolboxSelection } from "../src/curation/selection.ts"
import { decodeProposed, describeGap, projectSelection, resolveSelection } from "../src/curation/selection.ts"
import { curationFixture, reviewDefinition, snapshotTree } from "./support/curation-journey.ts"
import type { CurationFixture } from "./support/curation-journey.ts"
import { PLUGIN_SCHEMA, write } from "./support/fixtures.ts"
import { approvedEntry, inputOf, tmpDir } from "./support/helpers.ts"

const whole = (plugin: string) => ({ plugin, mode: "whole" as const })
const only = (plugin: string, ...skills: Array<string>) => ({ plugin, mode: "only" as const, only: skills.map((s) => `skills/${s}`) })
const toolbox = (name: string, ...plugins: ToolboxSelection["plugins"]): ToolboxSelection => ({ name, plugins })
const skills = (...names: Array<string>) => names.map((n) => `skills/${n}`)

const facts: Array<PluginFacts> = [
  { plugin: "words", owners: ["c"], servers: false, destinations: skills("edit", "voice") },
  { plugin: "shapes", owners: ["c"], servers: false, destinations: skills("circle", "square") },
  { plugin: "geometry-server", owners: ["c"], servers: true },
  { plugin: "served", owners: ["c"], servers: true, destinations: skills("probe") },
  { plugin: "scripted", owners: ["c"], servers: false, destinations: ["skills/run", "scripts"] },
  { plugin: "twice", owners: ["c", "d"], servers: false, destinations: skills("one") }
]
const writing = toolbox("writing", whole("words"))
const design = toolbox("design", whole("words"), whole("shapes"))
const review = toolbox("review", only("words", "edit"), only("shapes", "circle"))
const shape = (r: ReturnType<typeof resolveSelection>) => r.plugins.map((p) => [p.plugin, p.mode, p.parts, p.excluded, p.toolboxes])

test("whole and fixed subsets resolve; a full fixed set stays fixed when the recipe grows", () => {
  assert.deepEqual(shape(resolveSelection([design], facts)), [
    ["words", "whole", skills("edit", "voice"), [], ["design"]],
    ["shapes", "whole", skills("circle", "square"), [], ["design"]]
  ])
  assert.deepEqual(shape(resolveSelection([review], facts)), [
    ["words", "only", skills("edit"), skills("voice"), ["review"]],
    ["shapes", "only", skills("circle"), skills("square"), ["review"]]
  ])
  const grown = facts.map((f) => (f.plugin === "words" ? { ...f, destinations: skills("edit", "voice", "rhyme") } : f))
  assert.deepEqual(shape(resolveSelection([toolbox("all-words", only("words", "voice", "edit"))], facts)), [["words", "only", skills("edit", "voice"), [], ["all-words"]]])
  assert.deepEqual(shape(resolveSelection([toolbox("all-words", only("words", "voice", "edit"))], grown)), [["words", "only", skills("edit", "voice"), skills("rhyme"), ["all-words"]]])
  assert.deepEqual(shape(resolveSelection([writing], grown)), [["words", "whole", skills("edit", "voice", "rhyme"), [], ["writing"]]])
})

test("union: whole wins, subsets unite in recipe order, plugin order is kept, and overlaps are shown", () => {
  const r = resolveSelection([review, writing], facts)
  assert.deepEqual(shape(r), [
    ["words", "whole", skills("edit", "voice"), [], ["review", "writing"]],
    ["shapes", "only", skills("circle"), skills("square"), ["review"]]
  ])
  assert.deepEqual(r.overlaps, [{ toolbox: "review", plugin: "words", to: "skills/voice", by: ["writing"] }])
  const two = resolveSelection([toolbox("a", only("shapes", "square")), toolbox("b", only("shapes", "circle"), only("words", "voice"))], facts)
  assert.deepEqual(shape(two), [
    ["shapes", "only", skills("circle", "square"), [], ["a", "b"]],
    ["words", "only", skills("voice"), skills("edit"), ["b"]]
  ])
  assert.deepEqual(two.overlaps, [
    { toolbox: "a", plugin: "shapes", to: "skills/circle", by: ["b"] },
    { toolbox: "b", plugin: "shapes", to: "skills/square", by: ["a"] }
  ])
  // Two toolboxes leaving the same skill out still leave it out.
  assert.deepEqual(shape(resolveSelection([review, toolbox("other", only("words", "edit"))], facts))[0], ["words", "only", skills("edit"), skills("voice"), ["review", "other"]])
})

test("missing, unsafe and ambiguous selections are refused per toolbox; the others still resolve", () => {
  const bad = [
    toolbox("missing", whole("nope"), only("words"), only("shapes", "triangle", "circle", "circle")),
    toolbox("duplicate", only("words", "edit"), whole("words")),
    toolbox("unsafe", only("geometry-server", "measure"), only("served", "probe"), only("scripted", "run")),
    toolbox("ambiguous", whole("twice"))
  ]
  const r = resolveSelection([...bad, review], facts)
  assert.deepEqual(r.problems.map(render), [
    "error: toolboxes/missing.json: plugins[0]: no plugin nope in the collections",
    "error: toolboxes/missing.json: plugins[1].only: empty; list the skills, or name the plugin alone to take all of it",
    "error: toolboxes/missing.json: plugins[2].only[0]: shapes has no skills/triangle",
    "error: toolboxes/missing.json: plugins[2].only[2]: skills/circle is listed twice",
    "error: toolboxes/duplicate.json: plugins[1]: words is already listed; give one entry per plugin",
    "error: toolboxes/unsafe.json: plugins[0]: geometry-server cannot be split: it is an authored plugin, not made from a recipe. Take the whole plugin, or leave it out",
    "error: toolboxes/unsafe.json: plugins[1]: served cannot be split: it has MCP servers. Take the whole plugin, or leave it out",
    "error: toolboxes/unsafe.json: plugins[2]: scripted cannot be split: its part scripts is not a skill folder (skills/<name>). Take the whole plugin, or leave it out",
    "error: toolboxes/ambiguous.json: plugins[0]: plugin twice is in more than one collection (c, d); remove or rename one"
  ])
  assert.deepEqual(r.refused, ["missing", "duplicate", "unsafe", "ambiguous"])
  assert.deepEqual(shape(r), shape(resolveSelection([review], facts)))
  // Today's files may repeat a whole plugin; that is not new, and not refused.
  assert.deepEqual(resolveSelection([toolbox("old", whole("words"), whole("words"))], facts).problems, [])
  // Whole server-bearing and authored plugins are fine.
  assert.deepEqual(shape(resolveSelection([toolbox("s", whole("geometry-server"), whole("served"))], facts)), [
    ["geometry-server", "whole", [], [], ["s"]],
    ["served", "whole", skills("probe"), [], ["s"]]
  ])
})

test("projection: exclusions first, unavailable wanted parts counted apart, unwanted ones dropped", () => {
  const extras: Array<PluginFacts> = [{ plugin: "extras", owners: ["c"], servers: false, destinations: skills("grid", "notes") }]
  const notes = { plugin: "extras", to: "skills/notes", source: "private-notes", access: "private" as const, reason: "not cached" }
  const grid = projectSelection(resolveSelection([toolbox("t", only("extras", "grid"))], extras), [notes])
  assert.deepEqual([grid.left, [...grid.skip], [...grid.leave.get("extras")!], [...grid.excluded.get("extras")!]], [[], [], skills("notes"), skills("notes")])
  const all = projectSelection(resolveSelection([toolbox("t", whole("extras"))], extras), [notes])
  assert.deepEqual([all.left, [...all.skip], [...all.leave.get("extras")!], all.excluded.size], [[notes], [], skills("notes"), 0])
  const none = projectSelection(resolveSelection([toolbox("t", only("extras", "notes"))], extras), [notes])
  assert.deepEqual([none.left, [...none.skip], [...none.leave.get("extras")!]], [[notes], ["extras"], skills("grid", "notes")])
})

test("proposed file form: strings stay whole, objects are fixed sets, unknown keys fail closed", () => {
  assert.deepEqual(decodeProposed(reviewDefinition, "toolboxes/review.json"), review)
  assert.deepEqual(decodeProposed({ name: "design", plugins: ["words", "shapes"] }, "toolboxes/design.json"), toolbox("design", whole("words"), whole("shapes")))
  const lines = (raw: unknown) => {
    const r = decodeProposed(raw, "toolboxes/x.json")
    return Array.isArray(r) ? r.map(render) : r
  }
  for (const raw of [
    { name: "x", plugins: [{ plugin: "words", only: ["skills/edit"], also: ["skills/voice"] }] },
    { name: "x", plugins: [{ plugin: "words" }] },
    { name: "x", plugins: [{ plugin: "words", only: ["../voice"] }] },
    { name: "x", plugins: ["words"], extra: true }
  ]) assert.ok(Array.isArray(decodeProposed(raw, "toolboxes/x.json")), JSON.stringify(lines(raw)))
})

// In-process runs against the journey fixture. Builds go to its own XDG_CACHE_HOME.
function fixture(t: TestContext) {
  const root = tmpDir("tbx-selection-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  return curationFixture(root)
}

const run = <A, E>(f: CurationFixture, effect: Effect.Effect<A, E, Store | Git | Secrets | NodeServices.NodeServices>, asked: Array<string> = []) =>
  Effect.runPromise(effect.pipe(
    Effect.provide(Store.layer(Option.some(f.collection))),
    Effect.provide(Git.layer),
    Effect.provide(Layer.succeed(Secrets, Secrets.of({
      read: () => Effect.succeed(Option.none()),
      has: (source) => Effect.sync(() => (asked.push(source), false)),
      store: () => Effect.void
    }))),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: f.env }))),
    Effect.provide(NodeServices.layer)
  ) as Effect.Effect<A, E>)

const prepare = (f: CurationFixture, toolboxes: Array<ToolboxSelection>, asked?: Array<string>) =>
  run(f, Effect.gen(function*() {
    const r = resolveSelection(toolboxes, yield* selectionFacts(toolboxes.flatMap((t) => t.plugins.map((p) => p.plugin))))
    assert.deepEqual(r.problems.map(render), [])
    const p = yield* prepareSelection(r, { fetch: false })
    const trees: Record<string, Array<string>> = {}
    for (const [plugin, dir] of p.dirs) trees[plugin] = (yield* readDiskFolder(dir)).map((e) => e.path)
    return { ...p, trees }
  }), asked)

const skillFiles = (tree: Array<string> | undefined) => (tree ?? []).filter((p) => p.endsWith("/SKILL.md"))

test("subset on a cold and a warm cache: exact contents, separate keys from whole builds, no collection writes", async (t) => {
  const f = fixture(t)
  const before = snapshotTree(f.collection)
  const cold = await prepare(f, [review])
  // Built in the collection's recipe order.
  assert.deepEqual([cold.built, cold.cached, cold.blocked, cold.gaps, [...cold.skip], cold.projection.left], [["shapes", "words"], [], [], [], [], []])
  assert.deepEqual(skillFiles(cold.trees.words), ["skills/edit/SKILL.md"])
  assert.deepEqual(skillFiles(cold.trees.shapes), ["skills/circle/SKILL.md"])
  assert.deepEqual(cold.trees.words!.filter((p) => !p.startsWith("skills/")), ["plugin.json"])

  const warm = await prepare(f, [review])
  assert.deepEqual([warm.built, warm.cached, warm.gaps], [[], ["words", "shapes"], []])
  assert.deepEqual([...warm.dirs], [...cold.dirs])

  // Whole builds have their own keys; the union reuses the subset build of shapes.
  const union = await prepare(f, [review, toolbox("writing", whole("words"))])
  assert.deepEqual([union.built, union.cached], [["words"], ["shapes"]])
  assert.notEqual(union.dirs.get("words"), cold.dirs.get("words"))
  assert.deepEqual(skillFiles(union.trees.words), ["skills/edit/SKILL.md", "skills/voice/SKILL.md"])
  const all = await prepare(f, [toolbox("design", whole("words"), whole("shapes"))])
  assert.deepEqual([all.built, all.cached], [["shapes"], ["words"]])
  assert.deepEqual(skillFiles(all.trees.shapes), ["skills/circle/SKILL.md", "skills/square/SKILL.md"])
  assert.deepEqual(snapshotTree(f.collection), before)
})

test("availability: an excluded part is never checked; a whole plugin's missing part is left out with the same build", async (t) => {
  const f = fixture(t)
  write(f.collection, {
    "plugins/kit/plugin.json": { $schema: PLUGIN_SCHEMA, name: "kit", version: "0.1.0" },
    "plugins/kit/recipe.json": { parts: [{ source: "geometry", path: "skills/circle", to: "skills/dot", revision: geometryRevision(f) }, { source: "vault", path: "skills/rhyme", to: "skills/verse", revision: geometryRevision(f) }] },
    "catalog/vault/entry.json": approvedEntry("vault", "file:///nowhere", geometryRevision(f), {}, { access: "premium" })
  })
  const asked: Array<string> = []
  const dot = await prepare(f, [toolbox("t", only("kit", "dot"))], asked)
  assert.deepEqual([asked, dot.projection.left, dot.built, skillFiles(dot.trees.kit)], [[], [], ["kit"], ["skills/dot/SKILL.md"]])
  const kit = await prepare(f, [toolbox("t", whole("kit"))], asked)
  assert.deepEqual(asked, ["vault"])
  assert.deepEqual(kit.projection.left.map((l) => [l.plugin, l.to, l.access, l.reason]), [["kit", "skills/verse", "premium", "no token"]])
  // The same parts are built either way: one cache entry.
  assert.deepEqual([kit.built, kit.cached, kit.dirs.get("kit")], [[], ["kit"], dot.dirs.get("kit")])

  // The journey's extras: notes is private and not cached.
  const grid = await prepare(f, [toolbox("t", only("extras", "grid"))])
  assert.deepEqual([grid.projection.left, skillFiles(grid.trees.extras)], [[], ["skills/grid/SKILL.md"]])
  const notes = await prepare(f, [toolbox("t", only("extras", "notes"), whole("geometry-server"))])
  assert.deepEqual([[...notes.skip], notes.built, notes.projection.left.map((l) => l.to)], [["extras"], [], ["skills/notes"]])
  assert.deepEqual([...notes.dirs.keys()], ["geometry-server"])
})

const geometryRevision = (f: CurationFixture) =>
  (JSON.parse(fs.readFileSync(path.join(f.collection, "plugins/shapes/recipe.json"), "utf8")) as { parts: Array<{ revision: string }> }).parts[0]!.revision

/** `cross` takes outline alone; outline links to fill, which lives in `linked`. */
function withCross(f: CurationFixture) {
  write(f.collection, {
    "plugins/cross/plugin.json": { $schema: PLUGIN_SCHEMA, name: "cross", version: "0.1.0" },
    "plugins/cross/recipe.json": { parts: [{ source: "geometry", path: "skills/outline", to: "skills/outline", revision: geometryRevision(f) }] }
  })
}

const linkedSubset = [toolbox("t", whole("cross"), only("linked", "outline"))]
const expectedGaps = [
  "cross/skills/outline/SKILL.md links to linked/fill, which the selection leaves out (add linked/skills/fill, or take the whole plugin linked, or remove cross/skills/outline)",
  "linked/skills/outline/SKILL.md links to linked/fill, which the selection leaves out (add linked/skills/fill, or take the whole plugin linked, or remove linked/skills/outline)"
]

test("links: an excluded skill a selected one links to blocks, cold and warm, with the choices that fix it", async (t) => {
  const f = fixture(t)
  withCross(f)
  // Warm: cross is in the cache from a whole install; the check reads the cached build.
  const first = await prepare(f, [toolbox("t", whole("cross"), whole("linked"))])
  assert.deepEqual([first.built, first.gaps], [["cross", "linked"], []])
  assert.match(fs.readFileSync(path.join(first.dirs.get("cross")!, "skills/outline/SKILL.md"), "utf8"), /\.\.\/\.\.\/\.\.\/linked\/skills\/fill\//)
  const warm = await prepare(f, linkedSubset)
  assert.deepEqual(warm.cached, ["cross"])
  assert.deepEqual(warm.gaps.map(describeGap).sort(), expectedGaps)
  assert.ok(warm.gaps.every((g) => g.cause === "excluded"))
  assert.deepEqual(warm.blocked, [])

  const g = fixture(t)
  withCross(g)
  const cold = await prepare(g, linkedSubset)
  assert.deepEqual([cold.cached, cold.built], [[], []])
  assert.deepEqual(cold.gaps.map(describeGap).sort(), expectedGaps)
  // The broken subset build is not cached, so the gap is found again.
  assert.deepEqual((await prepare(g, linkedSubset)).gaps.map(describeGap).sort(), expectedGaps)
  // Taking both halves of the pair is fine.
  assert.deepEqual((await prepare(g, [toolbox("t", only("linked", "outline", "fill"))])).gaps, [])
})

test("links: a skill this user cannot install skips the plugin that needs it, without blocking", async (t) => {
  const f = fixture(t)
  withCross(f)
  // fill now comes from a private source that is not cached. cross's link to it is not rewritten
  // (another source), so only linked depends on it.
  const recipe = path.join(f.collection, "plugins/linked/recipe.json")
  const r = JSON.parse(fs.readFileSync(recipe, "utf8")) as { parts: Array<Record<string, string>> }
  write(f.collection, {
    "plugins/linked/recipe.json": { parts: [r.parts[0], { ...r.parts[1], source: "sketches" }] },
    "catalog/sketches/entry.json": approvedEntry("sketches", "file:///nowhere", geometryRevision(f), { "skills/fill": inputOf(path.join(path.dirname(f.collection), "geometry"), geometryRevision(f), "skills/fill") }, { access: "private" })
  })
  const p = await prepare(f, [toolbox("t", whole("cross"), whole("linked"))])
  assert.deepEqual(p.projection.left.map((l) => `${l.plugin}/${l.to}`), ["linked/skills/fill"])
  assert.deepEqual(p.gaps.map((x) => [x.from, x.file, x.plugin, x.skill, x.cause]), [["linked", "skills/outline/SKILL.md", "linked", "fill", "unavailable"]])
  assert.deepEqual([[...p.skip], [...p.dirs.keys()], p.blocked], [["linked"], ["cross"], []])
})

test("facts: a plugin in two listed collections is ambiguous; a recipe's destinations and servers are read", async (t) => {
  const f = fixture(t)
  f.enableDuplicate()
  const facts = await Effect.runPromise(selectionFacts(["shapes", "words", "geometry-server"]).pipe(
    Effect.provide(Store.layer(Option.none())),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: f.env }))),
    Effect.provide(NodeServices.layer)
  ))
  assert.deepEqual(facts, [
    { plugin: "shapes", owners: ["c-curation", "c-other"], servers: false, destinations: skills("circle", "square") },
    { plugin: "words", owners: ["c-curation"], servers: false, destinations: skills("edit", "voice") },
    { plugin: "geometry-server", owners: ["c-curation"], servers: true }
  ])
  assert.deepEqual(resolveSelection([review], facts).problems.map(render), [
    "error: toolboxes/review.json: plugins[1]: plugin shapes is in more than one collection (c-curation, c-other); remove or rename one"
  ])
})
