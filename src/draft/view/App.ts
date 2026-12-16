// The page: the draft list, or one draft.
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DraftApi } from "./api.ts"
import { DraftEditor } from "./DraftEditor.ts"
import { DraftPicker } from "./DraftPicker.ts"

const AppMessage = UiSchema.TaggedEnum({
  OpenedDraft: { draft: Schema.String },
  ClickedDrafts: {}
})

export const App = Html.component({
  name: "DraftView",
  model: Schema.Struct({ draft: Schema.NullOr(Schema.String) }),
  message: AppMessage
}).make({
  init: () => ({ draft: null }),
  update: {
    OpenedDraft: ($, { draft }) => $.evolve({ draft }),
    ClickedDrafts: ($) => $.evolve({ draft: null })
  },
  view: (h, model) => h.main(
    h.header(
      h.h1("Toolbox curation"),
      model.draft !== null && h.button.attr("type", "button").on("click", AppMessage.ClickedDrafts()).children("Drafts")
    ),
    model.draft === null
      ? DraftPicker(h, { props: {}, onEmit: { Opened: ({ draft }) => AppMessage.OpenedDraft({ draft }) } })
      // Keyed by draft: another draft starts with a fresh editor.
      : DraftEditor(h, { key: model.draft, props: { draft: model.draft } })
  )
// The draft server's client, shared by every component: one claim per tab.
}).pipe(Component.provide(DraftApi.layer))
