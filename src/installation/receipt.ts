// The installation receipt (.agents/toolbox.receipt.json): what a project has, and what tbx
// owns in it. It replaces the legacy CLI's two locks, which are read and converted when a
// project has no receipt yet (docs/design/install.md).
import { Schema } from "effect"
import type { LegacyLock, LegacyMcpLock } from "./legacy.ts"
import { toolboxList } from "./legacy.ts"

const Names = Schema.Array(Schema.String)
const PerHarness = Schema.Struct({ claude: Names, codex: Names, kimi: Names })
export type PerHarness = typeof PerHarness.Type

export const Receipt = Schema.Struct({
  format: Schema.Literal(1),
  collection: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String), root: Schema.String })),
  installedAt: Schema.String,
  toolboxes: Names,
  plugins: Schema.Array(Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    build: Schema.optionalKey(Schema.String),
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
  skipped: Names
})
export type Receipt = typeof Receipt.Type

export const emptyHarness: PerHarness = { claude: [], codex: [], kimi: [] }

/** The receipt the legacy locks describe. */
export const fromLegacy = (lock: LegacyLock | undefined, mcp: LegacyMcpLock | undefined): Receipt => {
  const union = (a: ReadonlyArray<string> = [], b: ReadonlyArray<string> = []) => [...new Set([...a, ...b])]
  const g = lock?.generated, m = mcp?.generated
  return {
    format: 1,
    installedAt: lock?.installedAt ?? mcp?.installedAt ?? "",
    toolboxes: lock ? toolboxList(lock) : [],
    plugins: (lock?.plugins ?? []).map((p) => ({ name: p.name, version: p.version, skills: p.skills, servers: p.mcpServers })),
    servers: Object.fromEntries(Object.keys(mcp?.servers ?? {}).map((id) => [id, mcp?.pending[id] ? { pending: mcp.pending[id]! } : {}])),
    owned: {
      paths: union(g?.plugins, g?.links),
      createdFiles: union(g?.createdFiles, m?.createdFiles),
      createdDirs: union(g?.createdDirs, m?.createdDirs),
      mcp: { plugins: g?.mcp ?? emptyHarness, project: m?.mcp ?? emptyHarness }
    },
    skipped: union(g?.skipped, m?.skipped)
  }
}
