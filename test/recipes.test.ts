// The commands that change a collection: import, adapt, move, drop, create, add-plugin,
// remove-plugin. With LEGACY_TOOLBOX, the same steps on a legacy store must give the same
// plugin contents.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { files, git, PLUGIN_SCHEMA, storeBase, upstreamRepo, write } from "./fixtures.ts"
import { legacy, legacySkip, tbx, tmpDir } from "./helpers.ts"

function setup() {
  const root = tmpDir("tbx-recipes-")
  const { up, commit } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home"), coll = path.join(root, "coll")
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }
  storeBase(store, up)
  write(store, { "definitions/all.json": { name: "all", plugins: [] } })
  const m = tbx(["collection", "migrate", "--from", store, "--to", coll], env)
  assert.equal(m.status, 0, m.stderr)
  const run = (args: Array<string>) => tbx([...args, "--store", coll], env)
  const ok = (args: Array<string>) => {
    const r = run(args)
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`)
    return r.stdout
  }
  // A file's contents without its $schema line (tested once, in the check test).
  const raw = (rel: string) => JSON.parse(fs.readFileSync(path.join(coll, rel), "utf8"))
  const json = (rel: string) => {
    const { $schema: _, ...rest } = raw(rel)
    return rest
  }
  return { root, up, commit, store, coll, env, run, ok, json, raw }
}

test("import, adapt, move, drop and toolbox edits on a collection", () => {
  const { coll, commit, env, run, ok, json, store } = setup()

  // import: a new plugin, then a second one whose skill the first links to.
  assert.match(ok(["import", "up", "skills/tdd", "--into", "p1", "--as", "test-first"]),
    new RegExp(`Created plugin p1 0\\.1\\.0: imported test-first from up at ${commit.slice(0, 7)}\\.\\nLinks to skills that are not imported \\(they stay as they are\\):\\n {2}test-first -> \\.\\./helper/\\n {2}test-first -> \\.\\./missing/\\nNo toolbox uses p1 yet`))
  const p1 = json("plugins/p1/recipe.json")
  assert.equal(p1.parts.length, 1)
  assert.equal(p1.parts[0].to, "skills/test-first")
  assert.match(p1.parts[0].input, /^git:[0-9a-f]{40}$/)
  assert.match(p1.parts[0].output, /^t1:[0-9a-f]{64}$/)
  assert.equal(json("plugins/p1/plugin.json").version, "0.1.0")

  const second = ok(["import", "up", "skills/helper", "--into", "p2", "--description", "Second."])
  assert.match(second, /Created plugin p2 0\.1\.0: imported helper/)
  assert.match(second, /Links updated in: p1 0\.1\.1/, "p1's link to helper now resolves")
  assert.equal(json("plugins/p2/plugin.json").description, "Second.")
  assert.notEqual(json("plugins/p1/recipe.json").parts[0].output, p1.parts[0].output)

  // Refusals: same skill again, a path that is no skill, an unknown source.
  assert.match(run(["import", "up", "skills/helper", "--into", "p2"]).stderr, /p2 already has a skill helper.*already imported into p2/)
  assert.match(run(["import", "up", "skills", "--into", "p3"]).stderr, /skills: not a skill folder \(no SKILL\.md\)/)
  assert.match(run(["import", "nope", "x", "--into", "p3"]).stderr, /unknown source: nope/)
  assert.ok(!fs.existsSync(path.join(coll, "plugins/p3")))

  // adapt: a hand edit of the recipe is applied and recorded once.
  const r2 = json("plugins/p2/recipe.json")
  write(coll, { "plugins/p2/recipe.json": { ...r2, names: { prototype: "proto-x" }, descriptions: { helper: "Helps well." } } })
  assert.equal(ok(["adapt", "p2"]), "helper: adjusted\np2 is now 0.1.1.\n")
  assert.equal(ok(["adapt", "p2"]), "p2: nothing to adjust.\n")

  // Toolboxes.
  assert.equal(ok(["create", "both", "--plugins", "p1,p2", "--description", "Both."]), "Created toolboxes/both.json\n")
  assert.deepEqual(json("toolboxes/both.json"), { name: "both", description: "Both.", plugins: ["p1", "p2"] })
  assert.match(run(["create", "both", "--plugins", "p1"]).stderr, /toolbox both already exists/)
  assert.match(run(["create", "x", "--plugins", "nope"]).stderr, /unknown plugin: nope/)
  assert.match(ok(["add-plugin", "all", "p1"]), /^all: p1\nRun `tbx sync` in each project that uses all\./)
  assert.match(run(["add-plugin", "all", "p1"]).stderr, /all already contains p1/)
  assert.match(ok(["remove-plugin", "all", "p1"]), /^all: \n/)

  // move: helper goes to a new plugin p3, p2 empties and is removed; toolboxes follow.
  const moved = ok(["move", "p2", "helper", "--into", "p3"])
  assert.match(moved, /p3 0\.1\.0 \(new\): moved in helper\.\np2 is empty and was removed\.\ntoolbox both: p1, p3\nLinks updated in: p1 0\.1\.2\n/)
  assert.ok(!fs.existsSync(path.join(coll, "plugins/p2")))
  assert.deepEqual(json("plugins/p3/recipe.json").descriptions, { helper: "Helps well." })
  assert.deepEqual(json("plugins/p3/recipe.json").names, { prototype: "proto-x" })
  assert.deepEqual(json("toolboxes/both.json").plugins, ["p1", "p3"])
  const built = path.join(coll, "..", "built")
  ok(["build", "--offline", "--out", built])
  assert.match(fs.readFileSync(path.join(built, "p1/skills/test-first/SKILL.md"), "utf8"), /\.\.\/\.\.\/\.\.\/p3\/skills\/helper\/README\.md/, "links follow the move")

  // drop: the link in p1 falls back to upstream's text and is reported.
  const dropped = ok(["drop", "p3", "helper"])
  assert.match(dropped, /p3 0\.1\.1: removed helper\.\nLinks updated in: p1 0\.1\.3/)
  assert.match(dropped, /Still mentioned.*\n {2}p1\/skills\/test-first\/SKILL\.md -> helper/)
  assert.deepEqual(json("plugins/p3/recipe.json"), { names: { prototype: "proto-x" }, parts: [] })
  assert.match(ok(["list"]), /both\tp1, p3/)

  // A legacy store is never written.
  assert.match(tbx(["import", "up", "skills/tdd", "--into", "x", "--store", store], env).stderr, /is a legacy store; tbx changes collections only/)
})

test("import of a whole plugin: each skill and every other entry is a part; built as upstream has it", () => {
  const { up, root, run, ok, json, raw } = setup()
  write(up, {
    "plugins/pl/plugin.json": { $schema: PLUGIN_SCHEMA, name: "pl", version: "1.2.0", description: "A plugin.", license: "MIT", private: true },
    "plugins/pl/LICENSE": "MIT License\n",
    "plugins/pl/scripts/run.mjs": "console.log(1)\n",
    "plugins/pl/references/flow.md": "Shared. See ../skills/a/SKILL.md\n",
    "plugins/pl/skills/a/SKILL.md": "---\nname: a\ndescription: A.\n---\n\nRead [flow](../../references/flow.md) and [b](../b/SKILL.md).\n",
    "plugins/pl/skills/b/SKILL.md": "---\nname: b\ndescription: B.\n---\n\nRun `node <plugin-root>/scripts/run.mjs`.\n"
  })
  fs.chmodSync(path.join(up, "plugins/pl/scripts/run.mjs"), 0o755)
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "plugin"])

  assert.match(run(["import", "up", "plugins/pl", "skills/tdd", "--into", "mine"]).stderr, /plugins\/pl is a plugin: import it on its own/)
  assert.match(ok(["import", "up", "plugins/pl", "--into", "mine"]), /^Created plugin mine 1\.2\.0: imported a, b from up at [0-9a-f]{7}\.\n/)
  assert.deepEqual(raw("plugins/mine/plugin.json"), { $schema: PLUGIN_SCHEMA, name: "mine", version: "1.2.0", description: "A plugin.", license: "MIT" })
  assert.deepEqual(json("plugins/mine/recipe.json").parts.map((p: { path: string; to: string }) => [p.path, p.to]), [
    ["plugins/pl/LICENSE", "LICENSE"], ["plugins/pl/references", "references"], ["plugins/pl/scripts", "scripts"],
    ["plugins/pl/skills/a", "skills/a"], ["plugins/pl/skills/b", "skills/b"]
  ])
  const built = path.join(root, "built-pl")
  ok(["build", "--offline", "--out", built])
  const got = files(path.join(built, "mine"))
  assert.deepEqual(Object.keys(got).sort(), ["LICENSE", "plugin.json", "references/flow.md", "scripts/run.mjs", "skills/a/SKILL.md", "skills/b/SKILL.md"])
  assert.equal(got["skills/a/SKILL.md"], fs.readFileSync(path.join(up, "plugins/pl/skills/a/SKILL.md"), "utf8"))
  assert.ok(fs.statSync(path.join(built, "mine/scripts/run.mjs")).mode & 0o100, "modes are kept")
  assert.equal(ok(["adapt", "mine"]), "mine: nothing to adjust.\n")
  assert.deepEqual(Object.keys(json("plugins/mine/recipe.json").follows), ["source", "path", "revision"])

  // Following: a skill added upstream and a new plugin description need review, then come in.
  write(up, {
    "plugins/pl/plugin.json": { $schema: PLUGIN_SCHEMA, name: "pl", version: "1.3.0", description: "A better plugin.", license: "MIT" },
    "plugins/pl/skills/c/SKILL.md": "---\nname: c\ndescription: C.\n---\n\nNew.\n"
  })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "more"])
  ok(["update"])
  const out = ok(["outdated"])
  assert.match(out, /needs review mine\/skills\/c\tup [0-9a-f]{7}\tnew upstream at plugins\/pl\/skills\/c; not in mine yet/)
  assert.match(out, /ready {8}mine\/scripts\tup [0-9a-f]{7}\.\.[0-9a-f]{7}\tnewer commit, this part unchanged/)
  assert.match(out, /needs review mine\/plugin\.json\tup [0-9a-f]{7}\.\.[0-9a-f]{7}\tplugin description changed upstream: "A plugin\." -> "A better plugin\."/)
  const first = ok(["upgrade", "mine", "--yes"])
  assert.match(first, /Needs review \(applied with --reviewed\):\n {4}mine\/skills\/c/)
  assert.ok(!json("plugins/mine/recipe.json").parts.some((p: { to: string }) => p.to === "skills/c"), "not without review")
  const applied = ok(["upgrade", "mine", "--reviewed", "--yes"])
  assert.match(applied, /mine\/skills\/c: added from up [0-9a-f]{7}/)
  assert.match(applied, /mine\/plugin\.json: description from up/)
  assert.equal(json("plugins/mine/plugin.json").description, "A better plugin.")
  assert.equal(json("plugins/mine/plugin.json").version, "1.2.1")
  assert.ok(json("plugins/mine/recipe.json").parts.some((p: { to: string }) => p.to === "skills/c"))
  const after = ok(["outdated"])
  assert.match(after, /up to date {3}mine\/skills\/c\t/)
  assert.doesNotMatch(after, /needs review|plugin\.json/)
})

test("import of a harness plugin: its skills, the folders they link to and license files; harness-only parts are left out", () => {
  const { up, root, ok, json, raw } = setup()
  write(up, {
    "ext/hp/.claude-plugin/plugin.json": { name: "hp", version: "2.0.0", description: "Harness plugin.", license: "MIT", skills: ["./skills/eng/a"] },
    "ext/hp/.cursor-plugin/plugin.json": { name: "hp" },
    "ext/hp/LICENSE": "MIT\n",
    "ext/hp/commands/go.md": "go\n",
    "ext/hp/references/flow.md": "flow\n",
    "ext/hp/skills/eng/a/SKILL.md": "---\nname: a\ndescription: A.\n---\n\nSee ../../../references/flow.md\n",
    "ext/hp/skills/eng/wip/SKILL.md": "---\nname: wip\ndescription: Not listed.\n---\n"
  })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "hp"])
  const out = ok(["import", "up", "ext/hp", "--into", "hp"])
  assert.match(out, /^Created plugin hp 2\.0\.0: imported a from up/)
  assert.match(out, /Left out, for one harness only: \.claude-plugin, \.cursor-plugin, commands/)
  assert.deepEqual(raw("plugins/hp/plugin.json"), { $schema: PLUGIN_SCHEMA, name: "hp", version: "2.0.0", description: "Harness plugin.", license: "MIT" })
  assert.deepEqual(json("plugins/hp/recipe.json").parts.map((p: { to: string }) => p.to), ["LICENSE", "references", "skills/a"])
  const built = path.join(root, "built-hp")
  ok(["build", "--offline", "--out", built])
  assert.deepEqual(Object.keys(files(path.join(built, "hp"))).sort(), ["LICENSE", "plugin.json", "references/flow.md", "skills/a/SKILL.md"])
  assert.match(ok(["source", "fetch", "up"]), /plugin ext\/hp\tClaude Code, Cursor\t2 skills\t\(imported whole: hp\)/)
})

test("recipe commands give the same plugin contents as the legacy CLI", { skip: legacySkip }, () => {
  const { store, coll, env, ok, root } = setup()
  const steps: Array<Array<string>> = [
    ["import", "up", "skills/tdd", "--into", "p1", "--as", "test-first"],
    ["import", "up", "skills/helper", "--into", "p2"],
    ["adapt", "p2"],
    ["move", "p2", "helper", "--into", "p3"]
  ]
  for (const step of steps) {
    if (step[0] === "adapt") {
      write(store, { "plugins/p2/adapt.json": { names: { prototype: "proto-x" }, descriptions: { helper: "Helps well." } } })
      const rel = "plugins/p2/recipe.json"
      const r = JSON.parse(fs.readFileSync(path.join(coll, rel), "utf8"))
      write(coll, { [rel]: { ...r, names: { prototype: "proto-x" }, descriptions: { helper: "Helps well." } } })
    }
    const l = legacy(step, store, env)
    assert.equal(l.status, 0, `legacy ${step.join(" ")}: ${l.stderr}`)
    ok(step)
  }
  const out = path.join(root, "built")
  ok(["build", "--offline", "--out", out])
  const strip = (f: Record<string, string>) => Object.fromEntries(Object.entries(f).filter(([k]) => k !== "plugin.json"))
  for (const p of ["p1", "p3"]) assert.deepEqual(strip(files(path.join(out, p))), strip(files(path.join(store, "plugins", p))), p)
  assert.ok(!fs.existsSync(path.join(store, "plugins/p2")) && !fs.existsSync(path.join(coll, "plugins/p2")))
})

test("check: a consistent collection passes; misspelled keys, unknown references and bad servers are errors", () => {
  const { coll, run, ok, raw } = setup()
  ok(["import", "up", "skills/tdd", "--into", "p1", "--as", "test-first"])
  ok(["create", "both", "--plugins", "p1"])
  assert.equal(raw("toolboxes/both.json").$schema, "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/toolbox.schema.json")
  assert.match(raw("plugins/p1/recipe.json").$schema, /recipe\.schema\.json$/)
  assert.match(raw("sources.json").$schema, /sources\.schema\.json$/)
  assert.match(ok(["check"]), /: no problems\.\n$/)

  const recipe = raw("plugins/p1/recipe.json")
  write(coll, {
    "plugins/p1/recipe.json": { ...recipe, descripton: {} },
    "toolboxes/both.json": { name: "both", plugins: ["p1", "nope"] },
    "toolboxes/other.json": { name: "renamed", plugins: [] },
    "servers/bad.json": { name: "bad", server: { type: "carrier-pigeon" } }
  })
  const r = run(["check"])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^error: plugins\/p1\/recipe\.json: descripton: not allowed here$/m)
  assert.match(r.stdout, /^error: toolboxes\/both\.json: unknown plugin nope$/m)
  assert.match(r.stdout, /^error: toolboxes\/other\.json: name renamed differs from the file name; projects pin the file name$/m)
  assert.match(r.stdout, /^error: servers\/bad\.json: server: unknown or missing type$/m)
  assert.match(r.stderr, /the collection has 4 error\(s\)/)
  const problems = JSON.parse(run(["check", "--json"]).stdout) as Array<{ severity: string }>
  assert.equal(problems.filter((p) => p.severity === "error").length, 4)
})
