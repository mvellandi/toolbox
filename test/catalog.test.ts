import assert from "node:assert/strict"
import { test } from "node:test"
import { legacy, legacySkip, storeFiles, tbx, tree } from "./helpers.ts"

test("catalog: one line per entry with what the store holds, derived from upstream.json, sources and servers", () => {
  const store = tree(storeFiles())
  const r = tbx(["catalog", "--store", store])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^wordsmith {2}\[skills; in words: edit, speak as voice\] {2}Writing › Wordsmith\n {4}Skills for prose\.\n/)
  assert.match(r.stdout, /\nfresh {2}\[skills; source added, nothing imported\]/)
  assert.match(r.stdout, /\nnoise {2}\[skills; skip\]/)
  assert.match(r.stdout, /\ncontext {2}\[mcp; in servers\/context\.json\]/)
  assert.match(r.stdout, /\nlinter {2}\[tool; a tool; toolbox installs none\]/)
  assert.match(r.stdout, /\noverlap: Editing\n.*\n {4}in the store: edit \(words\), circle \(shapes\), plugin shapes\n/)
  assert.match(r.stdout, /\n6 of 6 entries\. Whole entries: add --full\. File: .*CATALOG\.md\n$/)
})

test("catalog: words filter; --full marks imported parts; --json", () => {
  const store = tree(storeFiles())
  assert.match(tbx(["catalog", "--store", store, "PROSE", "skills"]).stdout, /\n1 of 6 entries match "PROSE skills"\./)
  const full = tbx(["catalog", "--store", store, "wordsmith", "--full"]).stdout
  assert.match(full, /\n {2}- `skills\/edit` edits prose\. \[in words\]\n {2}- `skills\/speak` writes in a voice\. \[in words as voice\]\n {2}- `skills\/rhyme` rhymes\.\n/)
  assert.match(full, /\n- \*\*in the store \(derived\):\*\* in words: edit, speak as voice\n/)
  const rows = JSON.parse(tbx(["catalog", "--store", store, "--json"]).stdout)
  assert.deepEqual(rows[0].inStore, {
    plugins: { words: [{ path: "skills/edit", local: "edit", commit: "1111111" }, { path: "skills/speak", local: "voice", commit: "1111111" }] },
    server: null,
    source: true
  })
  assert.equal(rows.at(-1).overlap, true)
  assert.equal(tbx(["catalog", "--store", store, "zzz"]).stdout, "No catalog entry matches: zzz\n")
})

test("catalog: a store without CATALOG.md is an error", () => {
  const files = storeFiles()
  delete files["CATALOG.md"]
  const r = tbx(["catalog", "--store", tree(files)])
  assert.equal(r.status, 1)
  assert.match(r.stderr + r.stdout, /no CATALOG\.md in the store/)
})

test("catalog: same output as the legacy CLI", { skip: legacySkip }, () => {
  const store = tree(storeFiles())
  for (const args of [["catalog"], ["catalog", "--json"], ["catalog", "--full"], ["catalog", "wordsmith", "--full"], ["catalog", "edit"], ["catalog", "zzz"]]) {
    const a = legacy(args, store), b = tbx([...args, "--store", store])
    assert.equal(b.status, a.status, `${args.join(" ")}: exit code`)
    assert.equal(b.stdout, a.stdout, `${args.join(" ")}: output`)
  }
})
