// Shared by the black-box tests: the bundled CLI, and throwaway projects and collections.
// Fixtures are synthetic: no real skill content.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { GIT_ENV, git, write } from "./fixtures.ts"

export const TBX = path.resolve(import.meta.dirname, "..", "..", "dist", "tbx.mjs")

export interface Result { readonly status: number | null; readonly stdout: string; readonly stderr: string }

export const tmpDir = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** Every run gets a throwaway HOME (caches, config), unless the test passes its own. */
const TEST_HOME = tmpDir("tbx-home-")
const BASE_ENV: Record<string, string | undefined> = { ...process.env, HOME: TEST_HOME }
for (const k of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TOOLBOX_COLLECTION", "KIMI_CODE_HOME"]) delete BASE_ENV[k]

export const tbx = (args: Array<string>, env: Record<string, string> = {}, executable = TBX): Result => {
  const r = spawnSync(process.execPath, [executable, ...args], { encoding: "utf8", env: { ...BASE_ENV, ...env } })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** Writes files (objects as JSON) under a new temporary folder. */
export function tree(files: Record<string, unknown>, prefix = "tbx-test-"): string {
  const dir = tmpDir(prefix)
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2))
  }
  return dir
}

const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
const skill = (name: string, frontmatter: string, body = "") => `---\nname: ${name}\n${frontmatter}\n---\n\n# ${name}\n${body}`

/**
 * A collection: three plugins (words is built from a recipe; shapes and orphan are authored),
 * three toolboxes, a project server, a catalog. `url` and `commit` are the wordsmith source.
 */
export const storeFiles = (url: string, commit: string, inputs = { edit: "git:0", speak: "git:0" }): Record<string, unknown> => ({
  "toolbox-collection.json": { format: 1, id: "c-test", name: "Test" },
  "toolboxes/writing.json": { name: "writing", description: "Writing: prose.", plugins: ["words"] },
  "toolboxes/design.json": { name: "design", description: "Design work.", plugins: ["shapes", "words"] },
  "toolboxes/empty.json": { name: "empty", plugins: [] },
  "plugins/words/plugin.json": { $schema: PLUGIN_SCHEMA, name: "words", version: "1.2.0", description: "Words and prose. Second sentence." },
  "plugins/words/recipe.json": {
    about: "Test adjustments.",
    parts: [
      { source: "wordsmith", path: "skills/edit", to: "skills/edit", revision: commit, importedAt: "2026-11-01" },
      { source: "wordsmith", path: "skills/speak", to: "skills/voice", revision: commit, importedAt: "2026-11-01" }
    ],
    summaries: { edit: "Edit prose, one line" }
  },
  "plugins/shapes/plugin.json": { $schema: PLUGIN_SCHEMA, name: "shapes", version: "0.1.0", description: "Shapes for interfaces, a description long enough to be cut at a hundred and ten characters by the summary rule of the command line" },
  "plugins/shapes/skills/circle/SKILL.md": skill("circle", "description: Draw circles. Use when round things are needed."),
  "plugins/shapes/skills/square/SKILL.md": skill("square", "description: Draw squares?"),
  "plugins/shapes/mcp.json": { $schema: MCP_SCHEMA, mcpServers: { geometry: { type: "stdio", command: "node", args: [] } } },
  "plugins/orphan/plugin.json": { $schema: PLUGIN_SCHEMA, name: "orphan", version: "0.0.1" },
  "servers/context.json": { name: "context", description: "A test server.", server: { type: "streamable-http", url: "https://example.com/mcp" } },
  ...catalogFiles(url, commit, inputs)
})

const SCHEMA = "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/"
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null"
/** A project server's input in the catalog: `server:<digest>` of its definition, as tbx computes it. */
export const serverInput = (def: { server: unknown; env?: unknown }) => `server:${createHash("sha256").update(canonical({ server: def.server, env: def.env })).digest("hex").slice(0, 32)}`

/** A part reviewed and approved at an input. */
export const approved = (input: string, commit: string | undefined, date = "2026-11-01") => ({
  review: { date, ...(commit && { commit }), input },
  decision: { state: "allow", input, ...(commit && { commit }), date, basis: "review" }
})

/** An entry that approves exactly these parts (path to input) at a commit. */
export const approvedEntry = (id: string, url: string, commit: string, parts: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  $schema: `${SCHEMA}catalog-entry.schema.json`,
  id, title: id, kind: "skills", locator: { git: url }, categories: ["test"], listed: { date: "2026-11-01" },
  parts: Object.fromEntries(Object.entries(parts).map(([p, input]) => [p, approved(input, commit)])),
  ...extra
})

/** A catalog entry that only lists a source (nothing read or approved): what makes `id` a source. */
export const sourceEntry = (id: string, locator: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  $schema: `${SCHEMA}catalog-entry.schema.json`,
  id, title: id, kind: "skills", locator, categories: ["test"], listed: { date: "2026-11-01" }, parts: {}, ...extra
})

