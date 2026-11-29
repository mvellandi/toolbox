// `tbx import <url | name>` (docs/design/sharing-collections.md, section B): a source by URL, a
// collection by URL or name, and the hint when there is no collection.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { GIT_ENV, git, write } from "./fixtures.ts"
import { storeFiles, storeFixture, tbx, tmpDir, wordsmith } from "./helpers.ts"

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

test("import <url> of a source: lists it without writing; with paths, creates a collection, adds the source with its license, imports", () => {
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

  const first = tbx(["import", up.url, "skills/alpha"], m.env)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, new RegExp(`Created a collection at ${coll}\\.\\nAdded source pack \\(MIT, from LICENSE\\)\\.\\nCreated plugin pack 0\\.1\\.0: imported alpha from pack at ${up.commit.slice(0, 7)}\\.`))
  const sources = JSON.parse(fs.readFileSync(path.join(coll, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  assert.deepEqual(sources.sources, { pack: { url: up.url, license: "MIT" } })

  // The same URL again uses the source it already is; so does its id.
  const second = tbx(["import", up.url, "skills/beta", "--into", "more"], m.env)
  assert.equal(second.status, 0, second.stderr)
  assert.doesNotMatch(second.stdout, /Added source/)
  assert.match(second.stdout, /Created plugin more 0\.1\.0: imported beta from pack/)
  assert.match(tbx(["import", "pack", "skills/beta", "--into", "pack"], m.env).stdout, /Updated plugin pack .*: imported beta from pack/)
})

test("import <url> into a reviewed collection: the source gets a pending catalog entry that check reports", () => {
  const { store } = storeFixture(undefined, "tbx-import-reviewed-")
  const m = machine("tbx-import-rev-")
  const up = repo(path.join(m.root, "extra"), { "skills/gamma/SKILL.md": skill("gamma") })
  const r = tbx(["import", up.url, "skills/gamma", "--into", "words", "--store", store], m.env)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /CATALOG\.md: added extra as pending review/)
  assert.match(r.stdout, /Added source extra \(license unknown: nothing recorded\)\./)
  const catalog = fs.readFileSync(path.join(store, "CATALOG.md"), "utf8")
  assert.match(catalog, /\n## Pending review\n\n### extra\n\n- \*\*id:\*\* `extra`\n- \*\*url:\*\* file:\/\/.*\n- \*\*kind:\*\* skills\n- \*\*license:\*\* unknown\n- \*\*verdict:\*\* pending\n/)
  assert.match(tbx(["check", "--store", store], m.env).stdout, /CATALOG\.md: extra: pending review/)
})

test("import of a collection: an independent copy at a fixed commit, without adapters; its servers wait for approval; a second one is refused", () => {
  const m = machine("tbx-import-coll-")
  const words = wordsmith(m.root)
  const files = storeFiles(`file://${words.up}`, words.commit)
  files["adapters/vendor.json"] = { format: 1, id: "vendor" }
  files["toolbox-collection.json"] = { format: 1, id: "c-original", name: "Shared", publish: ["docs"] }
  const up = repo(path.join(m.root, "shared"), files)
  // Its name, from the user's config.
  write(path.join(m.env.XDG_CONFIG_HOME, "toolbox"), { "config.json": { collections: { friends: up.url } } })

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
  assert.equal(meta.publish, undefined)
  assert.equal(fs.existsSync(path.join(coll, "adapters")), false)
  assert.equal(git(coll, ["log", "--format=%s"]), `From ${up.url} at ${up.commit}`)

  // A project: the copy's plugin server is held until approved.
  const project = path.join(m.root, "project")
  fs.mkdirSync(project)
  git(m.root, ["init", "-q", project])
  const use = tbx(["use", "design", "--project", project, "--no-trust"], m.env)
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /MCP server shapes\/geometry needs your review before it runs/)

  // One collection per user: merging comes later.
  const again = tbx(["import", up.url], m.env)
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /You already have a collection, at .*toolbox-collection\. Merging collections comes later/)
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
