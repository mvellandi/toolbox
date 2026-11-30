// The import gate (docs/design/catalog-listing.md, "The import gate"): nothing enters a recipe or
// a project server without an `allow` of exactly what is taken, in the catalog of the collection
// that holds it. Pure: callers read the catalog and the inputs, and refuse before writing.
import type { Catalog, CatalogEntry, CatalogRecord, PartDecision } from "../store/catalog-schema.ts"
import { SERVER_PART, WHOLE_PART } from "../store/catalog-schema.ts"
import { serverDigest } from "../installation/server-review.ts"

/** What an operation takes: a recipe part's upstream path and input, or a server's `server:<digest>`. */
export interface Taken {
  readonly path: string
  readonly input: string | undefined
}

export interface Refusal {
  readonly path: string
  readonly reason: string
}

const short = (input: string) => input.replace(/^(\w+:)?(.{7}).*$/, "$1$2")

/** A project server's input: the digest `tbx mcp approve` uses, of its definition (the npm pin is inside). */
export const serverInput = (def: { readonly server: unknown; readonly env?: unknown }) => `server:${serverDigest({ server: def.server, env: def.env })}`

/**
 * Whether the collection's catalog allows taking these parts of entry `id`. Empty when it does;
 * otherwise every part that fails and why (the whole entry as path "" when it is missing or denied).
 */
export const authorizeImport = (catalog: Catalog, id: string, parts: ReadonlyArray<Taken>): Array<Refusal> => {
  const record = catalog.entries.get(id)
  if (!record) return [{ path: "", reason: `not in the catalog: run \`tbx catalog add\`, review it, then \`tbx catalog allow ${id} <path>\`` }]
  if (record.entry.decision?.state === "deny") return [{ path: "", reason: "denied in the catalog" }]
  const out: Array<Refusal> = []
  for (const t of parts) {
    const why = partRefusal(record.entry, t)
    if (why) out.push({ path: t.path, reason: why })
  }
  return out
}

const partRefusal = (entry: CatalogEntry, t: Taken): string | undefined => {
  const part = entry.parts[t.path]
  const d = part?.decision
  if (t.input === undefined) return "no input recorded"
  if (d?.state === "deny") return "denied in the catalog"
  if (d?.state !== "allow") {
    return part?.review
      ? `reviewed, not approved: \`tbx catalog allow ${entry.id} ${t.path}\``
      : `listed, not reviewed: read it, then \`tbx catalog reviewed ${entry.id} ${t.path}\` and \`tbx catalog allow\``
  }
  if (d.input !== t.input) return `approved at another input (${d.input ? short(d.input) : "none"}; this is ${short(t.input)})`
  return undefined
}

/** One line per refusal, for a message. */
export const refusalLines = (id: string, refusals: ReadonlyArray<Refusal>) => refusals.map((r) => `${r.path ? `${id}:${r.path}` : id}: ${r.reason}`)

/** The allow of a part, if it has one. */
export const allowOf = (catalog: Catalog, id: string, path: string): PartDecision | undefined => {
  const d = catalog.entries.get(id)?.entry.parts[path]?.decision
  return d?.state === "allow" ? d : undefined
}

// ---------- depth ----------

export type Depth = "listed" | "read" | "tried"

/** Computed, never written: read when there is a review record, tried when a trial names the part too. */
export const depthOf = (entry: CatalogEntry, path: string): Depth =>
  !entry.parts[path]?.review ? "listed" : entry.trials?.some((t) => t.parts.includes(path)) ? "tried" : "read"

/** Every part of an entry: those with judgments, and those tbx observed upstream; at least one. */
export const partsOf = (r: CatalogRecord): Array<string> => {
  const paths = [...new Set([...Object.keys(r.entry.parts), ...Object.keys(r.upstream?.parts ?? {})])].sort()
  return paths.length ? paths : [r.entry.kind === "mcp-server" ? SERVER_PART : WHOLE_PART]
}

/** Whether a path lies inside the entry's scope (a part path, or a part's own folder or file). */
export const inScope = (entry: CatalogEntry, path: string) => {
  const scope = "git" in entry.locator ? entry.locator.scope : undefined
  return path === SERVER_PART || path === WHOLE_PART || !scope || path === scope || path.startsWith(`${scope}/`)
}

// ---------- changing decisions ----------

/** The entry with one part's fields changed. */
export const withPart = (entry: CatalogEntry, path: string, change: (p: CatalogEntry["parts"][string]) => CatalogEntry["parts"][string]): CatalogEntry => ({
  ...entry,
  parts: { ...entry.parts, [path]: change(entry.parts[path] ?? {}) }
})

/**
 * An upgrade the owner confirmed moves a part's approval to the new input: `basis: upgrade`,
 * unless that input is the one reviewed. The review record stays at the input that was read.
 */
export const movedApproval = (entry: CatalogEntry, path: string, to: { readonly input: string; readonly commit?: string; readonly date: string }): CatalogEntry =>
  withPart(entry, path, (p) => ({
    ...p,
    decision: {
      state: "allow",
      input: to.input,
      ...(to.commit !== undefined && { commit: to.commit }),
      date: to.date,
      basis: p.review?.input === to.input ? "review" : "upgrade"
    }
  }))
