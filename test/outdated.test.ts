// `outdated` against a collection whose source cache is a real git repository with upstream changes.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { sourceEntry, storeFiles, tbx, tmpDir } from "./support/helpers.ts"

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", GIT_CONFIG_NOSYSTEM: "1" }
const git = (dir: string, args: Array<string>) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim()
const write = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
}
const commit = (dir: string, msg: string) => {
  git(dir, ["add", "-A"])
  git(dir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", msg])
  return git(dir, ["rev-parse", "HEAD"])
}
const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

/** A collection with plugin `p1` imported from source `up` at v1, and upstream at v2 with changes. */
function sourcedStore({ blobless = false } = {}) {
  const root = tmpDir("tbx-outdated-")
  const upstream = path.join(root, "upstream"), home = path.join(root, "home"), store = path.join(root, "store")
  git(root, ["init", "-q", "-b", "main", upstream])
  git(upstream, ["config", "uploadpack.allowFilter", "true"])
  const v1Files = {
    "LICENSE": "MIT v1\n",
    "skills/alpha/SKILL.md": skillMd("alpha", "Alpha does a job."),
    "skills/alpha/notes.md": "notes v1\n",
    "skills/beta/SKILL.md": skillMd("beta", "Beta does the second job."),
    "skills/gamma/SKILL.md": skillMd("gamma", "Gamma does the third job."),
    "skills/delta-old/SKILL.md": skillMd("delta-old", "Removed later.")
  }
  write(upstream, v1Files)
  const v1 = commit(upstream, "v1")

  // The collection took alpha, beta, gamma and delta-old at v1 (words' source is not a source here).
  const files = storeFiles("file:///nowhere", "0".repeat(40))
  files["plugins/p1/plugin.json"] = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "p1", version: "1.0.0" }
  const part = (name: string) => ({ source: "up", path: `skills/${name}`, to: `skills/${name}`, revision: v1, importedAt: "2026-11-01" })
  files["plugins/p1/recipe.json"] = { parts: ["alpha", "beta", "gamma", "delta-old"].map(part), summaries: { beta: "Beta in a line" } }
  // The sources here: up, never (not fetched) and paid; wordsmith and fresh are left out.
  for (const f of ["catalog/wordsmith/entry.json", "catalog/wordsmith/review.md", "catalog/fresh/entry.json", "catalog/overlaps/editing.json"]) delete files[f]
  files["catalog/never/entry.json"] = sourceEntry("never", { git: "https://example.com/never" })
  files["catalog/paid/entry.json"] = sourceEntry("paid", { api: "aiforui" })
  files["servers/tool.json"] = { name: "tool", description: "A pinned stdio server.", server: { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] } }
  files["catalog/up/entry.json"] = { id: "up", title: "Upstream", kind: "skills", locator: { git: `file://${upstream}` }, categories: ["test"], listed: { date: "2026-11-01" }, parts: { "skills/alpha": { review: { date: "2026-11-01", commit: v1 } } } }
  for (const [rel, content] of Object.entries(files)) write(store, { [rel]: typeof content === "string" ? content : JSON.stringify(content, null, 2) })

  // Upstream v2: alpha text, beta description, gamma gets a script, delta-old removed, a new skill, license.
  write(upstream, {
    "skills/beta/LICENSE": "Beta's own terms\n",
    "skills/alpha/notes.md": "notes v2\n",
    "skills/beta/SKILL.md": skillMd("beta", "Beta now does something else."),
    "skills/gamma/run.sh": "echo hi\n",
    "skills/epsilon/SKILL.md": skillMd("epsilon", "New upstream.")
  })
  fs.rmSync(path.join(upstream, "skills/delta-old"), { recursive: true })
  const v2 = commit(upstream, "v2")

  const cache = path.join(home, ".cache", "toolbox-sources")
  fs.mkdirSync(cache, { recursive: true })
  git(root, ["clone", "-q", "--bare", ...(blobless ? ["--filter=blob:none"] : []), `file://${upstream}`, path.join(cache, "up.git")])
  write(cache, { "npm.json": JSON.stringify({ "@example/tool": { latest: "1.1.0", published: new Date(Date.now() - 3 * 86400000).toISOString() } }) })
  return { store, home, cache, v1, v2 }
}

