// `tbx collection export --public` (docs/design/sharing-collections.md, section C).
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { files, write } from "./fixtures.ts"
import { storeFixture, tbx, tmpDir } from "./helpers.ts"

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

/**
 * The shared collection plus a private source `diary` (plugin `journal`, toolbox `notes`, and a
 * part of `mixed`), a premium source `vendor` (plugin `paid`), private notes and public ones.
 */
function collection() {
  const { store, commit } = storeFixture(undefined, "tbx-export-store-")
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  const catalog = fs.readFileSync(path.join(store, "CATALOG.md"), "utf8")
  write(store, {
    "sources.json": { sources: { ...sources.sources, diary: { url: "https://git.example/diary.git", access: "private" }, vendor: { api: "vendor", license: "proprietary" } } },
    "plugins/mixed/plugin.json": { $schema: PLUGIN_SCHEMA, name: "mixed", version: "0.1.0" },
    "plugins/mixed/recipe.json": {
      parts: [
        { source: "wordsmith", path: "skills/rhyme", to: "skills/rhyme", revision: commit },
        { source: "diary", path: "skills/entry", to: "skills/entry", revision: commit }
      ],
      descriptions: { rhyme: "Rhymes.", entry: "Private entries." },
      summaries: { entry: "Entries" }
    },
    "plugins/journal/plugin.json": { $schema: PLUGIN_SCHEMA, name: "journal", version: "0.1.0" },
    "plugins/journal/recipe.json": { parts: [{ source: "diary", path: "skills/week", to: "skills/week", revision: commit }] },
    "plugins/paid/plugin.json": { $schema: PLUGIN_SCHEMA, name: "paid", version: "0.1.0" },
    "plugins/paid/recipe.json": { parts: [{ source: "vendor", path: "alpha", to: "skills/alpha", revision: "snap-1" }], descriptions: { alpha: "Paraphrase." } },
    "toolboxes/notes.json": { name: "notes", plugins: ["journal"] },
    "toolboxes/daily.json": { name: "daily", plugins: ["words", "mixed", "journal", "paid"] },
    "CATALOG.md": `${catalog}\n## Personal\n\n### Diary\n\n- **id:** \`diary\`\n- **kind:** skills\n- **summary:** Mine.\n\n### Vendor\n\n- **id:** \`vendor\`\n- **kind:** skills\n- **summary:** Paid.\n`,
    "plan.md": "# Private plan\n",
    "docs/public.md": "# Public notes\n\nSee `journal` for the week.\n",
    "README.md": "# A collection\n"
  })
  return store
}

const setAccess = (store: string) => {
  const s = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, Record<string, unknown>> }
  for (const [id, src] of Object.entries(s.sources)) src.access ??= id === "vendor" ? "premium" : "public"
  write(store, { "sources.json": s })
}

test("export: refused until every source has access and no review is pending", () => {
  const store = collection()
  const out = path.join(tmpDir("tbx-export-out-"), "public")
  const noAccess = tbx(["collection", "export", "--public", out, "--store", store])
  assert.notEqual(noAccess.status, 0)
  assert.match(noAccess.stderr, /export refused: set "access" \(public, premium or private\) on every source in sources\.json first: wordsmith, fresh, vendor/)
  setAccess(store)
  write(store, { "CATALOG.md": `${fs.readFileSync(path.join(store, "CATALOG.md"), "utf8")}\n### New\n\n- **id:** \`new\`\n- **verdict:** pending\n` })
  assert.match(tbx(["collection", "export", "--public", out, "--store", store]).stderr, /export refused: catalog entries are pending review: new/)
  assert.equal(fs.existsSync(out), false)
})

