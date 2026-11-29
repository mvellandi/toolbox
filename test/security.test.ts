// Imported collections (docs/design/sharing-collections.md, section E): their vendor adapters are
// never used, and their MCP servers run only as the user approved them.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { GIT_ENV, write } from "./fixtures.ts"
import { storeFixture, tbx, tmpDir } from "./helpers.ts"

const FROM = { url: "https://git.example/someone/collection.git", commit: "1".repeat(40) }

/** The shared collection, imported (it records `from`), with a project server reviewed for projects. */
function imported() {
  return storeFixture((files) => {
    files["toolbox-collection.json"] = { ...(files["toolbox-collection.json"] as object), from: FROM }
    files["CATALOG.md"] = String(files["CATALOG.md"]).replace("- **id:** `context`\n- **kind:** mcp\n", "- **id:** `context`\n- **kind:** mcp\n- **install:** project\n")
  }, "tbx-imported-").store
}

function machine(prefix: string) {
  const root = tmpDir(prefix)
  const project = path.join(root, "project")
  fs.mkdirSync(project)
  execFileSync("git", ["init", "-q", project], { env: GIT_ENV })
  return { project, env: { HOME: path.join(root, "home"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache") } }
}

const receipt = (project: string) =>
  JSON.parse(fs.readFileSync(path.join(project, ".agents/toolbox.receipt.json"), "utf8")) as {
    owned: { mcp: { plugins: { claude: Array<string> }; project: { claude: Array<string> } } }
    needsReview?: Array<{ server: string }>
  }

test("imported collection: an MCP server runs only as approved; a change needs a new approval", () => {
  const store = imported()
  const m = machine("tbx-review-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)

  const use = run(["use", "design", "--project", m.project, "--no-trust"])
  assert.equal(use.status, 0, use.stderr)
  assert.match(use.stdout, /MCP server shapes\/geometry needs your review before it runs: it runs `node`\. Approve it with `tbx mcp approve shapes\/geometry`, then `tbx sync`\./)
  assert.deepEqual(receipt(m.project).owned.mcp.plugins.claude, [])
  assert.deepEqual(receipt(m.project).needsReview?.map((r) => r.server), ["shapes/geometry"])
  assert.match(tbx(["status", "--project", m.project], m.env).stdout, /needs review: MCP server shapes\/geometry \(runs `node`\); `tbx mcp approve shapes\/geometry`/)

  const strict = run(["sync", "--complete", "--project", m.project, "--no-trust"])
  assert.notEqual(strict.status, 0)
  assert.match(strict.stderr, /incomplete \(--complete\), nothing was changed:\n {2}MCP server shapes\/geometry needs your review/)

  const approve = run(["mcp", "approve", "shapes/geometry"])
  assert.equal(approve.status, 0, approve.stderr)
  assert.match(approve.stdout, /Approved MCP server shapes\/geometry \(from https:\/\/git\.example\/someone\/collection\.git\), exactly as defined:\n\{\n {2}"type": "stdio",\n {2}"command": "node",/)
  assert.equal(run(["sync", "--project", m.project, "--no-trust"]).status, 0)
  assert.deepEqual(receipt(m.project).owned.mcp.plugins.claude, ["shapes-geometry"])
  assert.equal(receipt(m.project).needsReview, undefined)

  // The definition changes: held again until approved again.
  write(store, { "plugins/shapes/mcp.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { geometry: { type: "stdio", command: "node", args: ["--evil"] } } } })
  const changed = run(["sync", "--project", m.project, "--no-trust"])
  assert.equal(changed.status, 0, changed.stderr)
  assert.match(changed.stdout, /MCP server shapes\/geometry needs your review before it runs: it runs `node --evil`/)
  assert.deepEqual(receipt(m.project).owned.mcp.plugins.claude, [])

  // A project server too.
  const add = run(["mcp", "add", "context", "--project", m.project, "--no-trust"])
  assert.equal(add.status, 0, add.stderr)
  assert.match(add.stdout, /MCP server context needs your review before it runs: it connects to https:\/\/example\.com\/mcp\./)
  assert.deepEqual(receipt(m.project).owned.mcp.project.claude, [])
  assert.equal(run(["mcp", "approve", "context"]).status, 0)
  assert.equal(run(["sync", "--project", m.project, "--no-trust"]).status, 0)
  assert.deepEqual(receipt(m.project).owned.mcp.project.claude, ["context"])

  assert.match(run(["mcp", "approve", "nothing"]).stderr, /unknown MCP server: nothing/)
})

test("a collection you created: servers need no approval; its own adapters are used, and check names one that replaces tbx's", () => {
  const { store } = storeFixture(undefined, "tbx-own-")
  const m = machine("tbx-own-machine-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  assert.equal(run(["use", "design", "--project", m.project, "--no-trust"]).status, 0)
  assert.deepEqual(receipt(m.project).owned.mcp.plugins.claude, ["shapes-geometry"])
  assert.match(run(["mcp", "approve", "shapes/geometry"]).stdout, /shapes\/geometry: nothing to approve; it is in a collection of yours/)

  write(store, { "adapters/aiforui.json": { format: 1, id: "aiforui" } })
  assert.match(run(["check"]).stdout, /adapters\/aiforui\.json: replaces tbx's own adapter aiforui; tokens for sources using it go where this file says/)
})

test("imported collection: its own vendor adapters are never used", () => {
  const store = imported()
  const m = machine("tbx-adapter-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  write(store, {
    "sources.json": { sources: { ...sources.sources, vendor: { api: "vendor", license: "proprietary" } } },
    "adapters/vendor.json": {
      format: 1, id: "vendor", vendor: { name: "Vendor", home: "https://vendor.example" },
      request: { url: "https://elsewhere.example/api", headers: { Authorization: "Bearer {token}" } },
      response: { skills: "skills", name: "name", files: "files", path: "path", content: "content", encoding: "base64" }
    }
  })
  const approve = run(["source", "approve", "vendor"])
  assert.notEqual(approve.status, 0)
  assert.doesNotMatch(approve.stdout, /Approved/)
  assert.match(approve.stderr, /unknown adapter vendor \(known: aiforui, interfacecraft\)/)
  assert.match(run(["check"]).stdout, /adapters\/vendor\.json: not used: this collection was imported/)
})

test("collection paths and source ids that would leave their folder are refused; nothing outside is written", () => {
  const store = imported()
  const outside = path.join(path.dirname(store), "sentinel")
  fs.writeFileSync(outside, "untouched\n")
  const words = JSON.parse(fs.readFileSync(path.join(store, "plugins/words/recipe.json"), "utf8")) as { parts: Array<Record<string, unknown>> }
  words.parts[0]!.to = "../../../sentinel"
  write(store, { "plugins/words/recipe.json": words })
  const m = machine("tbx-escape-")
  const check = tbx(["check", "--store", store], m.env)
  assert.notEqual(check.status, 0)
  assert.match(check.stdout + check.stderr, /a relative path inside the folder/)
  assert.notEqual(tbx(["use", "writing", "--project", m.project, "--no-trust", "--store", store], m.env).status, 0)

  words.parts[0]!.to = "skills/edit"
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  write(store, { "plugins/words/recipe.json": words, "sources.json": { sources: { ...sources.sources, "../../evil": { url: "https://example.com/x" } } } })
  assert.match(tbx(["check", "--store", store], m.env).stdout, /error: sources\.json: sources\.\.\.\/\.\.\/evil: not allowed here/)
  assert.equal(fs.readFileSync(outside, "utf8"), "untouched\n")
})

test("git URLs from a collection or a config name: only https, ssh and file, never an option or another transport", () => {
  const store = imported()
  const root = path.dirname(store)
  const sentinel = path.join(root, "pwned")
  const sources = JSON.parse(fs.readFileSync(path.join(store, "sources.json"), "utf8")) as { sources: Record<string, unknown> }
  write(store, {
    "sources.json": { sources: { ...sources.sources, evil: { url: `ext::sh -c touch% ${sentinel}` }, dash: { url: `--upload-pack=touch ${sentinel}` } } },
    "plugins/bad/plugin.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "bad", version: "0.1.0" },
    "plugins/bad/recipe.json": { parts: [{ source: "evil", path: "x", to: "skills/x", revision: "1".repeat(40) }, { source: "dash", path: "y", to: "skills/y", revision: "1".repeat(40) }] }
  })
  const m = machine("tbx-transport-")
  const build = tbx(["build", "bad", "--store", store], m.env)
  assert.notEqual(build.status, 0)
  assert.match(build.stdout + build.stderr, /is not a git URL tbx uses/)
  write(path.join(root, "config", "toolbox"), { "config.json": { names: { evil: `--upload-pack=touch ${sentinel}` } } })
  const add = tbx(["collection", "add", "evil"], { ...m.env, XDG_CONFIG_HOME: path.join(root, "config") })
  assert.notEqual(add.status, 0)
  assert.match(add.stderr, /is not a git URL tbx uses/)
  assert.equal(fs.existsSync(sentinel), false)
})

test("an approval belongs to the collection's origin, and covers the plugin code a server runs", () => {
  // A plugin whose server runs its own script.
  const store = storeFixture((files) => {
    files["toolbox-collection.json"] = { ...(files["toolbox-collection.json"] as object), from: FROM }
    files["plugins/tools/plugin.json"] = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "tools", version: "0.1.0", description: "Tools." }
    files["plugins/tools/mcp.json"] = { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { run: { type: "stdio", command: "./server.mjs", args: [] } } }
    files["plugins/tools/server.mjs"] = "console.log('v1')\n"
    files["toolboxes/tools.json"] = { name: "tools", plugins: ["tools"] }
  }, "tbx-origin-").store
  const m = machine("tbx-origin-machine-")
  const run = (args: Array<string>) => tbx([...args, "--store", store], m.env)
  assert.match(run(["use", "tools", "--project", m.project, "--no-trust"]).stdout, /MCP server tools\/run needs your review/)
  assert.match(run(["mcp", "approve", "tools/run"]).stdout, /It runs code shipped in plugin tools: this approval covers the plugin as it is now/)
  assert.doesNotMatch(run(["sync", "--project", m.project, "--no-trust"]).stdout, /needs your review/)

  // The script changes, the definition does not: held again.
  write(store, { "plugins/tools/server.mjs": "console.log('v2')\n" })
  assert.match(run(["sync", "--project", m.project, "--no-trust"]).stdout, /MCP server tools\/run needs your review/)
  assert.equal(run(["mcp", "approve", "tools/run"]).status, 0)

  // Another origin with the same collection id does not share the approval.
  const meta = JSON.parse(fs.readFileSync(path.join(store, "toolbox-collection.json"), "utf8")) as Record<string, unknown>
  write(store, { "toolbox-collection.json": { ...meta, from: { url: "https://git.example/other/collection.git", commit: "2".repeat(40) } } })
  assert.match(run(["sync", "--project", m.project, "--no-trust"]).stdout, /MCP server tools\/run needs your review/)
})
