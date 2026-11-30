// Several collections read together (docs/design/sharing-collections.md, F): folders of the
// user's, and followed URLs; changes go to the collection that holds an item.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { GIT_ENV, git, write } from "./fixtures.ts"
import { approved, inputOf, storeFixture, tbx, tmpDir } from "./helpers.ts"

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

/** A HOME, a config folder and a git project. */
function machine(prefix: string) {
  const root = tmpDir(prefix)
  const project = path.join(root, "project")
  fs.mkdirSync(project)
  execFileSync("git", ["init", "-q", project], { env: GIT_ENV })
  const env = {
    HOME: path.join(root, "home"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost"
  }
  fs.mkdirSync(env.HOME, { recursive: true })
  const config = (c: unknown) => write(path.join(env.XDG_CONFIG_HOME, "toolbox"), { "config.json": c })
  return { root, project, env, config }
}

/** A second, personal collection: an authored plugin `notes`, and a toolbox `mine` that also uses the shared `words`. */
function personal(root: string) {
  const dir = path.join(root, "personal")
  write(dir, {
    "toolbox-collection.json": { format: 1, id: "c-personal", name: "Personal" },
    "sources.json": { sources: {} },
    "plugins/notes/plugin.json": { $schema: PLUGIN_SCHEMA, name: "notes", version: "0.1.0", description: "Notes." },
    "plugins/notes/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot things down.\n---\n",
    "toolboxes/mine.json": { name: "mine", plugins: ["notes", "words"] }
  })
  return dir
}

const receipt = (project: string) =>
  JSON.parse(fs.readFileSync(path.join(project, ".agents/toolbox.receipt.json"), "utf8")) as {
    collections?: Array<{ id: string }>
    plugins: Array<{ name: string; collection?: string }>
  }

test("two folders read together: list, a toolbox across both, check, and changes in the collection that holds each item", () => {
  const { store: shared } = storeFixture(undefined, "tbx-two-")
  const m = machine("tbx-two-machine-")
  const mine = personal(m.root)
  m.config({ collections: [shared, mine] })
  const run = (args: Array<string>) => tbx(args, m.env)

  const list = run(["list"])
  assert.equal(list.status, 0, list.stderr)
  assert.deepEqual(list.stdout.split("\n").filter((l) => l.includes("\t")).map((l) => l.split("\t")[0]), ["design", "empty", "mine", "writing"])
  assert.match(run(["collection", "list"]).stdout, new RegExp(`^${shared}\\t3 toolbox\\(es\\)\\t2 source\\(s\\)\\n${mine}\\t1 toolbox\\(es\\)\\t0 source\\(s\\)\\n$`))

  const use = run(["use", "mine", "--project", m.project, "--no-trust"])
  assert.equal(use.status, 0, use.stderr)
  const r = receipt(m.project)
  assert.deepEqual(r.plugins.map((p) => `${p.name} ${p.collection}`), ["notes c-personal", "words c-test"])
  assert.deepEqual(r.collections?.map((c) => c.id), ["c-test", "c-personal"])

  // check: a toolbox may use another collection's plugin, and a plugin used only there is not "in no toolbox".
  const check = run(["check"])
  assert.equal(check.status, 0, check.stdout + check.stderr)
  assert.match(check.stdout, new RegExp(`${mine}: no problems\\.`))

  // Changes go where the item is; new ones where --in says.
  assert.equal(run(["add-plugin", "mine", "shapes"]).status, 0)
  assert.deepEqual((JSON.parse(fs.readFileSync(path.join(mine, "toolboxes/mine.json"), "utf8")) as { plugins: Array<string> }).plugins, ["notes", "words", "shapes"])
  const created = run(["create", "jotting", "--plugins", "notes,words", "--in", "personal"])
  assert.equal(created.status, 0, created.stderr)
  assert.match(created.stdout, new RegExp(`Created toolboxes/jotting\\.json in ${mine}`))
  assert.equal(fs.existsSync(path.join(shared, "toolboxes/jotting.json")), false)
  assert.match(run(["create", "x", "--plugins", "notes", "--in", "elsewhere"]).stderr, /--in elsewhere: no listed collection matches/)

  // Names are unique across collections.
  write(mine, { "toolboxes/writing.json": { name: "writing", plugins: ["notes"] } })
  const clash = run(["check"])
  assert.notEqual(clash.status, 0)
  assert.match(clash.stdout, new RegExp(`error: toolbox writing is also in ${shared}; names must be unique across the listed collections`))
})

test("a followed collection: cloned at add, read-only, its premium sources and servers reported, refreshed by update", () => {
  const { store: shared } = storeFixture((files) => {
    const sources = (files["sources.json"] as { sources: Record<string, unknown> }).sources
    sources.vendor = { api: "aiforui", license: "proprietary", access: "premium" }
    files["plugins/paid/plugin.json"] = { $schema: PLUGIN_SCHEMA, name: "paid", version: "0.1.0" }
    files["plugins/paid/recipe.json"] = { parts: [{ source: "vendor", path: "alpha", to: "skills/alpha", revision: "snap-1" }] }
    files["toolboxes/paid.json"] = { name: "paid", plugins: ["paid"] }
  }, "tbx-followed-")
  git(path.dirname(shared), ["init", "-q", "-b", "main", shared])
  git(shared, ["add", "-A"])
  execFileSync("git", ["-C", shared, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  const m = machine("tbx-followed-machine-")
  const bin = path.join(m.root, "bin")
  for (const n of ["security", "secret-tool"]) write(bin, { [n]: "#!/usr/bin/env node\nprocess.exit(44)\n" })
  for (const n of ["security", "secret-tool"]) fs.chmodSync(path.join(bin, n), 0o755)
  const env = { ...m.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const run = (args: Array<string>) => tbx(args, env)
  const mine = personal(m.root)
  m.config({ collections: [mine] })
  const url = `file://${shared}`

  const added = run(["collection", "add", url])
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, /Added file:\/\/.* to the collections in .*config\.json\./)
  assert.match(added.stdout, /followed: file:\/\/.*: 4 toolbox\(es\): design, empty, paid, writing\./)
  assert.match(added.stdout, /vendor: premium, no token here; its parts in 1 plugin\(s\) will be left out \(`tbx source token vendor` once you have access\)\./)
  assert.match(run(["collection", "add", url]).stderr, /is listed already/)
  assert.match(run(["collection", "list"]).stdout, /followed: file:\/\//)

  // Read-only: changes are refused; its servers wait for approval.
  assert.match(run(["add-plugin", "design", "notes"]).stderr, /toolbox design is in a collection you follow \(file:\/\/.*\): change it upstream, or make an editable copy with `tbx import`/)
  const use = run(["use", "design", "--project", m.project, "--no-trust"])
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /MCP server shapes\/geometry needs your review before it runs/)

  // Upstream changes arrive with update.
  write(shared, { "toolboxes/later.json": { name: "later", plugins: ["words"] } })
  git(shared, ["add", "-A"])
  execFileSync("git", ["-C", shared, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v2"], { env: GIT_ENV })
  assert.doesNotMatch(run(["list"]).stdout, /^later\t/m)
  const update = run(["update"])
  assert.match(update.stdout, /Followed collection file:\/\/.*: updated\./)
  assert.match(run(["list"]).stdout, /^later\t/m)

  assert.match(run(["collection", "remove", url]).stdout, /Removed file:\/\/.* from the collections/)
  assert.doesNotMatch(run(["list"]).stdout, /^design\t/m)
})

test("a collection tbx cannot read says so; import takes a local git folder and points a plain folder to collection add", () => {
  const m = machine("tbx-unreadable-")
  const gone = run(["collection", "add", `file://${path.join(m.root, "no-such-repo")}`])
  function run(args: Array<string>) {
    return tbx(args, m.env)
  }
  assert.notEqual(gone.status, 0)
  assert.match(gone.stderr, /cannot read file:\/\/.*no-such-repo: it is private, or you have no access, or it does not exist\. Ask its owner for access, or use a local folder\./)

  const plain = path.join(m.root, "plain")
  write(plain, { "toolbox-collection.json": { format: 1, id: "c-plain", name: "Plain" }, "sources.json": { sources: {} } })
  assert.match(run(["import", plain]).stderr, /is not a git repository\. To use a folder as it is, add it to your collections: `tbx collection add /)

  git(m.root, ["init", "-q", "-b", "main", plain])
  git(plain, ["add", "-A"])
  execFileSync("git", ["-C", plain, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  const copy = run(["import", plain])
  assert.equal(copy.status, 0, copy.stderr)
  assert.match(copy.stdout, /Copied collection Plain to .*toolbox-collection/)
})

test("review fixes: import follows the plugin's collection, ambiguous names stop an install, a move keeps other collections' toolboxes whole", () => {
  const { store: shared } = storeFixture(undefined, "tbx-fixes-")
  const m = machine("tbx-fixes-machine-")
  const mine = personal(m.root)
  m.config({ collections: [mine, shared] })
  const run = (args: Array<string>) => tbx(args, m.env)

  // A new source for a plugin of the second collection goes into that collection.
  const extra = path.join(m.root, "extra")
  git(m.root, ["init", "-q", "-b", "main", extra])
  git(extra, ["config", "uploadpack.allowFilter", "true"])
  write(extra, { "skills/gamma/SKILL.md": "---\nname: gamma\ndescription: Gamma.\n---\n" })
  git(extra, ["add", "-A"])
  execFileSync("git", ["-C", extra, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  // Listed in the collection that holds the plugin; listing it in another would split the recipe from its source.
  write(mine, { "catalog/categories.json": { categories: { writing: { title: "Writing" } } } })
  assert.equal(run(["catalog", "add", `file://${extra}`, "--category", "writing", "--in", "personal"]).status, 0)
  run(["catalog", "reviewed", "extra", "skills/gamma"])
  run(["catalog", "allow", "extra", "skills/gamma"])
  assert.match(run(["import", `file://${extra}`, "skills/gamma", "--into", "words"]).stderr, /plugin words is in .*, source extra in .*personal: a recipe takes parts from its own collection's sources/)
  assert.match(run(["catalog", "add", `file://${extra}`, "--category", "writing", "--in", "store"]).stderr, /extra is already in the catalog of .*personal/)
  fs.rmSync(path.join(mine, "catalog/extra"), { recursive: true })
  write(mine, { "sources.json": { sources: {} } })
  assert.equal(run(["catalog", "add", `file://${extra}`, "--category", "writing", "--in", "store"]).status, 0)
  run(["catalog", "reviewed", "extra", "skills/gamma"])
  run(["catalog", "allow", "extra", "skills/gamma"])
  const imported = run(["import", `file://${extra}`, "skills/gamma", "--into", "words"])
  assert.equal(imported.status, 0, imported.stderr)
  assert.ok("extra" in (JSON.parse(fs.readFileSync(path.join(shared, "sources.json"), "utf8")) as { sources: object }).sources)
  assert.deepEqual((JSON.parse(fs.readFileSync(path.join(mine, "sources.json"), "utf8")) as { sources: object }).sources, {})
  assert.equal(fs.existsSync(path.join(mine, "plugins/words")), false)

  // Moving every skill out of words would remove it; mine (in the other collection) uses it.
  const move = run(["move", "words", "edit", "voice", "gamma", "--into", "elsewhere"])
  assert.notEqual(move.status, 0)
  assert.match(move.stderr, /moving every skill out removes words, which toolboxes in another collection use: mine \(/)
  assert.ok(fs.existsSync(path.join(shared, "plugins/words/recipe.json")))

  // A name in both collections: the install refuses and changes nothing.
  write(mine, { "toolboxes/writing.json": { name: "writing", plugins: ["notes"] } })
  const use = run(["use", "writing", "--project", m.project, "--no-trust"])
  assert.notEqual(use.status, 0)
  assert.match(use.stderr, /these names are in more than one listed collection, so tbx will not choose:\n {2}toolbox writing: .* and /)
  assert.equal(fs.existsSync(path.join(m.project, ".agents")), false)
})

test("review fixes: a followed collection is never upgraded; a config alone is enough for update; failures show in JSON and the exit code", () => {
  const { store: shared } = storeFixture(undefined, "tbx-follow-fixes-")
  git(path.dirname(shared), ["init", "-q", "-b", "main", shared])
  git(shared, ["add", "-A"])
  execFileSync("git", ["-C", shared, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  const m = machine("tbx-follow-fixes-machine-")
  const run = (args: Array<string>) => tbx(args, m.env)
  const url = `file://${shared}`
  m.config({ collections: [url] })

  // Listed but not downloaded: update downloads it.
  assert.match(run(["list"]).stderr, /not downloaded yet: run `tbx update`/)
  const update = run(["update"])
  assert.equal(update.status, 0, update.stderr)
  assert.match(update.stderr, /Downloaded followed collection file:\/\//)
  assert.match(run(["list"]).stdout, /^writing\t/m)

  // Never upgraded here, alone or with others.
  assert.match(run(["upgrade", "words"]).stderr, /this collection is one you follow \(file:\/\/.*\): it changes upstream/)
  const mine = personal(m.root)
  m.config({ collections: [mine, url] })
  assert.match(run(["upgrade", "words"]).stderr, /words is in a collection you follow \(file:\/\/.*\): it changes upstream/)

  // The origin goes away: update says so in JSON and fails.
  fs.renameSync(shared, `${shared}-gone`)
  const offline = run(["update", "--json"])
  assert.notEqual(offline.status, 0)
  const out = JSON.parse(offline.stdout) as { followed: Array<{ url: string; updated: boolean; error?: string }> }
  assert.deepEqual(out.followed.map((f) => [f.url, f.updated]), [[url, false]])
  assert.match(out.followed[0]!.error ?? "", /cannot read file:\/\//)
})

test("review fixes: a source id that now names another repository is fetched again, not read from the old cache", () => {
  const { store } = storeFixture(undefined, "tbx-reuse-")
  const m = machine("tbx-reuse-machine-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  assert.equal(run(["build", "words"]).status, 0)
  const other = path.join(m.root, "other")
  git(m.root, ["init", "-q", "-b", "main", other])
  git(other, ["config", "uploadpack.allowFilter", "true"])
  git(other, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  write(other, { "skills/edit/SKILL.md": "---\nname: edit\ndescription: Other edit.\n---\n", "skills/speak/SKILL.md": "---\nname: speak\ndescription: Other speak.\n---\n" })
  git(other, ["add", "-A"])
  execFileSync("git", ["-C", other, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "o1"], { env: GIT_ENV })
  const commit = git(other, ["rev-parse", "HEAD"])
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, { url: string }> }
  sources.sources.wordsmith!.url = `file://${other}`
  const recipe = JSON.parse(fs.readFileSync(path.join(store, "plugins/words/recipe.json"), "utf8")) as { parts: Array<Record<string, unknown>> }
  for (const p of recipe.parts) (p.revision = commit, delete p.input, delete p.output)
  write(store, { "sources.json": sources, "plugins/words/recipe.json": recipe })
  // The catalog approved the old repository's parts: the new one's are refused until approved.
  const refused = run(["build", "words"])
  assert.match(refused.stdout, /blocked {2}skills\/edit \(wordsmith\): not approved in the catalog: approved at another input/)
  const entry = JSON.parse(fs.readFileSync(path.join(store, "catalog/wordsmith/entry.json"), "utf8"))
  for (const p of ["skills/edit", "skills/speak"]) entry.parts[p] = approved(inputOf(other, commit, p), commit)
  write(store, { "catalog/wordsmith/entry.json": entry })
  const rebuilt = run(["build", "words"])
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr)
  assert.equal(git(path.join(m.env.HOME, ".cache/toolbox-sources/wordsmith.git"), ["config", "--get", "remote.origin.url"]), `file://${other}`)
})
