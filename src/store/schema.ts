// Files of a collection: toolboxes/, plugins/, servers/ and sources.json, with their `$schema`
// URLs. Decoded tolerantly: fields the CLI does not read are ignored (`tbx check` is strict).
import { Schema } from "effect"

/** Where the JSON Schemas of collection files are published (generated from these schemas: `npm run schemas`). */
export const SCHEMA_BASE = "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/"
export type CollectionFileKind = "collection" | "toolbox" | "recipe" | "sources" | "server"
export const schemaUrl = (kind: CollectionFileKind) => `${SCHEMA_BASE}${kind}.schema.json`
/** The value with its `$schema` first, as every collection file tbx writes has it, so that editors complete and check hand edits. */
export const withSchema = <T extends object>(kind: CollectionFileKind, value: T) => {
  const { $schema: _, ...rest } = value as T & { $schema?: unknown }
  return { $schema: schemaUrl(kind), ...rest }
}
const SchemaRef = Schema.optionalKey(Schema.String).annotate({ description: "The JSON Schema of this file, for editors" })

const Names = Schema.Array(Schema.String)

/** `toolboxes/<name>.json`: a toolbox, a named list of plugins. */
export const ToolboxDefinition = Schema.Struct({
  $schema: SchemaRef,
  name: Schema.String.annotate({ description: "The toolbox's name, as projects pin it: the file name without .json" }),
  description: Schema.optionalKey(Schema.String).annotate({ description: "What kind of work it is for" }),
  plugins: Names.annotate({ description: "Plugins of the collection (plugins/<name>/)" })
})
export type ToolboxDefinition = typeof ToolboxDefinition.Type

/** `plugins/<name>/plugin.json` (Agent Plugins 1.0). */
export const PluginManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String)
})
export type PluginManifest = typeof PluginManifest.Type

/** `plugins/<name>/mcp.json`: only the server names are read here. */
export const PluginMcp = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

/** A recipe part as `outdated`, the catalog and toolbox contents read it (`recipeUpstream`). */
export interface UpstreamPart {
  readonly source: string
  readonly path: string
  readonly commit: string
  /** Where it is in the plugin (the recipe's `to`). */
  readonly local: string
  readonly importedAt?: string
}
export interface Upstream {
  readonly parts: ReadonlyArray<UpstreamPart>
}

/** A recipe's adjustments (`recipeAdapt`): renames, descriptions and one-line summaries. */
export interface Adapt {
  readonly about?: string
  readonly names: Readonly<Record<string, string>>
  readonly descriptions: Readonly<Record<string, string>>
  readonly shorts: Readonly<Record<string, string>>
}

/** `sources.json`: the sources in use. A source has a git `url` or a vendor `api`. */
export const Source = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  api: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String),
  protected: Schema.optionalKey(Schema.Boolean)
})
export type Source = typeof Source.Type
export const SourcesFile = Schema.Struct({ $schema: SchemaRef, sources: Schema.Record(Schema.String, Source) })

/** `servers/<id>.json`: a project-level MCP server. */
export const ServerDefinition = Schema.Struct({
  $schema: SchemaRef,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  server: Schema.Struct({
    type: Schema.String,
    command: Schema.optionalKey(Schema.String),
    args: Schema.optionalKey(Names),
    url: Schema.optionalKey(Schema.String)
  }),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})
export type ServerDefinition = typeof ServerDefinition.Type
