// The installation receipt (.agents/toolbox.receipt.json): what a project has, and what tbx
// owns in it (docs/design/install.md).
import { Schema } from "effect"

const Names = Schema.Array(Schema.String)
const PerHarness = Schema.Struct({ claude: Names, codex: Names, kimi: Names })
export type PerHarness = typeof PerHarness.Type

export const Receipt = Schema.Struct({
  format: Schema.Literal(1),
  collection: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String), root: Schema.String })),
  /** Every collection read, when there are several (docs/design/sharing-collections.md, F). */
  collections: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, root: Schema.String }))),
  installedAt: Schema.String,
  toolboxes: Names,
  plugins: Schema.Array(Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    build: Schema.optionalKey(Schema.String),
    /** The collection it came from, when there are several. */
    collection: Schema.optionalKey(Schema.String),
    skills: Names,
    servers: Names
  })),
  /** Project servers by id; `pending` names required variables that are not set. */
  servers: Schema.Record(Schema.String, Schema.Struct({ pending: Schema.optionalKey(Names) })),
  owned: Schema.Struct({
    /** Plugin copies and links. */
    paths: Names,
    createdFiles: Names,
    createdDirs: Names,
    /** Server names written per harness, for plugin servers and for project servers. */
    mcp: Schema.Struct({ plugins: PerHarness, project: PerHarness })
  }),
  /** Servers a harness cannot express, with the reason. */
  skipped: Names,
  /** Recipe parts this machine could not have: premium without a token, private not in the cache. */
  leftOut: Schema.optionalKey(Schema.Array(Schema.Struct({
    plugin: Schema.String,
    to: Schema.String,
    source: Schema.String,
    access: Schema.Literals(["premium", "private"]),
    reason: Schema.String
  }))),
  /** Plugins not installed because they need a part that was left out. */
  notInstalled: Schema.optionalKey(Schema.Array(Schema.Struct({ plugin: Schema.String, reason: Schema.String }))),
  /** MCP servers of an imported collection not written until approved (`tbx mcp approve`). */
  needsReview: Schema.optionalKey(Schema.Array(Schema.Struct({ server: Schema.String, summary: Schema.String })))
})
export type Receipt = typeof Receipt.Type

export const emptyHarness: PerHarness = { claude: [], codex: [], kimi: [] }
