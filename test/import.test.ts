// `tbx import <url | name>` (docs/design/sharing-collections.md, section B): a source by URL, a
// collection by URL or name, and the hint when there is no collection.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { GIT_ENV, git, write } from "./fixtures.ts"
import { storeFiles, storeFixture, tbx, tmpDir, wordsmith, wordsmithInputs } from "./helpers.ts"

const MIT = "MIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software...\n"
const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} things.\n---\n\n# ${name}\n`

/** A git repository at `dir` with these files, committed once; served blobless like a forge. */
function repo(dir: string, files: Record<string, unknown>) {
  git(path.dirname(dir), ["init", "-q", "-b", "main", dir])
  git(dir, ["config", "uploadpack.allowFilter", "true"])
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  write(dir, files)
  git(dir, ["add", "-A"])
  execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  return { url: `file://${dir}`, commit: git(dir, ["rev-parse", "HEAD"]) }
}

/** A HOME with no collection, git identity for the commit a copy makes. */
function machine(prefix: string) {
  const root = tmpDir(prefix)
  const home = path.join(root, "home")
  fs.mkdirSync(home)
  const env = {
    HOME: home, XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost"
  }
  return { root, home, env }
}

/** Every file of a folder and its bytes, to show that a refusal wrote nothing. */
const contents = (dir: string) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith(".git") && fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]))

test("import <url> of a source: listed without writing; not in the catalog, refused with the steps; imported once listed, read and allowed", () => {
  const m = machine("tbx-import-src-")
  const up = repo(path.join(m.root, "pack"), { "LICENSE": MIT, "skills/alpha/SKILL.md": skill("alpha"), "skills/beta/SKILL.md": skill("beta") })
  const coll = path.join(m.home, "toolbox-collection")

  // No collection: commands that need one say how to get one.
  assert.match(tbx(["list"], m.env).stderr, /No collection yet \(looked in .*toolbox-collection\)\. A curated one is available: `tbx import tbx`\./)

  const look = tbx(["import", up.url], m.env)
  assert.equal(look.status, 0, look.stderr)
  assert.match(look.stderr, new RegExp(`a source at ${up.url}, commit ${up.commit.slice(0, 7)}\\.`))
  assert.match(look.stdout, /^pack at [0-9a-f]{7}: 2 skills\n {2}skills\/alpha\n {2}skills\/beta\nImport a skill by its path: `tbx import file:\/\/.*pack <path>\.\.\. \[--into <plugin>\]`\./)
  assert.equal(fs.existsSync(coll), false, "listing writes nothing")

  // No import before review: nothing is created, and the steps are named.
  const refused = tbx(["import", up.url, "skills/alpha"], m.env)
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /nothing imported: file:\/\/.*pack is not in your catalog\. List it, review it, then approve what you take:\n {2}tbx catalog add file:.*pack --category <slug>\n.*\n {2}tbx catalog reviewed pack skills\/alpha\n {2}tbx catalog allow pack skills\/alpha\n {2}tbx import pack skills\/alpha/)
  assert.equal(fs.existsSync(coll), false)

  assert.equal(tbx(["collection", "init", "--dir", coll], m.env).status, 0)
  write(coll, { "catalog/categories.json": { categories: { kits: { title: "Kits" } } } })
  assert.match(tbx(["catalog", "add", up.url, "--category", "nope"], m.env).stderr, /unknown category nope/)
  const added = tbx(["catalog", "add", up.url, "--category", "kits", "--note", "Two small skills."], m.env)
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, new RegExp(`^Listed pack \\(skills\\) in ${coll}: 2 part\\(s\\) at ${up.commit.slice(0, 7)}, MIT\\.\\nWrote catalog/pack/entry\\.json, catalog/pack/upstream\\.json, sources\\.json\\. Nothing is approved`))
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(coll, "sources.json"), "utf8")).sources, { pack: { url: up.url, license: "MIT" } })
  const upstream = JSON.parse(fs.readFileSync(path.join(coll, "catalog/pack/upstream.json"), "utf8"))
  assert.deepEqual(Object.keys(upstream.parts), ["skills/alpha", "skills/beta"])
  assert.deepEqual(upstream.parts["skills/alpha"], { kind: "skill", name: "alpha", input: `git:${git(up.url.slice(7), ["rev-parse", `${up.commit}:skills/alpha`])}`, files: 1, lines: 6, check: { errors: 0, warnings: 0 } })
  assert.match(tbx(["catalog", "add", up.url, "--category", "kits"], m.env).stderr, /pack is already in the catalog/)
  assert.equal(tbx(["catalog", "refresh", "pack"], m.env).stdout, `pack: unchanged at ${up.commit.slice(0, 7)}; nothing written.\n`)

  // Listed is not enough, by id or by URL; a refusal writes nothing.
  const before = contents(coll)
  assert.match(tbx(["import", "pack", "skills/alpha"], m.env).stderr, /nothing imported: the catalog does not approve what would be taken\n {2}pack:skills\/alpha: listed, not reviewed/)
  assert.match(tbx(["import", up.url, "skills/alpha"], m.env).stderr, /pack:skills\/alpha: listed, not reviewed/)
  assert.match(tbx(["catalog", "allow", "pack", "skills/alpha"], m.env).stderr, /not reviewed: pack:skills\/alpha/)
  assert.deepEqual(contents(coll), before)

  assert.match(tbx(["catalog", "reviewed", "pack", "skills/alpha"], m.env).stdout, new RegExp(`^pack:skills/alpha: read at ${up.commit.slice(0, 7)} \\(git:[0-9a-f]{7}\\)\\n`))
  assert.match(tbx(["import", "pack", "skills/alpha"], m.env).stderr, /pack:skills\/alpha: reviewed, not approved: `tbx catalog allow pack skills\/alpha`/)
  assert.match(tbx(["catalog", "allow", "pack", "skills/alpha"], m.env).stdout, /^pack:skills\/alpha: allow at git:[0-9a-f]{7}\n/)
  const first = tbx(["import", up.url, "skills/alpha"], m.env)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, new RegExp(`^Created plugin pack 0\\.1\\.0: imported alpha from pack at ${up.commit.slice(0, 7)}\\.`))
  assert.match(tbx(["catalog", "pack", "--full"], m.env).stdout, /^pack  pack  \[skills; kits\]  1 listed, 1 read; 1 allowed\n {4}Two small skills\.\n {4}skills\/alpha  read  allow  in pack\n {4}skills\/beta  listed  pending\n/)

  // The same URL again uses the source it already is; beta needs its own approval.
  assert.match(tbx(["import", up.url, "skills/beta", "--into", "more"], m.env).stderr, /pack:skills\/beta: listed, not reviewed/)
  tbx(["catalog", "reviewed", "pack", "skills/beta"], m.env)
  tbx(["catalog", "allow", "pack", "skills/beta"], m.env)
  const second = tbx(["import", up.url, "skills/beta", "--into", "more"], m.env)
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /Created plugin more 0\.1\.0: imported beta from pack/)
  assert.match(tbx(["import", "pack", "skills/beta", "--into", "pack"], m.env).stdout, /Updated plugin pack .*: imported beta from pack/)
  const checked = tbx(["check"], m.env)
  assert.equal(checked.status, 0, checked.stdout)
})

