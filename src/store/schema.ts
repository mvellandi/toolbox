// Files of a collection: toolboxes/, plugins/ and servers/ (the catalog is in catalog-schema.ts), with their `$schema`
// URLs. Decoded tolerantly: fields the CLI does not read are ignored (`tbx check` is strict).
import { Schema } from "effect"

/** Where the JSON Schemas of collection files are published (generated from these schemas: `npm run schemas`). */
export const SCHEMA_BASE = "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/"
export type CollectionFileKind = "collection" | "toolbox" | "recipe" | "server" | "catalog-entry" | "catalog-upstream" | "catalog-categories" | "catalog-overlap"
export const schemaUrl = (kind: CollectionFileKind) => `${SCHEMA_BASE}${kind}.schema.json`
/** The value with its `$schema` first, as every collection file tbx writes has it, so that editors complete and check hand edits. */
export const withSchema = <T extends object>(kind: CollectionFileKind, value: T) => {
  const { $schema: _, ...rest } = value as T & { $schema?: unknown }
  return { $schema: schemaUrl(kind), ...rest }
}
const SchemaRef = Schema.optionalKey(Schema.String).annotate({ description: "The JSON Schema of this file, for editors" })

const Names = Schema.Array(Schema.String)

/**
 * Names and paths from a collection become paths on disk (caches, builds, projects); a collection
 * can come from someone else, so they are checked when it is read.
 */
export const ID_RE = /^[a-z0-9][a-z0-9._-]*$/
/** A relative path inside a folder: no empty, `.` or `..` segment, no backslash. */
export const SAFE_PATH_RE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^/\\\0]+(?:\/[^/\\\0]+)*$/
export const Id = Schema.String.pipe(Schema.check(Schema.isPattern(ID_RE, { message: "lowercase letters, digits, dots, hyphens or underscores, starting with a letter or digit" })))
export const SafePath = Schema.String.pipe(Schema.check(Schema.isPattern(SAFE_PATH_RE, { message: "a relative path inside the folder (no .., no leading /)" })))

/** `toolboxes/<name>.json`: a toolbox, a named list of plugins. */
const ToolboxPlugin = Schema.Union([
  Id,
  Schema.Struct({ plugin: Id, only: Schema.Array(SafePath) })
])
export type ToolboxPlugin = typeof ToolboxPlugin.Type

export const ToolboxDefinition = Schema.Struct({
  $schema: SchemaRef,
  name: Schema.String.annotate({ description: "The toolbox's name, as projects pin it: the file name without .json" }),
  description: Schema.optionalKey(Schema.String).annotate({ description: "What kind of work it is for" }),
  plugins: Schema.Array(ToolboxPlugin).annotate({ description: "Whole plugin names or fixed subsets of recipe skill destinations" })
})
export type ToolboxDefinition = typeof ToolboxDefinition.Type
export const toolboxPluginName = (entry: ToolboxPlugin) => typeof entry === "string" ? entry : entry.plugin
export const hasSubsets = (definition: ToolboxDefinition) => definition.plugins.some((entry) => typeof entry !== "string")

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

/**
 * Who can fetch a source (docs/design/sharing-collections.md): `public` (anyone), `premium` (paid,
 * needs a token) or `private` (personal: never published, set by hand).
 */
export const Access = Schema.Literals(["public", "premium", "private"])
export type Access = typeof Access.Type

/**
 * A source recipes take parts from: a catalog entry with a git or vendor (`api`) locator, seen
 * the way builds, the cache and availability need it (`sourcesOf` in catalog-schema.ts).
 */
export interface Source {
  readonly url?: string
  readonly api?: string
  readonly branch?: string
  /** The entry's license, as the owner concluded it. */
  readonly license?: string
  readonly access?: Access
}

/** A source's access: as recorded, else premium for a vendor source and public for the rest. */
export const accessOf = (src: Source): Access => src.access ?? (src.api ? "premium" : "public")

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
