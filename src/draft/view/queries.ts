// What the page shows from the server. Polled while shown, so the agent's changes appear within a second.
import { Effect, Schema } from "effect"
import { Query } from "effect/ui"
import { DraftApi, DraftList, DraftState, Impact, Inspected, Named, Refused } from "./api.ts"

/** Every change to a draft makes its queries stale. */
export const DraftTag = Query.Tag("draft")

export class ListDrafts extends Query.Service<ListDrafts>()("draft-view/ListDrafts", {
  args: {},
  success: DraftList,
  error: Refused,
  staleTime: "0 millis",
  refetchInterval: "1 second"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return () => api.call("list", {}, DraftList)
  }))
}

export const Watched = Schema.Struct({ state: DraftState, details: Schema.Array(Named) })
export type Watched = typeof Watched.Type

/** The draft, with names and summaries for every skill it mentions, read at one revision. */
export class WatchDraft extends Query.Service<WatchDraft>()("draft-view/WatchDraft", {
  args: { draft: Schema.String },
  success: Watched,
  error: Refused,
  staleTime: "0 millis",
  refetchInterval: "1 second",
  tags: [DraftTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    const read = Effect.fnUntraced(function*(draft: string) {
      const state = yield* api.call("watch", { draft }, DraftState)
      const ids = [...new Set([...state.selected, ...state.choices.map(({ id }) => id),
        ...state.proposals.flatMap(({ changes }) => changes.map(({ id }) => id)),
        ...state.dismissed.map(({ subject }) => subject).filter((id) => id.startsWith("c")), ...(state.focus?.ids ?? [])])]
      const pages = []
      for (let offset = 0; offset < ids.length; offset += 10) pages.push(ids.slice(offset, offset + 10))
      const inspected = yield* Effect.forEach(pages, (page) => api.call("inspect", { draft, ids: page }, Inspected), { concurrency: "unbounded" })
      if (inspected.some((page) => page.revision !== state.revision)) return yield* new Refused({ error: "moved" })
      return { state, details: inspected.flatMap((page) => page.items) }
    })
    // A change between the reads: read again at the new revision.
    return ({ draft }) => read(draft).pipe(Effect.retry({ times: 3, while: (error) => error.error === "moved" }))
  }))
}

export class DraftImpact extends Query.Service<DraftImpact>()("draft-view/DraftImpact", {
  args: { draft: Schema.String, expected: Schema.Number },
  success: Impact,
  error: Refused,
  staleTime: "Infinity"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, expected }) => api.call("impact", { draft, expected }, Impact)
  }))
}
