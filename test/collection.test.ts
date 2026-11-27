// `collection init` and `collection migrate`, and the read commands on a migrated collection.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { files, git, PLUGIN_SCHEMA, storeBase, treeHash, upstreamRepo, write } from "./fixtures.ts"
import { tbx, tmpDir } from "./helpers.ts"

/** A legacy store with two imported plugins (hashes computed by the test) and an authored one. */
function legacyStore() {
  const root = tmpDir("tbx-collection-")
  const { up, commit } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home")
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }
  storeBase(store, up)
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8"))
  sources.sources.up.protected = true
  const part = (p: string, local: string, hash: string) => ({ source: "up", path: p, commit, local, importedAt: "2026-11-27", hash })
  write(store, {
    "sources.json": sources,
    "definitions/all.json": { name: "all", description: "Everything.", plugins: ["p1", "p2", "own"] },
    "servers/ctx.json": { name: "ctx", server: { type: "streamable-http", url: "https://example.com/mcp" } },
    "CATALOG.md": "# Catalog\n",
    "plugins/p1/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p1", version: "0.1.0", description: "One." },
    "plugins/p2/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p2", version: "0.2.0", description: "Two." },
    "plugins/p2/adapt.json": { about: "Why.", names: { prototype: "proto-x" }, descriptions: { helper: "Helps well." }, shorts: { helper: "Helper in a line" } },
    "plugins/own/plugin.json": { $schema: PLUGIN_SCHEMA, name: "own", version: "1.0.0", description: "Authored." },
    "plugins/own/skills/mine/SKILL.md": "---\nname: mine\ndescription: Mine.\n---\n",
    "plugins/own/scripts/go.sh": "#!/bin/sh\n"
  })
  fs.chmodSync(path.join(store, "plugins/own/scripts/go.sh"), 0o755)
  // Record the hashes of what a build makes: the store's copies are those builds.
  write(store, {
    "plugins/p1/upstream.json": { parts: [part("skills/tdd", "skills/test-first", "0000000000000000")] },
    "plugins/p2/upstream.json": { parts: [part("skills/helper", "skills/helper", "0000000000000000")] }
  })
  const out = path.join(root, "first")
  assert.equal(tbx(["build", "--store", store, "--out", out], env).status, 0)
  for (const [p, rel] of [["p1", "skills/test-first"], ["p2", "skills/helper"]] as const) {
    fs.cpSync(path.join(out, p, rel), path.join(store, "plugins", p, rel), { recursive: true, verbatimSymlinks: true })
  }
  write(store, {
    "plugins/p1/upstream.json": { parts: [part("skills/tdd", "skills/test-first", treeHash(path.join(out, "p1/skills/test-first")))] },
    "plugins/p2/upstream.json": { parts: [part("skills/helper", "skills/helper", treeHash(path.join(out, "p2/skills/helper")))] }
  })
  return { root, up, commit, store, home, env }
}

