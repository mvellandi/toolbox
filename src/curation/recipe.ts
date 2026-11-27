// A plugin's recipe (docs/design/collection-format.md): which upstream folders it takes, at
// which revision, where they go, and the declarative adjustments. No skill content.
import { Schema } from "effect"
import type { Adapt, Upstream } from "../store/schema.ts"

export const RecipePart = Schema.Struct({
  source: Schema.String,
  /** The upstream folder. */
  path: Schema.String,
  /** Where it goes in the plugin, such as `skills/<name>`. */
  to: Schema.String,
  /** A git commit, or a vendor snapshot (a local identifier). */
  revision: Schema.String,
  /** What was taken: `git:<tree id>`. Absent in recipes converted from a legacy store. */
  input: Schema.optionalKey(Schema.String),
  /** What the build made of it: `t0:` (legacy hash) or `t1:`. */
  output: Schema.optionalKey(Schema.String),
  importedAt: Schema.optionalKey(Schema.String)
})
export type RecipePart = typeof RecipePart.Type

const Texts = Schema.Record(Schema.String, Schema.String)

export const Recipe = Schema.Struct({
  about: Schema.optionalKey(Schema.String),
  parts: Schema.Array(RecipePart),
  names: Schema.optionalKey(Texts),
  descriptions: Schema.optionalKey(Texts),
  summaries: Schema.optionalKey(Texts)
})
export type Recipe = typeof Recipe.Type

/** The recipe a legacy store records in `upstream.json` and `adapt.json`. */
export const legacyRecipe = (upstream: Upstream, adapt: Adapt): Recipe => ({
  ...(adapt.about !== undefined && { about: adapt.about }),
  parts: upstream.parts.map((p) => ({
    source: p.source,
    path: p.path,
    to: p.local,
    revision: p.commit,
    output: `t0:${p.hash}`,
    ...(p.importedAt !== undefined && { importedAt: p.importedAt })
  })),
  names: adapt.names,
  descriptions: adapt.descriptions,
  summaries: adapt.shorts
})

export const lastSegment = (p: string) => p.slice(p.lastIndexOf("/") + 1)
