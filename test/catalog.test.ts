// The catalog (docs/design/catalog-listing.md): the query, its checks, and the import gate on
// every path that puts a part into a recipe or a project.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { approveAll, GIT_ENV, git, write } from "./fixtures.ts"
import { approved, inputOf, storeFixture, tbx, tmpDir } from "./helpers.ts"

const read = (store: string, rel: string) => JSON.parse(fs.readFileSync(path.join(store, rel), "utf8"))
/** Every file of a folder and its bytes, to show that a refusal wrote nothing. */
const contents = (dir: string) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith(".git") && fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]))
const commitAll = (dir: string, message: string) => {
  git(dir, ["add", "-A"])
  execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { env: GIT_ENV })
  return git(dir, ["rev-parse", "HEAD"])
}

test("catalog: entries with depth and decisions per part, and what the collection takes; filters; --json", () => {
  const { store } = storeFixture()
  const run = (...args: Array<string>) => tbx(["catalog", ...args, "--store", store])
  const all = run()
  assert.equal(all.status, 0, all.stderr)
  assert.match(all.stdout, /^context {2}Context server {2}\[mcp-server; tools\] {2}1 read; 1 allowed\n {4}A project server\.\n/)
  assert.match(all.stdout, /\nnoise {2}Noise {2}\[skills; writing\] {2}1 listed; denied\n/)
  assert.match(all.stdout, /\nwordsmith {2}Wordsmith {2}\[skills; writing\] {2}1 listed, 2 read; 2 allowed\n {4}Skills for prose\.\n\n5 of 5 entries\. Parts and reviews: add --full\.\n$/)

  const full = run("wordsmith", "--full").stdout
  assert.match(full, /\n {4}skills\/edit {2}read {2}allow {2}in words\n {8}Edits prose\.\n {4}skills\/rhyme {2}listed {2}pending\n {8}Rhymes\.\n {4}skills\/speak {2}read {2}allow {2}in words as voice\n {8}Writes in a voice\.\n {8}flags: network\n\n# Wordsmith\n/)
  // Words match review.md too.
  assert.match(run("keeps", "the", "voice").stdout, /^wordsmith /)
  assert.equal(run("zzz").stdout, "No catalog entry matches: zzz.\n")

  assert.equal(run("--parts", "--taken").stdout, "context:server  read  allow  in servers/context.json\nwordsmith:skills/edit  read  allow  in words\nwordsmith:skills/speak  read  allow  in words as voice\n\n2 of 5 entries. Parts and reviews: add --full.\n")
  assert.match(run("--parts", "--depth", "listed", "--kind", "skills").stdout, /^fresh:\. {2}listed {2}pending\nnoise:\. {2}listed {2}deny\nwordsmith:skills\/rhyme {2}listed {2}pending\n/)
  assert.match(run("--flag", "network", "--parts").stdout, /^wordsmith:skills\/speak /)
  assert.match(run("--category", "tools").stdout, /^context .*\n.*\nlinter /)
  assert.match(run("--overlaps", "edit").stdout, /^Editing \(editing\)\n {4}wordsmith:skills\/edit, wordsmith:skills\/speak, a harness's built-in editor\n {4}Edit first\.\n$/)

  const rows = JSON.parse(run("--json", "--min-depth", "read", "--parts").stdout) as { schema: number; rows: Array<Record<string, unknown>> }
  assert.equal(rows.schema, 1)
  assert.deepEqual(rows.rows.map((r) => `${r.id}:${r.path}`), ["context:server", "wordsmith:skills/edit", "wordsmith:skills/speak"])
  assert.deepEqual(Object.keys(rows.rows[1]!).sort(), ["categories", "collection", "decision", "depth", "flags", "id", "input", "license", "maintainer", "path", "basis", "summary", "taken", "freshness"].sort())
  const entries = JSON.parse(run("--json", "--decision", "deny").stdout) as { rows: Array<{ id: string; denied: boolean; parts: Array<{ path: string }> }> }
  assert.deepEqual(entries.rows.map((r) => [r.id, r.denied, r.parts.map((p) => p.path)]), [["noise", true, ["."]]])
})

test("check: catalog files are strict, references resolve, and every recipe part and server has an allow at its input", () => {
  const { store, up, commit } = storeFixture(undefined, "tbx-catalog-check-")
  const check = () => tbx(["check", "--store", store])
  assert.equal(check().status, 0, check().stdout)

  const entry = read(store, "catalog/wordsmith/entry.json")
  write(store, {
    "catalog/wordsmith/entry.json": {
      ...entry,
      categories: ["writing", "nope"],
      verdict: "keep",
      parts: { ...entry.parts, "other/x": { summary: "Outside." }, "skills/rhyme": { ...entry.parts["skills/rhyme"], decision: { state: "allow", input: "git:1234567", date: "2026-11-01", basis: "review" } } }
    },
    "catalog/wordsmith/review.md": "# Wordsmith\n\n## skills/rhyme\n\nRead, but not recorded.\n",
    "catalog/overlaps/bad.json": { title: "Bad", parts: ["ghost:skills/x", "wordsmith:skills/none"] }
  })
  const r = check()
  assert.equal(r.status, 1)
  assert.match(r.stdout, /^error: catalog\/wordsmith\/entry\.json: verdict: not allowed here$/m)
  write(store, { "catalog/wordsmith/entry.json": { ...read(store, "catalog/wordsmith/entry.json"), verdict: undefined } })
  const r2 = check().stdout
  assert.match(r2, /^error: catalog\/wordsmith\/entry\.json: unknown category nope/m)
  assert.match(r2, /^error: catalog\/wordsmith\/entry\.json: part other\/x is outside the entry's scope$/m)
  assert.match(r2, /^error: catalog\/wordsmith\/entry\.json: part skills\/rhyme: allowed on basis review, with no review record$/m)
  assert.match(r2, /^warning: catalog\/wordsmith\/review\.md: section skills\/rhyme has no review record in entry\.json/m)
  assert.match(r2, /^error: catalog\/overlaps\/bad\.json: unknown entry in ghost:skills\/x$/m)
  assert.match(r2, /^error: catalog\/overlaps\/bad\.json: unknown part in wordsmith:skills\/none$/m)
  write(store, { "catalog/wordsmith/entry.json": entry, "catalog/wordsmith/review.md": "# Wordsmith\n" })
  fs.rmSync(path.join(store, "catalog/overlaps/bad.json"))
  assert.equal(check().status, 0)

  // The invariant: a part added to a recipe by hand, and a server definition changed by hand.
  const recipe = read(store, "plugins/words/recipe.json")
  recipe.parts.push({ source: "wordsmith", path: "skills/rhyme", to: "skills/rhyme", revision: commit, input: inputOf(up, commit, "skills/rhyme") })
  write(store, { "plugins/words/recipe.json": recipe, "servers/context.json": { name: "context", description: "A test server.", server: { type: "streamable-http", url: "https://example.com/other" } } })
  const r3 = check()
  assert.equal(r3.status, 1)
  assert.match(r3.stdout, /^error: plugins\/words\/recipe\.json: skills\/rhyme: not approved: wordsmith:skills\/rhyme: listed, not reviewed/m)
  assert.match(r3.stdout, /^error: servers\/context\.json: not approved: context:server: approved at another input \(server:[0-9a-f]{7}; this is server:[0-9a-f]{7}\)$/m)
  const built = tbx(["build", "words", "--store", store])
  assert.equal(built.status, 1)
  assert.match(built.stdout, /blocked {2}skills\/rhyme \(wordsmith\): not approved in the catalog: listed, not reviewed/)
})

test("the import gate: deny, another input, another collection; refusals write nothing; an import after the head moved takes the approved commit", () => {
  const { store, up, commit } = storeFixture(undefined, "tbx-gate-")
  const run = (args: Array<string>, env: Record<string, string> = {}) => tbx([...args, "--store", store], env)
  const before = contents(store)

  // Denied as a whole, a denied part, an allow at another input.
  const noise = run(["import", "noise", "skills/x", "--into", "n"])
  assert.match(noise.stderr, /unknown source or collection: noise/, "noise is not a source: nothing to import")
  const entry = read(store, "catalog/wordsmith/entry.json")
  write(store, { "catalog/wordsmith/entry.json": { ...entry, decision: { state: "deny", date: "2026-11-02" } } })
  assert.match(run(["import", "wordsmith", "skills/edit", "--into", "more"]).stderr, /wordsmith cannot be imported: denied in the catalog/)
  write(store, { "catalog/wordsmith/entry.json": { ...entry, parts: { ...entry.parts, "skills/rhyme": { decision: { state: "deny", date: "2026-11-02" } } } } })
  assert.match(run(["import", "wordsmith", "skills/rhyme", "--into", "more"]).stderr, /wordsmith:skills\/rhyme: denied in the catalog/)
  write(store, { "catalog/wordsmith/entry.json": { ...entry, parts: { ...entry.parts, "skills/rhyme": approved("git:0000000000", commit) } } })
  assert.match(run(["import", "wordsmith", "skills/rhyme", "--into", "more"]).stderr, /wordsmith:skills\/rhyme: approved at another input \(git:0000000; this is git:[0-9a-f]{7}\)/)
  write(store, { "catalog/wordsmith/entry.json": entry })
  assert.deepEqual(contents(store), before, "a refused import writes nothing")

  // A part in use cannot be denied; one that is not can.
  assert.match(run(["catalog", "deny", "wordsmith", "skills/edit"]).stderr, /nothing denied: the collection takes these parts; drop them first\n {2}skills\/edit: in words \(`tbx drop words edit`\)/)
  assert.match(run(["catalog", "deny", "context"]).stderr, /server: servers\/context\.json/)
  assert.match(run(["catalog", "deny", "wordsmith", "skills/rhyme"]).stdout, /wordsmith:skills\/rhyme: denied/)
  assert.equal(read(store, "catalog/wordsmith/entry.json").parts["skills/rhyme"].decision.state, "deny")
  write(store, { "catalog/wordsmith/entry.json": entry })

  // Read and approved at the commit the fixture has; upstream moves on, and rhyme changes there.
  run(["catalog", "reviewed", "wordsmith", "skills/rhyme"])
  run(["catalog", "allow", "wordsmith", "skills/rhyme"])
  const approvedInput = read(store, "catalog/wordsmith/entry.json").parts["skills/rhyme"].decision.input
  write(up, { "skills/rhyme/SKILL.md": "---\nname: rhyme\ndescription: Rhymes, now differently.\n---\n" })
  const v2 = commitAll(up, "v2")
  const imported = run(["import", "wordsmith", "skills/rhyme", "--into", "more"])
  assert.equal(imported.status, 0, imported.stderr)
  assert.match(imported.stdout, /Taken at the approved commit, not the newest/)
  const part = read(store, "plugins/more/recipe.json").parts[0]
  assert.deepEqual([part.revision, part.input], [commit, approvedInput])
  assert.notEqual(git(up, ["rev-parse", "HEAD"]), commit)
  assert.equal(v2, git(up, ["rev-parse", "HEAD"]))
  const outdated = run(["outdated"]).stdout
  assert.match(outdated, /more\/skills\/rhyme\twordsmith [0-9a-f]{7}\.\.[0-9a-f]{7}/)

  // Freshness, offline from the cache: rhyme changed upstream since it was read; edit did not.
  assert.match(outdated, /catalog {6}wordsmith\t.*1 read part changed since the review \(rhyme\)/)
  assert.match(run(["catalog", "--changed-since", "review", "--parts"]).stdout, /^wordsmith:skills\/rhyme {2}read {2}allow {2}in more {2}\(changed upstream since review\)\n\n1 of 5 entries/)
  const fresh = JSON.parse(run(["catalog", "wordsmith", "--json", "--parts"]).stdout) as { rows: Array<{ path: string; freshness: { review?: string } }> }
  assert.deepEqual(fresh.rows.map((r) => [r.path, r.freshness.review]), [["skills/edit", "current"], ["skills/rhyme", "changed"], ["skills/speak", "current"]])
})

test("the import gate across collections: an entry approves only the collection that holds it; project servers need an allow", () => {
  const root = tmpDir("tbx-gate-two-")
  const { store: shared } = storeFixture(undefined, "tbx-gate-shared-")
  const mine = path.join(root, "mine")
  write(mine, {
    "toolbox-collection.json": { format: 1, id: "c-mine", name: "Mine" },
    "sources.json": { sources: {} },
    "toolboxes/mine.json": { name: "mine", plugins: [] },
    "servers/notes.json": { name: "notes", description: "Notes server.", server: { type: "streamable-http", url: "https://notes.example/mcp" } }
  })
  // The other collection's entry for the same source approves nothing here.
  const other = path.join(root, "other")
  git(root, ["init", "-q", "-b", "main", other])
  git(other, ["config", "uploadpack.allowFilter", "true"])
  write(other, { "skills/one/SKILL.md": "---\nname: one\ndescription: One.\n---\n" })
  commitAll(other, "o1")
  write(mine, { "sources.json": { sources: { other: { url: `file://${other}` } } } })
  approveAll(shared, "other", other)
  const home = path.join(root, "home")
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, "config") }
  write(path.join(home, "config"), { "toolbox/config.json": { collections: [mine, shared] } })
  const run = (args: Array<string>) => tbx(args, env)
  const before = contents(mine)
  assert.match(run(["import", "other", "skills/one", "--into", "one"]).stderr, /other cannot be imported: not in the catalog/)
  assert.deepEqual(contents(mine), before)

  // A project server: refused by mcp add until the catalog that defines it approves this definition.
  const project = path.join(root, "project")
  fs.mkdirSync(project)
  git(root, ["init", "-q", project])
  const refused = run(["mcp", "add", "notes", "--project", project, "--no-trust"])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /MCP server notes is not approved in its collection's catalog:\n {2}notes: not in the catalog/)
  assert.equal(fs.existsSync(path.join(project, ".mcp.json")), false)
  write(mine, {
    "catalog/categories.json": { categories: { tools: { title: "Tools" } } },
    "catalog/notes/entry.json": { id: "notes", title: "Notes", kind: "mcp-server", locator: { remote: "https://notes.example/mcp" }, install: "project", categories: ["tools"], listed: { date: "2026-11-01" }, parts: {} }
  })
  assert.match(run(["catalog", "reviewed", "notes", "server"]).stdout, /^notes:server: read \(server:[0-9a-f]{7}\)\n/)
  run(["catalog", "allow", "notes", "server"])
  const added = run(["mcp", "add", "notes", "--project", project, "--no-trust"])
  assert.equal(added.status, 0, added.stderr)
  // A definition changed after the approval is refused again.
  write(mine, { "servers/notes.json": { name: "notes", description: "Notes server.", server: { type: "streamable-http", url: "https://elsewhere.example/mcp" } } })
  assert.match(run(["sync", "--project", project, "--no-trust"]).stderr, /notes:server: approved at another input/)
  // The same id in two collections the user edits is an error.
  approveAll(mine, "other", other)
  assert.match(run(["check"]).stdout, /catalog entry other is also in /)
})