test("outdated: classes from the source cache: ready, needs review, kept; servers; catalog; not fetched", () => {
  const s = sourcedStore()
  const r = tbx(["outdated", "--store", s.store, "--json"], { HOME: s.home })
  assert.equal(r.status, 0, r.stderr)
  const rows = JSON.parse(r.stdout)
  const skill = (name: string) => rows.find((x: { part?: string }) => x.part === `skills/${name}`)
  assert.deepEqual(rows[0], { kind: "source", source: "never", state: "not-fetched" })
  assert.equal(skill("alpha").class, "ready")
  assert.equal(skill("alpha").upstream, "changed")
  assert.deepEqual(skill("beta").adaptStale, ["shorts"])
  assert.equal(skill("beta").class, "review")
  assert.deepEqual(skill("gamma").codeChanged, ["run.sh"])
  assert.equal(skill("gamma").class, "review")
  assert.equal(skill("delta-old").upstream, "removed")
  assert.equal(skill("delta-old").class, "kept")
  assert.deepEqual(skill("beta").licenseChanged, ["skills/beta/LICENSE"])
  assert.equal(skill("alpha").licenseChanged, undefined)
  const cat = rows.find((x: { kind: string }) => x.kind === "catalog")
  assert.deepEqual([cat.state, cat.added, cat.removed, cat.changed, cat.license], ["newer", ["skills/epsilon"], ["skills/delta-old"], ["skills/alpha", "skills/beta", "skills/gamma"], ["skills/beta/LICENSE"]])
  assert.deepEqual(rows.find((x: { kind: string }) => x.kind === "server"), {
    kind: "server", id: "tool", package: "@example/tool", pinned: "1.0.0", latest: "1.1.0", latestAgeDays: 3, state: "newer", class: "review"
  })
  assert.deepEqual(rows.find((x: { kind: string }) => x.kind === "adapter"), {
    kind: "adapter", source: "paid", package: "@aiforui/install", readVersion: "0.1.7", latest: null, state: "unknown"
  })
  const text = tbx(["outdated", "--store", s.store], { HOME: s.home }).stdout
  assert.match(text, /^ready {8}p1\/skills\/alpha\tup [0-9a-f]{7}\.\.[0-9a-f]{7}\ttext only\n/)
  assert.match(text, /\nnot fetched {2}never\trun `tbx update`\n/)
  assert.match(text, /\nUpgradable: 1 ready, 3 need review\.\nApply what is ready: `tbx upgrade` \(it asks first; `--yes` once the user approved\)\.\nNeeds review: p1\/skills\/beta, p1\/skills\/gamma, servers\/tool\.json\. Read it: `tbx upgrade --preview --diff`; then apply what you approve, by plugin or server name: `tbx upgrade --reviewed p1 tool`\.\n/)
  assert.match(text, /\nFor the catalog review pass \(upgrades do not need it\):\ncatalog {6}up\t/)
  assert.doesNotMatch(text, /^up to date /m)
})

test("outdated: stays offline; a description not in a blobless cache needs review instead of a silent pass", () => {
  const s = sourcedStore({ blobless: true })
  const repo = path.join(s.cache, "up.git")
  const missing = () => git(repo, ["rev-list", "--objects", "--missing=print", "--all"]).split("\n").filter((l) => l.startsWith("?")).length
  const before = missing()
  assert.ok(before > 0, "the cache is blobless")
  // A fake npm that records any call: outdated must not ask the registry either.
  const bin = path.join(s.home, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho called >> ${JSON.stringify(path.join(s.home, "npm-called"))}\n`, { mode: 0o755 })
  const r = tbx(["outdated", "--store", s.store, "--json"], { HOME: s.home, PATH: `${bin}${path.delimiter}${process.env.PATH}` })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(missing(), before, "no object was downloaded")
  assert.ok(!fs.existsSync(path.join(s.home, "npm-called")), "npm was not called")
  const beta = JSON.parse(r.stdout).find((x: { part?: string }) => x.part === "skills/beta")
  assert.deepEqual(beta.adaptUnreadable, ["shorts"])
  assert.equal(beta.class, "review")
  // Tree comparison needs no file contents: alpha is still seen as changed.
  assert.equal(JSON.parse(r.stdout).find((x: { part?: string }) => x.part === "skills/alpha").upstream, "changed")
})
