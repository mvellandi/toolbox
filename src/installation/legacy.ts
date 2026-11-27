// Project files written by the legacy CLI (bin/toolbox.mjs in the private store).
// Decoded tolerantly: unknown fields are ignored, so newer or older writers still read.
import { Schema } from "effect"

const Names = Schema.Array(Schema.String)

/** `.agents/toolbox.json`: the committed pin. One toolbox (`toolbox`) or several (`toolboxes`). */
export const LegacyPin = Schema.Struct({
  toolbox: Schema.optionalKey(Schema.String),
  toolboxes: Schema.optionalKey(Names),
  mcp: Schema.optionalKey(Names),
  agentsMd: Schema.optionalKey(Schema.Boolean)
})
export type LegacyPin = typeof LegacyPin.Type

/** What one install wrote into the project, per harness. */
export const Generated = Schema.Struct({
  plugins: Names,
  links: Names,
  createdFiles: Names,
  createdDirs: Names,
  mcp: Schema.Struct({ claude: Names, codex: Names, kimi: Names }),
  skipped: Schema.optionalKey(Names)
})
export type Generated = typeof Generated.Type

/** `.agents/toolbox.lock.json`: the installed toolboxes and their plugins. */
export const LegacyLock = Schema.Struct({
  toolbox: Schema.optionalKey(Schema.String),
  toolboxes: Schema.optionalKey(Names),
  installedAt: Schema.String,
  plugins: Schema.Array(Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    skills: Names,
    mcpServers: Names
  })),
  generated: Generated
})
export type LegacyLock = typeof LegacyLock.Type

/** `.agents/toolbox-mcp.lock.json`: project MCP servers, and those waiting for environment variables. */
export const LegacyMcpLock = Schema.Struct({
  installedAt: Schema.String,
  servers: Schema.Record(Schema.String, Schema.Unknown),
  pending: Schema.Record(Schema.String, Names),
  generated: Generated
})
export type LegacyMcpLock = typeof LegacyMcpLock.Type

/** A pin or lock names one toolbox or several; both read as a list. */
export const toolboxList = (o: { readonly toolbox?: string; readonly toolboxes?: ReadonlyArray<string> } | null): ReadonlyArray<string> =>
  o?.toolboxes ?? (o?.toolbox ? [o.toolbox] : [])