test("catalog add writes no upstream text: descriptions and check messages stay out of the collection", () => {
  const { store } = storeFixture(undefined, "tbx-import-hygiene-")
  const m = machine("tbx-import-hyg-")
  // The repository root is a plugin: its parts are still its skills.
  const up = repo(path.join(m.root, "extra"), {
    ".claude-plugin/plugin.json": { name: "extra" },
    "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: PAID-TEXT-MARKER-51c2 says what gamma does.\n---\n\n# gamma\n",
    "skills/delta/SKILL.md": "---\nname: wrong-name\ndescription: PAID-TEXT-MARKER-51c2 again.\n---\n"
  })
  // Unknown to the catalog: refused, nothing written.
  const before = contents(store)
  assert.match(tbx(["import", up.url, "skills/gamma", "--into", "words", "--store", store], m.env).stderr, /is not in your catalog/)
  assert.deepEqual(contents(store), before)
  const added = tbx(["catalog", "add", up.url, "--category", "writing", "--access", "premium", "--store", store], m.env)
  assert.equal(added.status, 0, added.stderr)
  assert.deepEqual(Object.entries(contents(store)).filter(([, t]) => t.includes("PAID-TEXT-MARKER")).map(([f]) => f), [])
  const up2 = JSON.parse(fs.readFileSync(path.join(store, "catalog/extra/upstream.json"), "utf8"))
  assert.deepEqual(Object.keys(up2.parts).sort(), ["skills/delta", "skills/gamma"])
  assert.equal(up2.parts["skills/delta"].check.warnings + up2.parts["skills/delta"].check.errors > 0, true, "the check is counted, without its message")
  assert.equal(JSON.parse(fs.readFileSync(path.join(store, "catalog/extra/entry.json"), "utf8")).access, "premium")
})