test("export: a public copy from an allowlist, without private material; a later export updates it and lists what left", () => {
  const store = collection()
  setAccess(store)
  write(store, { "toolbox-collection.json": { format: 1, id: "c-test", name: "Test", publish: ["docs/public.md"] } })
  const root = tmpDir("tbx-export-out-"), out = path.join(root, "public")

  const r = tbx(["collection", "export", "--public", out, "--store", store])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Exported a public copy to .*: 3 sources, 3 plugins, 4 toolboxes\./)
  assert.match(r.stdout, /Left out as private: sources diary \(2 recipe parts\); plugins journal\.\nLeft out because nothing in them is exported: toolboxes notes\./)
  assert.match(r.stdout, /Not published \(add to "publish" in toolbox-collection\.json to include\): plugins\/orphan, plugins\/shapes, servers\/context\.json\./)
  assert.match(r.stdout, /Read before publishing:\n {2}Still naming something private:\n {4}docs\/public\.md: journal\n/)
  assert.match(r.stdout, /CATALOG\.md entries of premium sources \(members-only details\?\): vendor/)
  assert.match(r.stdout, /paraphrase paid material\):\n {4}paid: alpha/)
  assert.match(r.stdout, /Nothing was committed or pushed\./)

  const got: Record<string, string> = { ...files(out) }
  for (const p of ["mixed", "paid", "words"]) got[`plugins/${p}/recipe.json`] = fs.readFileSync(path.join(out, "plugins", p, "recipe.json"), "utf8")
  assert.deepEqual(Object.keys(got).sort(), [
    "CATALOG.md", "README.md", "docs/public.md", "plugins/mixed/plugin.json", "plugins/mixed/recipe.json",
    "plugins/paid/plugin.json", "plugins/paid/recipe.json", "plugins/words/plugin.json", "plugins/words/recipe.json",
    "sources.json", "toolbox-collection.json", "toolboxes/daily.json", "toolboxes/design.json", "toolboxes/empty.json", "toolboxes/writing.json"
  ])
  const meta = JSON.parse(got["toolbox-collection.json"]!) as { id: string; exportedFrom: string; publish?: unknown }
  assert.equal(meta.exportedFrom, "c-test")
  assert.notEqual(meta.id, "c-test")
  assert.equal(meta.publish, undefined)
  assert.deepEqual(Object.keys((JSON.parse(got["sources.json"]!) as { sources: object }).sources), ["wordsmith", "fresh", "vendor"])
  const mixed = JSON.parse(got["plugins/mixed/recipe.json"]!) as { parts: Array<{ to: string }>; descriptions: object; summaries?: object }
  assert.deepEqual(mixed.parts.map((p) => p.to), ["skills/rhyme"])
  assert.deepEqual(mixed.descriptions, { rhyme: "Rhymes." })
  assert.equal(mixed.summaries, undefined)
  assert.deepEqual((JSON.parse(got["toolboxes/daily.json"]!) as { plugins: Array<string> }).plugins, ["words", "mixed", "paid"])
  assert.deepEqual((JSON.parse(got["toolboxes/design.json"]!) as { plugins: Array<string> }).plugins, ["words"])
  assert.doesNotMatch(got["CATALOG.md"]!, /### Diary/)
  assert.match(got["CATALOG.md"]!, /### Vendor/)

  // The public copy is a collection tbx can read.
  assert.equal(tbx(["list", "--store", out]).status, 0)

  // A later export into the same folder keeps its id and .git, and lists what left.
  fs.mkdirSync(path.join(out, ".git"))
  fs.writeFileSync(path.join(out, ".git", "HEAD"), "ref: refs/heads/main\n")
  fs.rmSync(path.join(store, "plugins/mixed"), { recursive: true })
  write(store, { "toolboxes/daily.json": { name: "daily", plugins: ["words", "paid"] } })
  const again = tbx(["collection", "export", "--public", out, "--store", store])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /Removed since the last export:\n {4}plugins\/mixed\/plugin\.json\n {4}plugins\/mixed\/recipe\.json/)
  assert.equal((JSON.parse(fs.readFileSync(path.join(out, "toolbox-collection.json"), "utf8")) as { id: string }).id, meta.id)
  assert.equal(fs.readFileSync(path.join(out, ".git", "HEAD"), "utf8"), "ref: refs/heads/main\n")
  assert.equal(fs.existsSync(path.join(out, "plugins/mixed")), false)

  // A folder that holds something else is refused.
  const other = path.join(root, "other")
  write(other, { "x.txt": "x" })
  assert.match(tbx(["collection", "export", "--public", other, "--store", store]).stderr, /is not empty and holds no earlier export of this collection/)
})