/** The input (`git:<tree or blob id>`) of a path at a commit of a repository. */
export const inputOf = (repo: string, commit: string, p: string) => `git:${git(repo, ["rev-parse", `${commit}:${p}`])}`

/**
 * The catalog of `storeFiles`: wordsmith (edit and speak read and approved, rhyme listed), fresh
 * (listed), noise (denied), the context server (approved at its definition), a tool, an overlap.
 */
const catalogFiles = (url: string, commit: string, inputs: { edit: string; speak: string }): Record<string, unknown> => ({
  "catalog/categories.json": { categories: { writing: { title: "Writing", about: "Prose." }, tools: { title: "Tools" }, test: { title: "Test" } } },
  "catalog/wordsmith/entry.json": {
    id: "wordsmith", title: "Wordsmith", kind: "skills", locator: { git: url, scope: "skills" }, license: "MIT", categories: ["writing"],
    listed: { date: "2026-11-01", note: "Skills for prose." },
    parts: {
      "skills/edit": { summary: "Edits prose.", portability: "portable", ...approved(inputs.edit, commit) },
      "skills/speak": { summary: "Writes in a voice.", flags: ["network"], ...approved(inputs.speak, commit) },
      "skills/rhyme": { summary: "Rhymes." }
    }
  },
  "catalog/wordsmith/review.md": "# Wordsmith\n\n## skills/edit\n\nEdits prose; keeps the voice.\n\n## skills/speak\n\nWrites in a voice.\n",
  "catalog/fresh/entry.json": { id: "fresh", title: "Fresh", kind: "skills", locator: { git: "https://example.com/fresh" }, categories: ["writing"], listed: { date: "2026-11-01", note: "Added as a source, nothing imported yet." }, parts: {} },
  "catalog/noise/entry.json": { id: "noise", title: "Noise", kind: "skills", locator: { git: "https://example.com/noise" }, categories: ["writing"], listed: { date: "2026-11-01", note: "Rejected as a whole." }, parts: {}, decision: { state: "deny", date: "2026-11-01" } },
  "catalog/context/entry.json": {
    id: "context", title: "Context server", kind: "mcp-server", locator: { remote: "https://example.com/mcp" }, install: "project", categories: ["tools"],
    listed: { date: "2026-11-01", note: "A project server." },
    parts: { server: approved(serverInput({ server: { type: "streamable-http", url: "https://example.com/mcp" } }), undefined) }
  },
  "catalog/linter/entry.json": { id: "linter", title: "Linter", kind: "tool", locator: { manual: "https://example.com/linter" }, categories: ["tools"], listed: { date: "2026-11-01", note: "A command-line tool." }, parts: {} },
  "catalog/overlaps/editing.json": { title: "Editing", parts: ["wordsmith:skills/edit", "wordsmith:skills/speak"], others: ["a harness's built-in editor"], note: "Edit first." }
})


/** The wordsmith upstream: a git repository with three skills. */
export function wordsmith(root: string) {
  const up = path.join(root, "wordsmith")
  git(root, ["init", "-q", "-b", "main", up])
  git(up, ["config", "uploadpack.allowFilter", "true"])
  git(up, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  write(up, {
    "skills/edit/SKILL.md": skill("edit", "description: >-\n  Edit prose for clarity.\n  Keeps the voice."),
    "skills/speak/SKILL.md": skill("speak", "description: \"Write in the owner's voice! Then more.\"\ndisable-model-invocation: true"),
    "skills/rhyme/SKILL.md": skill("rhyme", "description: Rhymes.")
  })
  git(up, ["add", "-A"])
  // A fixed date makes the same commit every time, so fixtures can share one source cache.
  const date = "2026-11-01T00:00:00Z"
  execFileSync("git", ["-C", up, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"], { env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
  return { up, commit: git(up, ["rev-parse", "HEAD"]) }
}

/** The inputs of the two wordsmith skills the words recipe takes. */
export const wordsmithInputs = (up: string, commit: string) => ({ edit: inputOf(up, commit, "skills/edit"), speak: inputOf(up, commit, "skills/speak") })

/** A collection from `storeFiles` (changed by `edit`), with words built into the default HOME's cache. */
export function storeFixture(edit?: (files: Record<string, unknown>) => void, prefix = "tbx-store-") {
  const root = tmpDir(prefix)
  const { up, commit } = wordsmith(root)
  const files = storeFiles(`file://${up}`, commit, wordsmithInputs(up, commit))
  edit?.(files)
  const store = path.join(root, "store")
  write(store, files)
  if (files["plugins/words/recipe.json"]) {
    const r = tbx(["build", "words", "--store", store])
    if (r.status !== 0) throw new Error(`fixture build (${r.status}): ${r.stderr}${r.stdout}`)
  }
  return { store, commit, up }
}
