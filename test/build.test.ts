// `build`: plugins from recipes (here, a legacy store's upstream.json and adapt.json), read
// from a real git source cache. With LEGACY_TOOLBOX, the legacy CLI imports the skills first and
// the build must reproduce its plugin folders byte for byte.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { legacy, legacySkip, tbx, tmpDir } from "./helpers.ts"

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", GIT_CONFIG_NOSYSTEM: "1" }
const git = (dir: string, args: Array<string>) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim()
const write = (root: string, files: Record<string, unknown>) => {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2))
  }
}
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

/** An upstream repository with two skills that link to each other, a script and a link. */
function upstreamRepo(root: string) {
  const up = path.join(root, "upstream")
  git(root, ["init", "-q", "-b", "main", up])
  git(up, ["config", "uploadpack.allowFilter", "true"])
  git(up, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  write(up, {
    "skills/tdd/SKILL.md": "---\nname: tdd\ndescription: >-\n  Test first.\n  Over two lines.\n---\n\n# tdd\n\nSee [helper](../helper/README.md) and [gone](../missing/x.md).\nAsk `prototype` first.\n",
    "skills/tdd/run.sh": "#!/bin/sh\necho run\n",
    "skills/tdd/refs/deep.md": "Back to `tdd` via ../helper/ and **prototype**.\n",
    "skills/helper/SKILL.md": "---\nname: helper\ndescription: Helps.\n---\n\nUse `tdd` and **prototype**. Link: ../tdd/SKILL.md\n",
    "skills/helper/README.md": "plain\n"
  })
  fs.chmodSync(path.join(up, "skills/tdd/run.sh"), 0o755)
  fs.symlinkSync("SKILL.md", path.join(up, "skills/tdd/alias.md"))
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"])
  return { up, commit: git(up, ["rev-parse", "HEAD"]) }
}

function storeBase(store: string, up: string) {
  write(store, {
    "definitions/all.json": { name: "all", plugins: ["p1", "p2"] },
    "sources.json": { sources: { up: { url: `file://${up}`, license: "MIT" } } }
  })
  fs.mkdirSync(path.join(store, "plugins"), { recursive: true })
}

const files = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p)
      if (e.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(p)}`
      else if (e.isDirectory()) walk(p)
      else if (!["upstream.json", "adapt.json"].includes(e.name)) out[rel] = `${(fs.statSync(p).mode & 0o111) ? "x " : ""}${fs.readFileSync(p, "utf8")}`
    }
  }
  walk(dir)
  return out
}

test("build applies the recipe: rename, links, names, description, modes", () => {
  const root = tmpDir("tbx-build-")
  const { up, commit } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home"), out = path.join(root, "out")
  storeBase(store, up)
  const part = (p: string, local: string) => ({ source: "up", path: p, commit, local, importedAt: "2026-11-27", hash: "0000000000000000" })
  write(store, {
    "plugins/p1/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p1", version: "0.1.0" },
    "plugins/p1/upstream.json": { parts: [part("skills/tdd", "skills/test-first")] },
    "plugins/p2/plugin.json": { $schema: PLUGIN_SCHEMA, name: "p2", version: "0.1.0" },
    "plugins/p2/upstream.json": { parts: [part("skills/helper", "skills/helper")] },
    "plugins/p2/adapt.json": { names: { prototype: "proto-x" }, descriptions: { helper: "Helps \"well\"." } }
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
  storeBase(store, up)
  write(store, {
    "definitions/all.json": { name: "all", plugins: ["p2"] },
    "plugins/p2/plugin.json": { name: "p2" },
    "plugins/p2/upstream.json": { parts: [{ source: "up", path: "skills/helper", commit, local: "skills/helper", hash: "0000000000000000" }] }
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
  write(store, { "plugins/p2/upstream.json": { parts: [{ source: "up", path: "skills/helper", commit: "f".repeat(40), local: "skills/helper", hash: "0000000000000000" }] } })
  const gone = tbx(["build", "--store", store], env)
  assert.equal(gone.status, 1)
  assert.match(gone.stdout, /blocked  skills\/helper \(up\): commit fffffff is not in the cache or upstream/)
})

test("build reproduces the legacy import byte for byte", { skip: legacySkip }, () => {
  const root = tmpDir("tbx-build-parity-")
  const { up } = upstreamRepo(root)
  const store = path.join(root, "store"), home = path.join(root, "home"), out = path.join(root, "out")
  storeBase(store, up)
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "xdg") }
  for (const args of [["import", "up", "skills/tdd", "--into", "p1", "--as", "test-first"], ["import", "up", "skills/helper", "--into", "p2"]]) {
    const r = legacy(args, store, env)
    assert.equal(r.status, 0, r.stderr)
  }
  write(store, { "plugins/p2/adapt.json": { names: { prototype: "proto-x" }, descriptions: { helper: "Helps \"well\"." } } })
  assert.equal(legacy(["adapt", "p2"], store, env).status, 0)

  const r = tbx(["build", "--store", store, "--out", out, "--offline"], env)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.split("\n").filter((l) => l.startsWith("  ")).join("\n"), "", "every part exact")
  for (const p of ["p1", "p2"]) assert.deepEqual(files(path.join(out, p)), files(path.join(store, "plugins", p)))
})
