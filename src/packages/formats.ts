// The formats of skills and plugins, as Effect schemas: an Agent Skills `SKILL.md` frontmatter,
// an Agent Plugins 1.0 manifest and `mcp.json`, and what tbx reads from harness plugin manifests
// (Claude Code, Codex, Cursor and others), which most published plugins use.
import { Schema } from "effect"

export const AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
export const AGENT_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"

/** An Agent Plugins name: 1 to 64 of a-z, 0-9, `-` and `.`, alphanumeric at both ends, no `--` or `..`. tbx uses it for skills too. */
export const NAME_RE = /^(?!.*--)(?!.*\.\.)[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/
/** An Agent Skills name: the same without dots. */
export const SKILL_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const SKILL_DESCRIPTION_MAX = 1024

const Name = Schema.String.pipe(Schema.check(Schema.isPattern(NAME_RE, { message: "1 to 64 lowercase letters, digits, hyphens or dots, starting and ending with a letter or digit" })))
const NonEmpty = Schema.String.pipe(Schema.check(Schema.isMinLength(1, { message: "must not be empty" })))

/**
 * The frontmatter of a `SKILL.md` (Agent Skills), as tbx's frontmatter reader returns it: each
 * field a string. Fields a harness adds (`disable-model-invocation`, `argument-hint`, ...) pass.
 */
export const SkillFrontmatter = Schema.Struct({
  name: Name,
  description: NonEmpty,
  license: Schema.optionalKey(Schema.String),
  compatibility: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.String),
  "allowed-tools": Schema.optionalKey(Schema.String)
})
export type SkillFrontmatter = typeof SkillFrontmatter.Type

const Person = Schema.Union([Schema.String, Schema.Struct({ name: Schema.String, email: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) })])

/** An Agent Plugins 1.0 `plugin.json`. Other top-level fields are ignored, with a warning. */
export const AgentPluginManifest = Schema.Struct({
  $schema: Schema.Literal(AGENT_PLUGIN_SCHEMA),
  name: Name,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Person),
  homepage: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.Union([Schema.String, Schema.Struct({ type: Schema.optionalKey(Schema.String), url: Schema.String })])),
  license: Schema.optionalKey(Schema.String),
  keywords: Schema.optionalKey(Schema.Array(Schema.String)),
  extensions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
export type AgentPluginManifest = typeof AgentPluginManifest.Type
export const MANIFEST_FIELDS = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"])

/** An Agent Plugins 1.0 `mcp.json`: nothing but `$schema` and `mcpServers`. */
export const AgentMcpConfig = Schema.Struct({
  $schema: Schema.Literal(AGENT_MCP_SCHEMA),
  mcpServers: Schema.Record(Schema.String, Schema.Unknown)
})

/** What tbx reads from a harness plugin manifest. */
export const HarnessManifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.Unknown),
  /** Claude Code: skill folders, or folders of skills, instead of `skills/`. */
  skills: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]))
})
export type HarnessManifest = typeof HarnessManifest.Type

/** Where harnesses keep their plugin manifests, in the order tbx prefers them for name and description. */
export const HARNESS_MANIFESTS: ReadonlyArray<{ readonly harness: string; readonly file: string }> = [
  { harness: "Claude Code", file: ".claude-plugin/plugin.json" },
  { harness: "Codex", file: ".codex-plugin/plugin.json" },
  { harness: "Cursor", file: ".cursor-plugin/plugin.json" },
  { harness: "Gemini CLI", file: "gemini-extension.json" },
  { harness: "Grok", file: ".grok-plugin/plugin.json" },
  { harness: "Devin", file: ".devin-plugin/plugin.json" },
  { harness: "Antigravity", file: ".agy/plugin.json" },
  // A plugin.json without the Agent Plugins $schema: some plugins ship one for other harnesses.
  { harness: "plugin.json", file: "plugin.json" }
]

/** An Agent Plugin's plugin.json names the spec in `$schema`; any other plugin.json is a harness manifest. */
export const isAgentPluginManifest = (raw: unknown) =>
  typeof raw === "object" && raw !== null && typeof (raw as { $schema?: unknown }).$schema === "string" && (raw as { $schema: string }).$schema.startsWith("https://agent-plugins.org/")

/** Marketplace files: lists of plugins for a harness to install. tbx lists them and does not follow them. */
export const MARKETPLACE_RE = /(^|\/)(\.[a-z-]+-plugin|\.agents\/plugins)\/marketplace\.json$/

/** License and notice files, which travel with what they cover. */
export const LICENSE_RE = /^(LICEN[CS]E|COPYING|NOTICE)([.-][^/]*)?$/i
