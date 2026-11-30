// Catalog freshness (docs/design/catalog-listing.md, "Freshness"): per part, whether upstream
// changed since the listing (upstream.json) and since the review. Offline, from the source cache;
// when the cache cannot tell, the answer is unknown or not-fetched, never current.
import { Effect, Option } from "effect"
import { cachedSource } from "../acquisition/cache.ts"
import { objectIds } from "../acquisition/git.ts"
import type { CatalogRecord } from "../store/catalog-schema.ts"
import { SERVER_PART } from "../store/catalog-schema.ts"
import type { StoreApi } from "../store/store.ts"
import { partsOf, serverInput } from "./gate.ts"

/** `untracked`: nothing to compare with (a locator with no change signal, or a part the listing does not record). */
export type Freshness = "current" | "changed" | "removed" | "unknown" | "not-fetched" | "untracked"

export interface PartFreshness {
  /** Against `upstream.json`. */
  readonly listed: Freshness
  /** Against the review record's input; absent when the part was not read at a recorded input. */
  readonly review?: Freshness
}

const compare = (then: string | undefined, now: string | undefined): Freshness =>
  then === undefined ? "untracked" : now === undefined ? "removed" : then === now ? "current" : "changed"

/** Each part of an entry (`partsOf`) with its freshness. */
export const freshnessOf = Effect.fnUntraced(function*(member: StoreApi, r: CatalogRecord) {
  const e = r.entry
  const paths = partsOf(r)
  const out = new Map<string, PartFreshness>()
  const reviewOf = (path: string) => e.parts[path]?.review?.input
  // A project server: its input is the definition in servers/<id>.json, not anything upstream.
  if (e.kind === "mcp-server") {
    const def = (yield* member.servers).find((d) => d.name === e.id)
    const now = def ? serverInput(def) : undefined
    for (const path of paths) {
      const read = reviewOf(path)
      out.set(path, { listed: "untracked", ...(read && { review: path === SERVER_PART ? compare(read, now) : "unknown" }) })
    }
    return out
  }
  const unread = (listed: Freshness) => {
    for (const path of paths) out.set(path, { listed, ...(reviewOf(path) && { review: listed }) })
    return out
  }
  if (!("git" in e.locator) && !("api" in e.locator)) return unread("untracked")
  const src = (yield* member.sources)[e.id]
  const cached = src ? yield* cachedSource(e.id, src) : Option.none()
  if (Option.isNone(cached)) return unread("not-fetched")
  const ids = yield* objectIds(cached.value.repo, cached.value.head)
  if (Option.isNone(ids)) return unread("unknown")
  for (const path of paths) {
    const now = ids.value.get(path)
    const listed = r.upstream ? compare(r.upstream.parts[path]?.input, now && `git:${now}`) : "unknown"
    const read = reviewOf(path)
    out.set(path, { listed, ...(read && { review: compare(read, now && `git:${now}`) }) })
  }
  return out
})

/** Whether a part changed upstream since the listing or the review. */
export const changedSince = (f: PartFreshness | undefined, since: "listed" | "review") => {
  const v = since === "listed" ? f?.listed : f?.review
  return v === "changed" || v === "removed"
}
