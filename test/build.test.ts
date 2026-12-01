// `build`: plugins from recipes, read from a real git source cache.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { collectionBase, files, git, PLUGIN_SCHEMA, upstreamRepo, write } from "./support/fixtures.ts"
import { tbx, tmpDir } from "./support/helpers.ts"

test("build applies the recipe: rename, links, names, description, modes", () => {
  const root = tmpDir("tbx-build-")
  const { up, commit } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home"), out = path.join(root, "out")
  collectionBase(store, up, ["p1", "p2"])
  // A recorded output that differs from the build: the part is reported as adjusted.
  const part = (p: string, to: string) => ({ source: "up", path: p, to, revision: commit, output: "t1:0", importedAt: "2026-11-27" })
  write(store, {
    "plugins/p1/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p1", version: "0.1.0" },
    "plugins/p1/recipe.json": { parts: [part("skills/tdd", "skills/test-first")] },
    "plugins/p2/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p2", version: "0.1.0" },
    "plugins/p2/recipe.json": { parts: [part("skills/helper", "skills/helper")], names: { prototype: "proto-x" }, descriptions: { helper: "Helps \"well\"." } }
  })
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }
  // No cache yet: build clones the source.
  const r = tbx(["build", "--store", store, "--out", out], env)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /p1: 1 adjusted/)
  const p1 = files(path.join(out, "p1")), p2 = files(path.join(out, "p2"))
  assert.match(p1["skills/test-first/SKILL.md"]!, /^---\nname: test-first\ndescription: >-\n  Test first\./)
  assert.match(p1["skills/test-first/SKILL.md"]!, /\[helper\]\(\.\.\/\.\.\/\.\.\/p2\/skills\/helper\/README\.md\) and \[gone\]\(\.\.\/missing\/x\.md\)/)
  assert.match(p1["skills/test-first/SKILL.md"]!, /Ask `prototype` first/, "names apply only in their own plugin")
  assert.equal(p1["skills/test-first/refs/deep.md"], "Back to `test-first` via ../../../p2/skills/helper/ and **prototype**.\n")
  assert.equal(p1["skills/test-first/run.sh"], "x #!/bin/sh\necho run\n")
  assert.equal(p1["skills/test-first/alias.md"], "link:SKILL.md")
  assert.equal(p2["skills/helper/SKILL.md"], "---\nname: helper\ndescription: \"Helps \\\"well\\\".\"\n---\n\nUse `test-first` and **proto-x**. Link: ../../../p1/skills/test-first/SKILL.md\n")
  assert.equal(p2["skills/helper/README.md"], "plain\n")
  assert.equal(p1["plugin.json"], fs.readFileSync(path.join(store, "plugins/p1/plugin.json"), "utf8"))

  // The build is also in the cache, under its digest.
  const cached = fs.readdirSync(path.join(home, "xdg/toolbox/builds/p1"))
  assert.equal(cached.length, 1)
  assert.deepEqual(files(path.join(home, "xdg/toolbox/builds/p1", cached[0]!)), p1)

  // Unknown and authored plugins.
  write(store, { "plugins/own/plugin.json": { name: "own" } })
  assert.match(tbx(["build", "own", "--store", store], env).stderr, /own: authored, not built from a recipe/)
  assert.match(tbx(["build", "nope", "--store", store], env).stderr, /nope: no such plugin/)
})

test("build fetches missing blobs of a blobless cache, and never offline", () => {
  const root = tmpDir("tbx-build-blobless-")
  const { up, commit } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home")
  collectionBase(store, up, ["p2"])
  write(store, {
    "plugins/p2/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p2" },
    "plugins/p2/recipe.json": { parts: [{ source: "up", path: "skills/helper", to: "skills/helper", revision: commit, output: "t1:0" }] }
  })
  const cache = path.join(home, ".cache", "toolbox-sources")
  fs.mkdirSync(cache, { recursive: true })
  git(root, ["clone", "-q", "--bare", "--filter=blob:none", `file://${up}`, path.join(cache, "up.git")])
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }

  const offline = tbx(["build", "--store", store, "--offline"], env)
  assert.equal(offline.status, 1)
  assert.match(offline.stdout, /blocked  skills\/helper \(up\): 2 files are not in the cache \(offline\)/)
  assert.match(offline.stderr, /not built: p2/)

  const online = tbx(["build", "--store", store], env)
  assert.equal(online.status, 0, online.stderr)
  assert.match(online.stdout, /p2: 1 adjusted/)

  // A revision that exists nowhere is blocked, after one fetch of the branches.
  write(store, { "plugins/p2/recipe.json": { parts: [{ source: "up", path: "skills/helper", to: "skills/helper", revision: "f".repeat(40) }] } })
  const gone = tbx(["build", "--store", store], env)
  assert.equal(gone.status, 1)
  assert.match(gone.stdout, /blocked  skills\/helper \(up\): commit fffffff is not in the cache or upstream/)
})
