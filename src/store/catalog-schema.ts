// The catalog (docs/design/catalog-listing.md): per entry `catalog/<id>/entry.json` (owner and
// agent), `review.md` (prose, never parsed) and `upstream.json` (tbx only), plus
// `catalog/categories.json` and `catalog/overlaps/<job>.json`. Decoded strictly: an unknown field
// is an error, so a misspelled key cannot hide a judgment.
import { Schema } from "effect"
import type { Source } from "./schema.ts"
import { Access, Id, SAFE_PATH_RE } from "./schema.ts"

const SchemaRef = Schema.optionalKey(Schema.String).annotate({ description: "The JSON Schema of this file, for editors" })
const Day = Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/, { message: "a date, YYYY-MM-DD" })))

/** A part's path: a folder or file of the repository (as a recipe's `path`), `server` for a server, `.` for an entry without parts. */
export const PART_RE = new RegExp(`^(?:\\.|${SAFE_PATH_RE.source.slice(1, -1)})$`)
export const PartPath = Schema.String.pipe(Schema.check(Schema.isPattern(PART_RE, { message: "a path relative to the repository root, `server`, or `.`" })))
/** The one part of an mcp-server entry, and of an entry with nothing to fetch. */
export const SERVER_PART = "server"
export const WHOLE_PART = "."

export const EntryKind = Schema.Literals(["skills", "plugin", "collection", "mcp-server", "tool"])
export type EntryKind = typeof EntryKind.Type

export const Locator = Schema.Union([
  Schema.Struct({
    git: Schema.String.annotate({ description: "The repository URL" }),
    ref: Schema.optionalKey(Schema.String).annotate({ description: "The branch to follow (default: the repository's default)" }),
    scope: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isPattern(SAFE_PATH_RE)))).annotate({ description: "The folder the entry is restricted to" })
  }),
  Schema.Struct({ npm: Schema.String.annotate({ description: "An npm package" }) }),
  Schema.Struct({ api: Schema.String.annotate({ description: "A vendor adapter" }) }),
  Schema.Struct({ remote: Schema.String.annotate({ description: "A hosted MCP server's URL" }) }),
  Schema.Struct({ manual: Schema.String.annotate({ description: "A web page; nothing tbx can fetch" }) })
])
export type Locator = typeof Locator.Type

export const Portability = Schema.Literals(["portable", "harness-specific", "not-portable"])
export const RiskFlag = Schema.Literals(["scripts", "network", "paid-api", "writes-outside-project", "credentials", "unpinned-dependency"])
export const DecisionState = Schema.Literals(["pending", "allow", "deny"])
export type DecisionState = typeof DecisionState.Type
export const Basis = Schema.Literals(["review", "upgrade"])
export type Basis = typeof Basis.Type

export const ReviewRecord = Schema.Struct({
  date: Day,
  commit: Schema.optionalKey(Schema.String).annotate({ description: "The commit (or vendor snapshot) that was read" }),
  input: Schema.optionalKey(Schema.String).annotate({ description: "What was read: git:<tree or blob id>, or server:<digest>" })
})
export type ReviewRecord = typeof ReviewRecord.Type

/** A copied collection's decision, kept as a note: the new owner decides. */
export const PublisherDecision = Schema.Struct({
  state: DecisionState,
  input: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  date: Schema.optionalKey(Day)
})

export const PartDecision = Schema.Struct({
  state: DecisionState,
  input: Schema.optionalKey(Schema.String).annotate({ description: "The input it approves (an allow)" }),
  commit: Schema.optionalKey(Schema.String).annotate({ description: "The commit that input was read at: an import takes it when the head differs" }),
  date: Day,
  basis: Schema.optionalKey(Basis).annotate({ description: "review: approved after reading that input; upgrade: the owner confirmed an upstream change, nobody read it" }),
  publisher: Schema.optionalKey(PublisherDecision).annotate({ description: "In a copied collection: the publisher's decision" })
})
export type PartDecision = typeof PartDecision.Type

export const CatalogPart = Schema.Struct({
  summary: Schema.optionalKey(Schema.String).annotate({ description: "What it does, in our own words" }),
  portability: Schema.optionalKey(Portability),
  flags: Schema.optionalKey(Schema.Array(RiskFlag)),
  review: Schema.optionalKey(ReviewRecord),
  decision: Schema.optionalKey(PartDecision)
})
export type CatalogPart = typeof CatalogPart.Type

export const CatalogEntry = Schema.Struct({
  $schema: SchemaRef,
  id: Id.annotate({ description: "The source id recipes name; the folder name" }),
  title: Schema.String,
  kind: EntryKind,
  locator: Locator,
  access: Schema.optionalKey(Access),
  install: Schema.optionalKey(Schema.Literal("project")).annotate({ description: "An mcp-server that projects pin (servers/<id>.json)" }),
  maintainer: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String).annotate({ description: "The owner's conclusion about the terms" }),
  categories: Schema.Array(Id),
  listed: Schema.Struct({ date: Day, note: Schema.optionalKey(Schema.String).annotate({ description: "Why it is listed" }) }),
  madeFor: Schema.optionalKey(Schema.Array(Schema.Struct({ value: Schema.String, evidence: Schema.String }))),
  parts: Schema.Record(PartPath, CatalogPart),
  decision: Schema.optionalKey(Schema.Struct({ state: Schema.Literal("deny"), date: Day })).annotate({ description: "deny blocks every part" }),
  trials: Schema.optionalKey(Schema.Array(Schema.Struct({
    date: Day,
    parts: Schema.Array(PartPath),
    commit: Schema.optionalKey(Schema.String),
    harness: Schema.String
  })))
})
export type CatalogEntry = typeof CatalogEntry.Type

