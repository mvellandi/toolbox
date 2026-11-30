// A plugin's recipe (docs/design/collection-format.md): which upstream folders it takes, at
// which revision, where they go, and the declarative adjustments. No skill content.
import { createHash } from "node:crypto"
import { Schema } from "effect"
import type { Adapt, Upstream, UpstreamPart } from "./schema.ts"
import { Id, SafePath } from "./schema.ts"

export const RecipePart = Schema.Struct({
  source: Id.annotate({ description: "A source id: a catalog entry with a git or api locator" }),
  /** The upstream folder. */
  path: SafePath.annotate({ description: "The upstream folder or file" }),
  /** Where it goes in the plugin, such as `skills/<name>`. */
  to: SafePath.annotate({ description: "Where it goes in the plugin, such as skills/<name>; a different last segment renames a skill" }),
  /** A git commit, or a vendor snapshot (a local identifier). */
  revision: Schema.String.annotate({ description: "A git commit, or a vendor snapshot" }),
  /** What was taken: `git:<tree id>`. */
  input: Schema.optionalKey(Schema.String).annotate({ description: "What was taken: git:<tree or blob id>" }),
  /** What the build made of it: `t1:<sha256>`. */
  output: Schema.optionalKey(Schema.String).annotate({ description: "What the build made of it: t1:<sha256>" }),
  importedAt: Schema.optionalKey(Schema.String).annotate({ description: "YYYY-MM-DD" })
})
export type RecipePart = typeof RecipePart.Type

const Texts = Schema.Record(Schema.String, Schema.String)

/** The upstream plugin folder a recipe was imported from whole, and the revision its manifest was last taken at. */
export const Follows = Schema.Struct({
  source: Id,
  path: Schema.String,
  revision: Schema.String
})
export type Follows = typeof Follows.Type

export const Recipe = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String).annotate({ description: "The JSON Schema of this file, for editors" }),
  about: Schema.optionalKey(Schema.String).annotate({ description: "What the adjustments do, and the plugin's curation policy" }),
  follows: Schema.optionalKey(Follows).annotate({ description: "The upstream plugin folder this recipe was imported from whole; additions there show in tbx outdated" }),
  parts: Schema.Array(RecipePart),
  names: Schema.optionalKey(Texts).annotate({ description: "A skill name in backticks or bold, replaced across the plugin: old name to new" }),
  descriptions: Schema.optionalKey(Texts).annotate({ description: "A skill's frontmatter description, replaced: skill to new description" }),
  summaries: Schema.optionalKey(Texts).annotate({ description: "One-line summaries for tbx skills and .agents/toolbox.md" })
})
export type Recipe = typeof Recipe.Type

/** A plugin's recipe with its plugin.json, as the collection holds them. */
export interface PluginRecipe {
  readonly plugin: string
  readonly recipe: Recipe
  /** plugin.json, byte for byte (the build copies it). */
  readonly manifest: Uint8Array
}

/** The views of a recipe that outdated, the catalog and toolbox contents read. */
export const recipeUpstream = (recipe: Recipe): Upstream => ({
  parts: recipe.parts.map((p): UpstreamPart => ({
    source: p.source,
    path: p.path,
    commit: p.revision,
    local: p.to,
    ...(p.importedAt !== undefined && { importedAt: p.importedAt })
  }))
})
export const recipeAdapt = (recipe: Recipe): Adapt => ({
  ...(recipe.about !== undefined && { about: recipe.about }),
  names: recipe.names ?? {},
  descriptions: recipe.descriptions ?? {},
  shorts: recipe.summaries ?? {}
})

/** The recipe without the parts placed at these `to` paths (the parts an install leaves out). */
export const withoutParts = (recipe: Recipe, leave: ReadonlySet<string> | undefined): Recipe =>
  leave?.size ? { ...recipe, parts: recipe.parts.filter((p) => !leave.has(p.to)) } : recipe

export const lastSegment = (p: string) => p.slice(p.lastIndexOf("/") + 1)

/** Where an upstream skill ended up in the collection. */
export interface Placement {
  readonly plugin: string
  /** The skill's folder name in that plugin. */
  readonly local: string
}

/** Upstream skill name to placement, per source, over all recipes (later parts win). */
export const placements = (all: ReadonlyArray<{ readonly plugin: string; readonly recipe: Recipe }>) => {
  const bySource = new Map<string, Map<string, Placement>>()
  for (const { plugin, recipe } of all) {
    for (const p of recipe.parts) {
      // Only skills are placed; a plugin's other folders (scripts/, references/) are not linked to.
      if (!p.to.startsWith("skills/")) continue
      const idx = bySource.get(p.source) ?? new Map<string, Placement>()
      idx.set(lastSegment(p.path), { plugin, local: lastSegment(p.to) })
      bySource.set(p.source, idx)
    }
  }
  return bySource
}

/**
 * The cache key of a plugin's build: a digest of everything the build reads (plugin.json, the
 * parts and their revisions, names, descriptions, and where the sibling skills of its sources
 * live). Recorded digests, dates, `about` and summaries do not change the build and are left out.
 */
export const buildKey = (manifest: Uint8Array, recipe: Recipe, index: ReadonlyMap<string, ReadonlyMap<string, Placement>>) => {
  const sources = [...new Set(recipe.parts.map((p) => p.source))].sort()
  const sorted = (r: Readonly<Record<string, string>> | undefined) => Object.entries(r ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  const material = JSON.stringify({
    build: 1,
    manifest: Buffer.from(manifest).toString("base64"),
    parts: recipe.parts.map((p) => [p.source, p.path, p.to, p.revision]),
    names: sorted(recipe.names),
    descriptions: sorted(recipe.descriptions),
    placements: sources.map((s) => [s, [...(index.get(s) ?? new Map<string, Placement>())].map(([k, v]) => [k, v.plugin, v.local])])
  })
  return createHash("sha256").update(material).digest("hex").slice(0, 32)
}