test("collection migrate: writes the format, builds every part exact, keeps the old store", () => {
  const { root, up, commit, store, env } = legacyStore()
  write(store, { "config.json": { reviewer: { model: "some/model", thinking: "low" } } })
  const before = files(store)
  const coll = path.join(root, "coll")
  const r = tbx(["collection", "migrate", "--from", store, "--to", coll, "--name", "Test toolboxes"], { ...env, XDG_CONFIG_HOME: path.join(root, "config") })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "config/toolbox/config.json"), "utf8")), { reviewer: { model: "some/model", thinking: "low" } })
  assert.match(r.stdout, /The store's reviewer setting is now in .*config\/toolbox\/config\.json \(per user\)\./)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /2 plugins with recipes; authored plugins copied as folders: own/)
  assert.match(r.stdout, /1 toolboxes, 1 servers, 1 sources/)
  assert.match(r.stdout, /2 of 2 parts exact\./)
  assert.deepEqual(files(store), before, "the old store is unchanged")

  const meta = JSON.parse(fs.readFileSync(path.join(coll, "toolbox-collection.json"), "utf8"))
  assert.equal(meta.format, 1)
  assert.equal(meta.name, "Test toolboxes")
  assert.match(meta.id, /^c-[0-9a-f]{12}$/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(coll, "sources.json"), "utf8")), { $schema: "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/sources.schema.json", sources: { up: { url: `file://${up}`, license: "MIT" } } })
  assert.deepEqual(fs.readdirSync(path.join(coll, "toolboxes")), ["all.json"])
  assert.deepEqual(fs.readdirSync(path.join(coll, "plugins/p2")).sort(), ["plugin.json", "recipe.json"])
  const recipe = JSON.parse(fs.readFileSync(path.join(coll, "plugins/p2/recipe.json"), "utf8"))
  assert.deepEqual(recipe, {
    $schema: "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/recipe.schema.json",
    about: "Why.",
    parts: [{
      source: "up",
      path: "skills/helper",
      to: "skills/helper",
      revision: commit,
      input: `git:${git(up, ["rev-parse", `${commit}:skills/helper`])}`,
      output: `t0:${JSON.parse(fs.readFileSync(path.join(store, "plugins/p2/upstream.json"), "utf8")).parts[0].hash}`,
      importedAt: "2026-11-27"
    }],
    names: { prototype: "proto-x" },
    descriptions: { helper: "Helps well." },
    summaries: { helper: "Helper in a line" }
  })
  assert.equal(fs.readFileSync(path.join(coll, "plugins/p1/plugin.json"), "utf8"), fs.readFileSync(path.join(store, "plugins/p1/plugin.json"), "utf8"))
  assert.deepEqual(files(path.join(coll, "plugins/own")), files(path.join(store, "plugins/own")), "authored plugins are copied with their modes")

  // The read commands give the same answers from the collection as from the store.
  for (const args of [["list"], ["skills", "--toolbox", "all", "--json"]]) {
    assert.equal(tbx([...args, "--store", coll], env).stdout, tbx([...args, "--store", store], env).stdout, args.join(" "))
  }
  // Without the build in the cache, a plugin made from a recipe is "not built".
  const fresh = tbx(["list", "--store", coll], { ...env, XDG_CACHE_HOME: path.join(root, "empty-cache") })
  assert.equal(fresh.status, 1)
  assert.match(fresh.stderr, /plugin p1 is not built for its current recipe; run `tbx build`/)

  // A changed description is a new recipe: the old build no longer counts, and the new one is `adjusted`.
  recipe.descriptions.helper = "Helps better."
  write(coll, { "plugins/p2/recipe.json": recipe })
  assert.match(tbx(["skills", "--toolbox", "all", "--store", coll], env).stderr, /plugin p2 is not built/)
  const rebuilt = tbx(["build", "--store", coll], env)
  assert.equal(rebuilt.status, 0, rebuilt.stderr)
  assert.match(rebuilt.stdout, /p2: 1 adjusted/)
  assert.match(tbx(["skills", "--toolbox", "all", "--store", coll, "--json"], env).stdout, /Helper in a line/)
  assert.match(tbx(["build", "own", "--store", coll], env).stderr, /own: authored, not built from a recipe \(it has no recipe\.json\)/)

  // A non-empty target, or a collection as the source, is refused.
  assert.match(tbx(["collection", "migrate", "--from", store, "--to", coll], env).stderr, /not empty; choose a new folder/)
  assert.match(tbx(["collection", "migrate", "--from", coll, "--to", path.join(root, "again")], env).stderr, /already a collection/)
})

test("collection migrate: a part that no longer builds the same is reported, and the exit code says so", () => {
  const { root, store, env } = legacyStore()
  const up = JSON.parse(fs.readFileSync(path.join(store, "plugins/p1/upstream.json"), "utf8"))
  up.parts[0].hash = "ffffffffffffffff"
  write(store, { "plugins/p1/upstream.json": up })
  const r = tbx(["collection", "migrate", "--from", store, "--to", path.join(root, "coll")], env)
  assert.equal(r.status, 1)
  assert.match(r.stdout, /p1: 1 adjusted\n {2}adjusted skills\/test-first \(up\)/)
  assert.match(r.stdout, /1 of 2 parts exact\./)
  assert.match(r.stderr, /1 parts did not build exact \(listed above\)\. The collection is written to .*; the old store is unchanged\./)
})

test("collection init, and a collection format this tbx does not know", () => {
  const root = tmpDir("tbx-init-")
  const dir = path.join(root, "c")
  const r = tbx(["collection", "init", "--dir", dir, "--name", "Mine"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(fs.readdirSync(dir).sort(), ["sources.json", "toolbox-collection.json"])
  assert.equal(tbx(["list", "--store", dir]).status, 0)
  assert.match(tbx(["collection", "init", "--dir", dir]).stderr, /not empty/)

  write(dir, { "toolbox-collection.json": { format: 2, id: "c-x", name: "Future" } })
  const future = tbx(["list"], { TOOLBOX_COLLECTION: dir })
  assert.equal(future.status, 1)
  assert.match(future.stderr, /collection format 2; this tbx reads format 1 \(update tbx\)/)
})
