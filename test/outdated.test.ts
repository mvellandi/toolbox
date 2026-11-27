// `outdated` against a store whose source cache is a real git repository with upstream changes.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { legacy, legacySkip, storeFiles, tbx, tmpDir } from "./helpers.ts"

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
// The hash upstream.json records, computed here independently of the CLI.
const treeHash = (dir: string) => {
  const files: Array<string> = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk : (p: string) => files.push(p))(path.join(d, e.name))
  }
  walk(dir)
  const h = createHash("sha256")
  for (const f of files.sort()) h.update(path.relative(dir, f) + "\0").update(fs.readFileSync(f)).update("\0")
  return h.digest("hex").slice(0, 16)
}
const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

/** A store with plugin `p1` imported from source `up` at v1, and upstream at v2 with changes. */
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

  // The store took alpha, beta, gamma and delta-old at v1.
  const files = storeFiles()
  for (const [rel, text] of Object.entries(v1Files)) if (rel.startsWith("skills/")) files[`plugins/p1/${rel}`] = text
  files["plugins/p1/plugin.json"] = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "p1", version: "1.0.0" }
  files["plugins/p1/adapt.json"] = { shorts: { beta: "Beta in a line" } }
  files["sources.json"] = { sources: { up: { url: `file://${upstream}`, license: "MIT" }, never: { url: "https://example.com/never" }, paid: { api: "aiforui", protected: true } } }
  files["servers/tool.json"] = { name: "tool", description: "A pinned stdio server.", server: { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] } }
  files["CATALOG.md"] = `# Catalog\n\n## Test\n\n### Upstream\n\n- **id:** \`up\`\n- **kind:** skills\n- **reviewed:** 2026-11-01 at commit \`${v1.slice(0, 7)}\`\n`
  for (const [rel, content] of Object.entries(files)) write(store, { [rel]: typeof content === "string" ? content : JSON.stringify(content, null, 2) })
  const part = (name: string) => ({ source: "up", path: `skills/${name}`, commit: v1, local: `skills/${name}`, importedAt: "2026-11-01", hash: treeHash(path.join(store, "plugins/p1/skills", name)) })
  write(store, { "plugins/p1/upstream.json": JSON.stringify({ parts: ["alpha", "beta", "gamma", "delta-old"].map(part) }, null, 2) })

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
  // gamma was also edited in the store.
  fs.appendFileSync(path.join(store, "plugins/p1/skills/gamma/SKILL.md"), "Local note.\n")

  const cache = path.join(home, ".cache", "toolbox-sources")
  fs.mkdirSync(cache, { recursive: true })
  git(root, ["clone", "-q", "--bare", ...(blobless ? ["--filter=blob:none"] : []), `file://${upstream}`, path.join(cache, "up.git")])
  write(cache, { "npm.json": JSON.stringify({ "@example/tool": { latest: "1.1.0", published: new Date(Date.now() - 3 * 86400000).toISOString() } }) })
  return { store, home, cache, v1, v2 }
}

test("outdated: classes from the source cache: ready, needs review, blocked, kept; servers; catalog; not fetched", () => {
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
  assert.equal(skill("gamma").local, "changed")
  assert.deepEqual(skill("gamma").codeChanged, ["run.sh"])
  assert.equal(skill("gamma").class, "blocked")
  assert.equal(skill("delta-old").upstream, "removed")
  assert.equal(skill("delta-old").class, "kept")
  assert.deepEqual(skill("beta").licenseChanged, ["skills/beta/LICENSE"])
  assert.equal(skill("alpha").licenseChanged, undefined)
  const cat = rows.find((x: { kind: string }) => x.kind === "catalog")
  assert.deepEqual([cat.state, cat.added, cat.removed, cat.changed, cat.license], ["newer", ["skills/epsilon"], ["skills/delta-old"], ["skills/alpha", "skills/beta", "skills/gamma"], ["skills/beta/LICENSE"]])
  assert.deepEqual(rows.find((x: { kind: string }) => x.kind === "server"), {
    kind: "server", id: "tool", package: "@example/tool", pinned: "1.0.0", latest: "1.1.0", latestAgeDays: 3, state: "newer", class: "ready"
  })
  assert.deepEqual(rows.find((x: { kind: string }) => x.kind === "adapter"), {
    kind: "adapter", source: "paid", package: "@aiforui/install", readVersion: "0.1.7", latest: null, state: "unknown"
  })
  const text = tbx(["outdated", "--store", s.store], { HOME: s.home }).stdout
  assert.match(text, /^ready {8}p1\/skills\/alpha\tup [0-9a-f]{7}\.\.[0-9a-f]{7}\ttext only\n/)
  assert.match(text, /\nnot fetched {2}never\trun `tbx update`\n/)
  assert.match(text, /\nUpgradable: 2 ready, 1 needs review, 1 blocked by local edits\. Details: `tbx outdated`; apply: `tbx upgrade`\./)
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

test("outdated: same output as the legacy CLI", { skip: legacySkip }, () => {
  const s = sourcedStore()
  for (const args of [["outdated"], ["outdated", "--json"]]) {
    const a = legacy(args, s.store, { HOME: s.home }), b = tbx([...args, "--store", s.store], { HOME: s.home })
    assert.equal(b.status, a.status, `${args.join(" ")}: exit code`)
    assert.equal(b.stdout, a.stdout, `${args.join(" ")}: output`)
  }
})
