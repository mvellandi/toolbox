// Shared by the black-box tests: the bundled CLI, and throwaway projects and collections.
// Fixtures are synthetic: no real skill content.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { GIT_ENV, git, write } from "./fixtures.ts"

export const TBX = path.resolve(import.meta.dirname, "..", "dist", "tbx.mjs")

export interface Result { readonly status: number | null; readonly stdout: string; readonly stderr: string }

export const tmpDir = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

/** Every run gets a throwaway HOME (caches, config), unless the test passes its own. */
const TEST_HOME = tmpDir("tbx-home-")
const BASE_ENV: Record<string, string | undefined> = { ...process.env, HOME: TEST_HOME }
for (const k of ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TOOLBOX_COLLECTION", "KIMI_CODE_HOME"]) delete BASE_ENV[k]

export const tbx = (args: Array<string>, env: Record<string, string> = {}): Result => {
  const r = spawnSync(process.execPath, [TBX, ...args], { encoding: "utf8", env: { ...BASE_ENV, ...env } })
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
export const storeFiles = (url: string, commit: string): Record<string, unknown> => ({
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
  "sources.json": { sources: { wordsmith: { url, license: "MIT" }, fresh: { url: "https://example.com/fresh" } } },
  "CATALOG.md": [
    "# Catalog",
    "",
    "## Writing",
    "",
    "### Wordsmith",
    "",
    "- **id:** `wordsmith`",
    "- **url:** https://github.com/example/wordsmith/tree/main/skills",
    "- **kind:** skills",
    "- **license:** MIT",
    `- **reviewed:** 2026-11-01 at commit \`${commit.slice(0, 7)}\``,
    "- **summary:** Skills for prose.",
    "- **parts:**",
    "  - `skills/edit` edits prose.",
    "  - `skills/speak` writes in a voice.",
    "  - `skills/rhyme` rhymes.",
    "",
    "### Fresh",
    "",
    "- **id:** `fresh`",
    "- **kind:** skills",
    "- **summary:** Added as a source, nothing imported yet.",
    "",
    "### Noise",
    "",
    "- **id:** `noise`",
    "- **kind:** skills",
    "- **verdict:** skip",
    "- **summary:** Rejected as a whole.",
    "",
    "## Tools",
    "",
    "### Context server",
    "",
    "- **id:** `context`",
    "- **kind:** mcp",
    "- **summary:** A project server.",
    "",
    "### Linter",
    "",
    "- **id:** `linter`",
    "- **kind:** tool",
    "- **summary:** A command-line tool.",
    "",
    "## Overlaps",
    "",
    "- **Editing:** `edit` and `circle` both shape things; `shapes` is a plugin; `nothing` is not in the store.",
    ""
  ].join("\n")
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

/** A collection from `storeFiles` (changed by `edit`), with words built into the default HOME's cache. */
export function storeFixture(edit?: (files: Record<string, unknown>) => void, prefix = "tbx-store-") {
  const root = tmpDir(prefix)
  const { up, commit } = wordsmith(root)
  const files = storeFiles(`file://${up}`, commit)
  edit?.(files)
  const store = path.join(root, "store")
  write(store, files)
  if (files["plugins/words/recipe.json"]) {
    const r = tbx(["build", "words", "--store", store])
    if (r.status !== 0) throw new Error(`fixture build (${r.status}): ${r.stderr}${r.stdout}`)
  }
  return { store, commit, up }
}
