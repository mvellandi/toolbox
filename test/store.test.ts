import assert from "node:assert/strict"
import { test } from "node:test"
import { storeFixture, tbx, tree } from "./support/helpers.ts"

test("list: toolboxes with description sizes; plugins in no toolbox", () => {
  const { store } = storeFixture()
  const r = tbx(["list", "--store", store])
  assert.equal(r.status, 0, r.stderr)
  const lines = r.stdout.split("\n")
  // "Edit prose for clarity. Keeps the voice." (40) + "Draw circles. Use when round things are needed." (47)
  // + "Draw squares?" (13); voice is user-only and not counted.
  assert.equal(lines[0], "design\tshapes, words\t100 chars\tpublic\tDesign work.")
  assert.equal(lines[1], "empty\t\t0 chars\t\t")
  assert.equal(lines[2], "writing\twords\t40 chars\tpublic\tWriting: prose.")
  assert.match(r.stdout, /WARN {2}plugins in no toolbox: orphan\. .*`tbx add-plugin`/)
})

test("collection location: --store, then TOOLBOX_COLLECTION; a folder without toolbox-collection.json is none", () => {
  const { store } = storeFixture()
  assert.equal(tbx(["list"], { TOOLBOX_COLLECTION: store }).status, 0)
  const notStore = tree({ "x.txt": "x" })
  const r = tbx(["list", "--store", notStore])
  assert.equal(r.status, 1)
  assert.match(r.stderr + r.stdout, /No collection yet \(looked in .*\)\. A curated one is available: `tbx import tbx`\./)
})

test("skills --toolbox: summaries from the recipe or the first sentence; user-only skills marked", () => {
  const { store } = storeFixture()
  const c = JSON.parse(tbx(["skills", "--store", store, "--toolbox", "design", "--json"]).stdout)
  assert.deepEqual(c.toolboxes, ["design"])
  assert.deepEqual(c.plugins.map((p: { name: string }) => p.name), ["shapes", "words"])
  const [shapes, words] = c.plugins
  // No sentence end and too long: cut at a word boundary within 110 characters.
  assert.equal(shapes.summary, "Shapes for interfaces, a description long enough to be cut at a hundred and ten characters by the summary…")
  assert.deepEqual(shapes.skills, [
    { name: "circle", userOnly: false, summary: "Draw circles." },
    { name: "square", userOnly: false, summary: "Draw squares?" }
  ])
  assert.deepEqual(words.skills, [
    { name: "edit", userOnly: false, summary: "Edit prose, one line" },
    { name: "voice", userOnly: true, summary: "Write in the owner's voice!" }
  ])
  assert.deepEqual(c.mcp, [{ name: "shapes-geometry", from: "plugin shapes" }])
})

test("skills: from the project's pin, with project servers; errors for an unknown toolbox or no pin", () => {
  const { store } = storeFixture()
  const project = tree({ ".agents/toolbox.json": { toolboxes: ["writing", "design"], mcp: ["context"] } })
  const r = tbx(["skills", "--store", store, "--project", project])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^Toolboxes writing \+ design: 2 plugins, 4 skills, 2 MCP servers\n/)
  assert.match(r.stdout, /\n {2}voice \(you start\) +Write in the owner's voice!\n/)
  assert.match(r.stdout, /\n {2}context +project server\n/)
  const unknown = tbx(["skills", "--store", store, "--toolbox", "writing,nope"])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr + unknown.stdout, /unknown toolbox: nope \(see `tbx list`\)/)
  const noPin = tbx(["skills", "--store", store, "--project", tree({})])
  assert.equal(noPin.status, 1)
  assert.match(noPin.stderr + noPin.stdout, /no toolbox pin in /)
})
