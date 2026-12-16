// The drafts the agent opened, polled until the person picks one.
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { notice } from "./DraftEditor.ts"
import { ListDrafts } from "./queries.ts"

const PickerMessage = UiSchema.TaggedEnum({ ClickedOpen: { draft: Schema.String } })
export const PickerEvents = UiSchema.TaggedEnum({ Opened: { draft: Schema.String } })

export const DraftPicker = Html.component({
  name: "DraftPicker",
  model: Schema.Struct({}),
  message: PickerMessage,
  events: PickerEvents,
  queries: { drafts: { query: ListDrafts, args: () => ({}) } }
}).make({
  init: () => ({}),
  update: { ClickedOpen: ($, { draft }) => $.emit(PickerEvents.Opened({ draft })) },
  view: (h) => AsyncResult.match(h.queries.drafts, {
    onInitial: () => h.p("Reading drafts…"),
    onFailure: (failure) => h.p.attrs({ id: "status", role: "status" }).children(
      notice(Option.match(AsyncResult.error(failure), { onNone: () => "connection", onSome: (error) => error.error }))),
    onSuccess: ({ value }) => h.nav.attrs({ id: "drafts", class: "actions", "aria-label": "Open a draft" }).children(
      value.drafts.length === 0 ? h.p("No drafts yet. Ask your agent to open one.") : null,
      ...value.drafts.map(({ draft, target }) => h.button.key(draft).attr("type", "button")
        .on("click", PickerMessage.ClickedOpen({ draft })).children(`Open ${target ?? "untitled draft"} · ${draft.slice(-6)}`)))
  })
}).pipe(Component.provide(ListDrafts.layer))
