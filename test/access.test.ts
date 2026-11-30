// Access and availability (docs/design/sharing-collections.md, section A): an install leaves out
// premium parts without a token and private parts not in the source cache, says so politely,
// records it in the receipt, and refuses with --complete.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { builtLinks } from "../src/curation/adjust.ts"
import { approveAll, GIT_ENV, write } from "./fixtures.ts"
import { approved, inputOf, storeFixture, tbx, tmpDir } from "./helpers.ts"

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
const NEVER = "0".repeat(40)

// A credential store with nothing in it (`security` on macOS, `secret-tool` on Linux).
const EMPTY_SECRETS = "#!/usr/bin/env node\nprocess.exit(44)\n"

/** A git project and its own HOME, with an empty credential store on PATH. */
function machine(prefix: string) {
  const root = tmpDir(prefix)
  const project = path.join(root, "project"), bin = path.join(root, "bin")
  fs.mkdirSync(project)
  fs.mkdirSync(bin)
  for (const name of ["security", "secret-tool"]) {
    fs.writeFileSync(path.join(bin, name), EMPTY_SECRETS)
    fs.chmodSync(path.join(bin, name), 0o755)
  }
  execFileSync("git", ["init", "-q", project], { env: GIT_ENV })
  const env = { HOME: path.join(root, "home"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"), PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  return { project, env }
}

/**
 * The shared collection plus: `diary`, a private source that is in no cache; `vendor`, a premium
 * source (the collection's own adapter); `mixed` takes a public and a private skill; `journal`
 * only private ones; `paid` only premium ones. The toolbox `daily` has them all and `words`.
 */
function collection() {
  const { store, up } = storeFixture(undefined, "tbx-access-store-")
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  const wordsmith = JSON.parse(fs.readFileSync(path.join(store, "plugins/words/recipe.json"), "utf8")) as { parts: Array<{ revision: string }> }
  const commit = wordsmith.parts[0]!.revision
  const entry = JSON.parse(fs.readFileSync(path.join(store, "catalog/wordsmith/entry.json"), "utf8")) as { parts: Record<string, object> }
  entry.parts["skills/rhyme"] = { ...entry.parts["skills/rhyme"], ...approved(inputOf(up, commit, "skills/rhyme"), commit) }
  write(store, {
    "catalog/wordsmith/entry.json": entry,
    "sources.json": { sources: { ...sources.sources, diary: { url: "https://git.example/diary.git", access: "private" }, vendor: { api: "vendor", license: "proprietary" } } },
    "adapters/vendor.json": {
      format: 1, id: "vendor", vendor: { name: "Vendor", home: "https://vendor.example" },
      request: { url: "https://vendor.example/api", headers: { Authorization: "Bearer {token}" } },
      response: { skills: "skills", name: "name", files: "files", path: "path", content: "content", encoding: "base64" }
    },
    "plugins/mixed/plugin.json": { $schema: PLUGIN_SCHEMA, name: "mixed", version: "0.1.0", description: "Mixed." },
    "plugins/mixed/recipe.json": { parts: [
      { source: "wordsmith", path: "skills/rhyme", to: "skills/rhyme", revision: commit },
      { source: "diary", path: "skills/entry", to: "skills/entry", revision: NEVER }
    ] },
    "plugins/journal/plugin.json": { $schema: PLUGIN_SCHEMA, name: "journal", version: "0.1.0", description: "Journal." },
    "plugins/journal/recipe.json": { parts: [{ source: "diary", path: "skills/week", to: "skills/week", revision: NEVER }] },
    "plugins/paid/plugin.json": { $schema: PLUGIN_SCHEMA, name: "paid", version: "0.1.0", description: "Paid." },
    "plugins/paid/recipe.json": { parts: [
      { source: "vendor", path: "alpha", to: "skills/alpha", revision: "snap-1" },
      { source: "vendor", path: "beta", to: "skills/beta", revision: "snap-1" }
    ] },
    "toolboxes/daily.json": { name: "daily", description: "Daily work.", plugins: ["words", "mixed", "journal", "paid"] },
    "toolboxes/secret.json": { name: "secret", plugins: ["journal"] }
  })
  return store
}

test("access: an install leaves out what is unavailable, says how to get it, and records it; --complete refuses", () => {
  const store = collection()
  const m = machine("tbx-access-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)

  const use = run(["use", "daily", "--project", m.project, "--no-trust"])
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /2 private skills from diary were left out \(not in the source cache; run `tbx source fetch diary`\)\./)
  assert.match(use.stdout, /2 premium skills from vendor were left out \(no token\)\. Get access at https:\/\/vendor\.example, then `tbx source token vendor` and `tbx sync`\./)
  assert.match(use.stdout, /See everything in the collection with `tbx list`\./)

  const receipt = JSON.parse(fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8")) as {
    plugins: Array<{ name: string; skills: Array<string> }>
    leftOut: Array<{ plugin: string; to: string; access: string }>
  }
  assert.deepEqual(receipt.plugins.map((p) => [p.name, p.skills]), [["words", ["edit", "voice"]], ["mixed", ["rhyme"]]])
  assert.deepEqual(receipt.leftOut.map((l) => `${l.plugin}/${l.to} ${l.access}`).sort(), [
    "journal/skills/week private", "mixed/skills/entry private", "paid/skills/alpha premium", "paid/skills/beta premium"
  ])

  const status = tbx(["status", "--project", m.project], m.env)
  assert.match(status.stdout, /left out: 2 private parts from diary \(not in the source cache; run `tbx source fetch diary`\): journal\/skills\/week, mixed\/skills\/entry/)

  // Nothing changed: the same report, and the project stays as it is.
  const again = run(["sync", "--project", m.project, "--no-trust"])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /up to date\.\n[\s\S]*2 premium skills from vendor were left out/)

  // --complete refuses before writing.
  const before = fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8")
  const strict = run(["sync", "--complete", "--project", m.project, "--no-trust"])
  assert.notEqual(strict.status, 0)
  assert.match(strict.stderr, /incomplete \(--complete\), nothing was changed:\n {2}2 private skills from diary/)
  assert.equal(fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8"), before)

  // A toolbox with nothing available installs nothing and says so.
  const secret = run(["use", "secret", "--project", m.project, "--no-trust"])
  assert.equal(secret.status, 0, secret.stderr)
  assert.match(secret.stdout, /Toolbox secret: nothing in it is available\./)
  // The receipt stays, so status can say why offline.
  const kept = JSON.parse(fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8")) as { toolboxes: Array<string>; plugins: Array<unknown>; leftOut: Array<unknown> }
  assert.deepEqual([kept.toolboxes, kept.plugins.length, kept.leftOut.length], [["secret"], 0, 1])
  assert.match(tbx(["status", "--project", m.project], m.env).stdout, /left out: 1 private part from diary/)
})

test("access: list shows each toolbox's access and what is unavailable; check is not troubled by it", () => {
  const store = collection()
  const m = machine("tbx-access-list-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)

  const list = run(["list"])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /^daily\twords, mixed, journal, paid\t\d+ chars[^\t]*\tpublic \+ premium \+ private \(4 unavailable: diary: not in the source cache; run `tbx source fetch diary`; vendor: no token\)\tDaily work\.$/m)
  assert.match(list.stdout, /^writing\twords\t\d+ chars[^\t]*\tpublic\t/m)

  // The same as JSON, for agents.
  const asJson = JSON.parse(run(["list", "--json"]).stdout) as { toolboxes: Array<{ name: string; collection: string; access: Array<string>; unavailable: Array<{ source: string }> }>; pluginsInNoToolbox: Array<string> }
  const daily = asJson.toolboxes.find((t) => t.name === "daily")!
  assert.deepEqual([daily.collection, daily.access, daily.unavailable.length, [...new Set(daily.unavailable.map((u) => u.source))].sort()], [store, ["public", "premium", "private"], 4, ["diary", "vendor"]])
  assert.ok(Array.isArray(asJson.pluginsInNoToolbox))

  const onlyPrivate = run(["list", "--access", "private"])
  assert.deepEqual(onlyPrivate.stdout.trim().split("\n").map((l) => l.split("\t")[0]), ["daily", "secret"])

  const check = run(["check"])
  assert.doesNotMatch(check.stdout + check.stderr, /plugins\/(journal|paid|mixed): skills\/(week|alpha|beta|entry)/)
  assert.doesNotMatch(check.stdout + check.stderr, /proprietary but access is public/)

  // A proprietary license with public access is suspicious.
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, Record<string, unknown>> }
  sources.sources.vendor!.access = "public"
  write(store, { "sources.json": sources })
  assert.match(run(["check"]).stdout, /source vendor: the license is proprietary but access is public/)
})

test("access: links a build leaves between skills", () => {
  assert.deepEqual(builtLinks("See ../beta/SKILL.md and ../../../other/skills/gamma/x.md, not a/../delta/.", "p"), [["p", "beta"], ["other", "gamma"]])
})

test("access: a plugin whose remaining skills link to a part left out is not installed", () => {
  const store = collection()
  const m = machine("tbx-access-broken-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  // A private source in the cache: `entry` links to `week`, whose recorded commit is not there.
  const diary = path.join(path.dirname(store), "diary")
  execFileSync("git", ["init", "-q", "-b", "main", diary], { env: GIT_ENV })
  write(diary, {
    "skills/entry/SKILL.md": "---\nname: entry\ndescription: Entries.\n---\n\nSee ../week/SKILL.md\n",
    "skills/week/SKILL.md": "---\nname: week\ndescription: Weeks.\n---\n"
  })
  execFileSync("git", ["-C", diary, "add", "-A"], { env: GIT_ENV })
  execFileSync("git", ["-C", diary, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  const commit = execFileSync("git", ["-C", diary, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, Record<string, unknown>> }
  sources.sources.diary = { url: `file://${diary}`, access: "private" }
  approveAll(store, "diary", diary)
  write(store, {
    "sources.json": sources,
    "plugins/journal/recipe.json": { parts: [
      { source: "diary", path: "skills/entry", to: "skills/entry", revision: commit },
      { source: "diary", path: "skills/week", to: "skills/week", revision: NEVER }
    ] },
    "toolboxes/notes.json": { name: "notes", plugins: ["words", "journal"] }
  })
  assert.equal(run(["source", "fetch", "diary"]).status, 0)

  const use = run(["use", "notes", "--project", m.project, "--no-trust"])
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /1 private skill from diary was left out/)
  assert.match(use.stdout, /Plugin journal was not installed: it needs parts that were left out \(skills\/entry\/SKILL\.md links to week\)\./)
  const receipt = JSON.parse(fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8")) as { plugins: Array<{ name: string }>; notInstalled: Array<{ plugin: string }> }
  assert.deepEqual(receipt.plugins.map((p) => p.name), ["words"])
  assert.deepEqual(receipt.notInstalled.map((n) => n.plugin), ["journal"])
})

test("access: a cached plugin is checked again when a skill it links to in another plugin becomes unavailable", () => {
  const store = collection()
  const m = machine("tbx-access-cached-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  const diary = path.join(path.dirname(store), "diary2")
  execFileSync("git", ["init", "-q", "-b", "main", diary], { env: GIT_ENV })
  write(diary, {
    "skills/entry/SKILL.md": "---\nname: entry\ndescription: Entries.\n---\n\nSee ../week/SKILL.md\n",
    "skills/week/SKILL.md": "---\nname: week\ndescription: Weeks.\n---\n"
  })
  execFileSync("git", ["-C", diary, "add", "-A"], { env: GIT_ENV })
  execFileSync("git", ["-C", diary, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: GIT_ENV })
  const commit = execFileSync("git", ["-C", diary, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, Record<string, unknown>> }
  sources.sources.diary = { url: `file://${diary}`, access: "private" }
  approveAll(store, "diary", diary)
  const weekly = (revision: string) => ({ parts: [{ source: "diary", path: "skills/week", to: "skills/week", revision }] })
  write(store, {
    "sources.json": sources,
    "plugins/journal/recipe.json": { parts: [{ source: "diary", path: "skills/entry", to: "skills/entry", revision: commit }] },
    "plugins/weekly/plugin.json": { $schema: PLUGIN_SCHEMA, name: "weekly", version: "0.1.0" },
    "plugins/weekly/recipe.json": weekly(commit),
    "toolboxes/notes.json": { name: "notes", plugins: ["journal", "weekly"] }
  })
  assert.equal(run(["source", "fetch", "diary"]).status, 0)
  const first = run(["use", "notes", "--project", m.project, "--no-trust"])
  assert.equal(first.status, 0, first.stderr)
  assert.doesNotMatch(first.stdout, /not installed/)

  // weekly's skill is no longer available; journal's build (cached, unchanged key) links to it.
  write(store, { "plugins/weekly/recipe.json": weekly(NEVER) })
  const again = run(["sync", "--project", m.project, "--no-trust"])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /Plugin journal was not installed: it needs parts that were left out \(skills\/entry\/SKILL\.md links to weekly\/week\)\./)
})