export const UpstreamPart = Schema.Struct({
  kind: Schema.Literals(["skill", "plugin", "folder", "file"]),
  name: Schema.optionalKey(Schema.String),
  input: Schema.String,
  files: Schema.Number,
  lines: Schema.Number,
  check: Schema.Struct({ errors: Schema.Number, warnings: Schema.Number }).annotate({ description: "How many problems the package check found (no messages: they can quote upstream text)" })
})
export type UpstreamPart = typeof UpstreamPart.Type

export const CatalogUpstream = Schema.Struct({
  $schema: SchemaRef,
  observed: Schema.Struct({ commit: Schema.String, date: Day, tbx: Schema.String }),
  license: Schema.optionalKey(Schema.Struct({ spdx: Schema.optionalKey(Schema.String), files: Schema.Array(Schema.String) })),
  packaging: Schema.optionalKey(Schema.Struct({ manifests: Schema.Array(Schema.String), marketplaces: Schema.Array(Schema.String) })),
  parts: Schema.Record(Schema.String, UpstreamPart)
})
export type CatalogUpstream = typeof CatalogUpstream.Type

export const CatalogCategories = Schema.Struct({
  $schema: SchemaRef,
  categories: Schema.Record(Id, Schema.Struct({ title: Schema.String, about: Schema.optionalKey(Schema.String) }))
})
export type CatalogCategories = typeof CatalogCategories.Type

/** `<entry id>:<part path>`. */
export const PartRef = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]*:.+$/, { message: "<entry id>:<part path>" })))
export const CatalogOverlap = Schema.Struct({
  $schema: SchemaRef,
  title: Schema.String,
  parts: Schema.Array(PartRef),
  others: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: "Things outside the catalog" })),
  note: Schema.optionalKey(Schema.String)
})
export type CatalogOverlap = typeof CatalogOverlap.Type

/** The strict decoding every catalog file gets. */
export const STRICT = { onExcessProperty: "error" } as const

// ---------- writing ----------

// Written by encoding through the schema: the keys come out in the order the schema declares
// them, a field the schema drops cannot be written, and an invalid value fails before the write.
const encodeEntry = Schema.encodeSync(CatalogEntry)
const encodeUpstream = Schema.encodeSync(CatalogUpstream)
const sortedKeys = <V>(r: Readonly<Record<string, V>>) => Object.fromEntries(Object.keys(r).sort().map((k) => [k, r[k]!]))

/** `entry.json`, with its keys in one order and its parts by path, so that diffs stay small. */
export const entryText = (schemaUrl: string, e: CatalogEntry) =>
  JSON.stringify(encodeEntry({ ...e, $schema: schemaUrl, parts: sortedKeys(e.parts) }), null, 2) + "\n"

/** `upstream.json`, parts by path. */
export const upstreamText = (schemaUrl: string, u: CatalogUpstream) =>
  JSON.stringify(encodeUpstream({ ...u, $schema: schemaUrl, parts: sortedKeys(u.parts) }), null, 2) + "\n"

// ---------- the read model ----------

export interface CatalogRecord {
  readonly entry: CatalogEntry
  /** None for an entry with nothing to fetch, or one not refreshed yet. */
  readonly upstream: CatalogUpstream | undefined
  /** review.md, as written. */
  readonly review: string | undefined
}

/** One collection's catalog. */
export interface Catalog {
  /** By id. */
  readonly entries: ReadonlyMap<string, CatalogRecord>
  readonly categories: CatalogCategories["categories"]
  /** By file name without .json. */
  readonly overlaps: ReadonlyMap<string, CatalogOverlap>
}

export const emptyCatalog: Catalog = { entries: new Map(), categories: {}, overlaps: new Map() }

/** An entry as a source recipes can take parts from: one with a git or vendor locator. */
export const sourceOf = (e: CatalogEntry): Source | undefined => {
  const l = e.locator
  const common = { ...(e.license !== undefined && { license: e.license }), ...(e.access !== undefined && { access: e.access }) }
  return "git" in l ? { url: l.git, ...(l.ref !== undefined && { branch: l.ref }), ...common } : "api" in l ? { api: l.api, ...common } : undefined
}

/** The sources of a catalog, by id: never an entry denied as a whole (nothing fetches it). */
export const sourcesOf = (catalog: Catalog): Record<string, Source> => {
  const out: Record<string, Source> = {}
  for (const [id, { entry }] of catalog.entries) {
    const src = entry.decision?.state === "deny" ? undefined : sourceOf(entry)
    if (src) out[id] = src
  }
  return out
}
