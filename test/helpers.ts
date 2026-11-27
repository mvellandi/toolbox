// Shared by the black-box tests: the bundled CLI, the legacy CLI (when LEGACY_TOOLBOX is set)
// and throwaway projects and stores. Fixtures are synthetic: no real skill content.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const TBX = path.resolve(import.meta.dirname, "..", "dist", "tbx.mjs")
export const LEGACY = process.env.LEGACY_TOOLBOX
export const legacySkip = !LEGACY && "set LEGACY_TOOLBOX to the legacy bin/toolbox.mjs"

export interface Result { readonly status: number | null; readonly stdout: string; readonly stderr: string }

export const tbx = (args: Array<string>, env: Record<string, string> = {}): Result => {
  const r = spawnSync(process.execPath, [TBX, ...args], { encoding: "utf8", env: { ...process.env, ...env } })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** The legacy CLI takes its store from its own location, so it runs from a copy in `store/bin/`. */
export const legacy = (args: Array<string>, store?: string, env: Record<string, string> = {}): Result => {
  let bin = LEGACY!
  if (store) {
    bin = path.join(store, "bin", "toolbox.mjs")
    fs.mkdirSync(path.dirname(bin), { recursive: true })
    fs.copyFileSync(LEGACY!, bin)
  }
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { ...process.env, ...env } })
  // The command is now `tbx`; hints in messages name it.
  return { status: r.status, stdout: r.stdout.replaceAll("`toolbox ", "`tbx "), stderr: r.stderr }
}

export const tmpDir = (prefix: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))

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

/** A store in the legacy layout: three plugins, three toolboxes, a project server, a catalog. */
export const storeFiles = (): Record<string, unknown> => ({
  "definitions/writing.json": { name: "writing", description: "Writing: prose.", plugins: ["words"] },
  "definitions/design.json": { name: "design", description: "Design work.", plugins: ["shapes", "words"] },
  "definitions/empty.json": { name: "empty", plugins: [] },
  "plugins/words/plugin.json": { $schema: PLUGIN_SCHEMA, name: "words", version: "1.2.0", description: "Words and prose. Second sentence." },
  "plugins/words/skills/edit/SKILL.md": skill("edit", "description: >-\n  Edit prose for clarity.\n  Keeps the voice."),
  "plugins/words/skills/voice/SKILL.md": skill("voice", "description: \"Write in the owner's voice! Then more.\"\ndisable-model-invocation: true"),
  "plugins/words/adapt.json": { about: "Test adjustments.", shorts: { edit: "Edit prose, one line" } },
  "plugins/shapes/plugin.json": { $schema: PLUGIN_SCHEMA, name: "shapes", version: "0.1.0", description: "Shapes for interfaces, a description long enough to be cut at a hundred and ten characters by the summary rule of the command line" },
  "plugins/shapes/skills/circle/SKILL.md": skill("circle", "description: Draw circles. Use when round things are needed."),
  "plugins/shapes/skills/square/SKILL.md": skill("square", "description: Draw squares?"),
  "plugins/shapes/mcp.json": { $schema: MCP_SCHEMA, mcpServers: { geometry: { type: "stdio", command: "node", args: [] } } },
  "plugins/orphan/plugin.json": { $schema: PLUGIN_SCHEMA, name: "orphan", version: "0.0.1" },
  "servers/context.json": { name: "context", description: "A test server.", server: { type: "streamable-http", url: "https://example.com/mcp" } },
  "plugins/words/upstream.json": {
    parts: [
      { source: "wordsmith", path: "skills/edit", commit: "1111111aaaaaaa", local: "skills/edit", importedAt: "2026-11-01", hash: "0000000000000000" },
      { source: "wordsmith", path: "skills/speak", commit: "1111111aaaaaaa", local: "skills/voice", importedAt: "2026-11-01", hash: "0000000000000000" }
    ]
  },
  "sources.json": { sources: { wordsmith: { url: "https://example.com/wordsmith", license: "MIT" }, fresh: { url: "https://example.com/fresh" } } },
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
    "- **reviewed:** 2026-11-01 at commit `1111111`",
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
