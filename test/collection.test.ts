// `collection init`, and reading a collection: builds from recipes, authored plugins.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { collectionBase, PLUGIN_SCHEMA, upstreamRepo, write } from "./fixtures.ts"
import { tbx, tmpDir } from "./helpers.ts"

test("a collection: recipes are read from their builds, authored plugins from their folders", () => {
  const root = tmpDir("tbx-collection-")
  const { up, commit } = upstreamRepo(root)
  const coll = path.join(root, "coll"), home = path.join(root, "home")
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }
  collectionBase(coll, up, ["p2", "own"])
  const recipe = {
    about: "Why.",
    parts: [{ source: "up", path: "skills/helper", to: "skills/helper", revision: commit }],
    names: { prototype: "proto-x" },
    descriptions: { helper: "Helps well." },
    summaries: { helper: "Helper in a line" }
  }
  write(coll, {
    "plugins/p2/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p2", version: "0.2.0", description: "Two." },
    "plugins/p2/recipe.json": recipe,
    "plugins/own/plugin.json": { $schema: PLUGIN_SCHEMA, name: "own", version: "1.0.0", description: "Authored." },
    "plugins/own/skills/mine/SKILL.md": "---\nname: mine\ndescription: Mine.\n---\n"
  })

  // Without the build in the cache, a plugin made from a recipe is "not built"; list still lists.
  const fresh = tbx(["list", "--store", coll], env)
  assert.equal(fresh.status, 0)
  assert.match(fresh.stdout, /\(not built: p2; `tbx build`\)/)
  assert.equal(tbx(["build", "--store", coll], env).status, 0)
  const skills = JSON.parse(tbx(["skills", "--toolbox", "all", "--store", coll, "--json"], env).stdout)
  assert.deepEqual(skills.plugins.map((p: { name: string; skills: Array<{ name: string; summary: string }> }) => [p.name, p.skills.map((k) => `${k.name}: ${k.summary}`)]), [
    ["p2", ["helper: Helper in a line"]],
    ["own", ["mine: Mine."]]
  ])

  // A changed description is a new recipe: the old build no longer counts.
  recipe.descriptions.helper = "Helps better."
  write(coll, { "plugins/p2/recipe.json": recipe })
  assert.match(tbx(["skills", "--toolbox", "all", "--store", coll], env).stderr, /plugin p2 is not built/)
  const out = path.join(root, "out")
  assert.equal(tbx(["build", "--store", coll, "--out", out], env).status, 0)
  assert.match(fs.readFileSync(path.join(out, "p2/skills/helper/SKILL.md"), "utf8"), /^---\nname: helper\ndescription: "Helps better\."\n/)
  assert.equal(tbx(["list", "--store", coll], env).status, 0)
  assert.match(tbx(["build", "own", "--store", coll], env).stderr, /own: authored, not built from a recipe \(it has no recipe\.json\)/)
})

test("collection init, and a collection format this tbx does not know", () => {
  const root = tmpDir("tbx-init-")
  const dir = path.join(root, "c")
  const r = tbx(["collection", "init", "--dir", dir, "--name", "Mine"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(fs.readdirSync(dir).sort(), ["AGENTS.md", "catalog", "sources.json", "toolbox-collection.json"])
  assert.match(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), /^# Curating this collection\n/)
  assert.equal(tbx(["list", "--store", dir]).status, 0)
  const checked = tbx(["check", "--store", dir, "--json"])
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  assert.match(tbx(["collection", "init", "--dir", dir]).stderr, /not empty/)

  write(dir, { "toolbox-collection.json": { format: 2, id: "c-x", name: "Future" } })
  const future = tbx(["list"], { TOOLBOX_COLLECTION: dir })
  assert.equal(future.status, 1)
  assert.match(future.stderr, /collection format 2; this tbx reads format 1 \(update tbx\)/)
})