test("import of a collection: an independent copy at a fixed commit, without adapters; its servers wait for approval; a second one is refused", () => {
  const m = machine("tbx-import-coll-")
  const words = wordsmith(m.root)
  const files = storeFiles(`file://${words.up}`, words.commit, wordsmithInputs(words.up, words.commit))
  files["adapters/vendor.json"] = { format: 1, id: "vendor" }
  files["toolbox-collection.json"] = { format: 1, id: "c-original", name: "Shared" }
  const up = repo(path.join(m.root, "shared"), files)
  // Its name, from the user's config.
  write(path.join(m.env.XDG_CONFIG_HOME, "toolbox"), { "config.json": { names: { friends: up.url } } })

  const r = tbx(["import", "friends"], m.env)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, new RegExp(`friends: a collection at ${up.url}, commit ${up.commit.slice(0, 7)} \\(the name is from your config\\)\\.`))
  const coll = path.join(m.home, "toolbox-collection")
  assert.match(r.stdout, new RegExp(`Copied collection Shared to ${coll} \\(id c-[0-9a-f]{12}, \\d+ files\\), committed as its own git repository\\.`))
  assert.match(r.stdout, /Not copied: its vendor adapters \(adapters\/vendor\.json\); tbx uses its own\./)
  assert.match(r.stdout, /Its MCP servers wait for your approval before they run/)
  assert.match(r.stdout, /Next:\n {2}tbx list\n {2}tbx use <toolbox> {4}\(in a project\)/)

  const meta = JSON.parse(fs.readFileSync(path.join(coll, "toolbox-collection.json"), "utf8")) as Record<string, unknown>
  assert.notEqual(meta.id, "c-original")
  assert.deepEqual(meta.from, { url: up.url, commit: up.commit })
  assert.equal(fs.existsSync(path.join(coll, "adapters")), false)
  assert.equal(git(coll, ["log", "--format=%s"]), `From ${up.url} at ${up.commit}`)

  // Its catalog keeps the publisher's judgments, not its approvals: the new owner decides.
  assert.match(r.stdout, /every decision is pending until you make it/)
  assert.match(r.stdout, /tbx check found \d+ problem\(s\)/)
  const entry = JSON.parse(fs.readFileSync(path.join(coll, "catalog/wordsmith/entry.json"), "utf8"))
  assert.equal(entry.parts["skills/edit"].decision.state, "pending")
  assert.equal(entry.parts["skills/edit"].decision.publisher.state, "allow")
  const project = path.join(m.root, "project")
  fs.mkdirSync(project)
  git(m.root, ["init", "-q", project])
  assert.match(tbx(["use", "design", "--project", project, "--no-trust"], m.env).stderr, /words\/skills\/edit: blocked \(not approved in the catalog: reviewed, not approved/)
  assert.match(tbx(["catalog", "allow", "wordsmith", "--publisher", "--all"], m.env).stdout, /wordsmith:skills\/edit: allow at git:[0-9a-f]{7}\nwordsmith:skills\/speak: allow/)
  tbx(["catalog", "allow", "context", "--publisher", "--all"], m.env)
  const fixed = tbx(["check"], m.env)
  assert.equal(fixed.status, 0, fixed.stdout)

  // A project: the copy's plugin server is held until approved.
  const use = tbx(["use", "design", "--project", project, "--no-trust"], m.env)
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /MCP server shapes\/geometry needs your review before it runs/)

  // One collection per user: merging comes later.
  const again = tbx(["import", up.url], m.env)
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /You already have a collection, at .*toolbox-collection\. To use this one too, follow it: `tbx collection add file:/)
})

test("import of a collection with a symbolic link is refused before anything is written", () => {
  const m = machine("tbx-import-link-")
  const dir = path.join(m.root, "linked")
  const up = repo(dir, { "toolbox-collection.json": { format: 1, id: "c-x", name: "X" }, "sources.json": { sources: {} } })
  fs.symlinkSync("/etc/passwd", path.join(dir, "notes.md"))
  git(dir, ["add", "-A"])
  execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v2"], { env: GIT_ENV })
  const r = tbx(["import", up.url], m.env)
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /a collection holds no symbolic links; found notes\.md/)
  assert.equal(fs.existsSync(path.join(m.home, "toolbox-collection")), false)
})
