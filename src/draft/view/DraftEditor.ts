// One draft: the selection, proposals, comparison, search, candidate provenance, impact and save.
import { Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Candidate, DraftApi, Done, FoundPage, Inspected, Item, Plan, Proposal, Recovered, Refused, SaveRefusal, Saved } from "./api.ts"
import type { DraftState, Impact } from "./api.ts"
import { DraftImpact, DraftTag, WatchDraft } from "./queries.ts"
import type { Watched } from "./queries.ts"

const Str = Schema.String
const Direction = Schema.Literals(["save", "inverse"])

/** What a recorded reason is for. */
const ReasonAction = Schema.Union([
  Schema.TaggedStruct("Edit", { op: Schema.Literals(["add", "remove"]), id: Str, name: Str }),
  Schema.TaggedStruct("Dismiss", { subject: Str, label: Str }),
  Schema.TaggedStruct("Revise", { proposal: Proposal })
])
type ReasonAction = typeof ReasonAction.Type

const Found = Schema.Struct({ query: Str, page: FoundPage })

export const EditorMessage = UiSchema.TaggedEnum({
  ClickedPoint: { ids: Schema.Array(Str), view: Str, at: Schema.Number, name: Str },
  ClickedReason: { label: Str, origin: Str, expected: Schema.Number, action: ReasonAction, value: Str },
  UpdatedReason: { value: Str },
  SubmittedReason: {},
  CancelledReason: {},
  ClickedAccept: { subject: Str, expected: Schema.Number },
  ClickedUndo: { expected: Schema.Number },
  ClickedRedo: { expected: Schema.Number },
  SucceededMutate: { success: Str },
  Refused: { error: Str, message: Schema.optionalKey(Str) },
  UpdatedQuery: { value: Str },
  SubmittedSearch: {},
  ClickedNextPage: { cursor: Str },
  SucceededFind: { found: Found },
  ClickedCompare: { id: Str, name: Str },
  SucceededCompare: { name: Str },
  ClickedCandidate: { id: Str, name: Str, expected: Schema.Number, evidence: Schema.NullOr(Str) },
  ShowedCandidate: { id: Str, name: Str, detail: Schema.NullOr(Candidate), message: Schema.NullOr(Str) },
  ToggledImpact: { open: Schema.Boolean },
  ClickedPreview: { direction: Direction, expected: Schema.Number },
  ShowedPlan: { plan: Plan },
  ShowedSaveNote: { text: Str, recover: Schema.Boolean },
  ClickedConfirm: { plan: Plan },
  SucceededSave: { direction: Direction },
  RefusedSave: { error: Str, message: Schema.optionalKey(Str), preview: Schema.optionalKey(Plan) },
  ClickedRecover: { expected: Schema.Number },
  MissedFocus: {}
})
type EditorMessage = typeof EditorMessage.Type

const notices: Record<string, string> = {
  forbidden: "This page has no access. Start `tbx draft --view` again and open its new link.",
  stale: "The draft changed. Check the current selection and try again.",
  "stale-view": "This numbered view expired. Open the current results and point again.",
  "stale-focus": "Focus moved. Point to the intended skill again.",
  "stale-proposal": "The skills in this proposal changed. Review the current selection.",
  unavailable: "This skill is available for comparison while review is pending.",
  protected: "A person already made a choice about this skill.",
  "no-change": "This choice is already recorded.",
  connection: "The draft view stopped. Start `tbx draft --view` again and open its new link.",
  unreadable: "This page could not read the draft server's reply. Start `tbx draft --view` again."
}
export const notice = (error: string) => notices[error] ?? `Operation stopped (${error}).`
const refused = (error: Refused) => EditorMessage.Refused({ error: error.error, ...(error.message !== undefined && { message: error.message }) })

// I/O. Every Command answers with this editor's messages; a draft change makes the draft's queries stale.
const Fields = Schema.Record(Str, Schema.Json)

class Mutate extends Command.Service<Mutate>()("draft-view/Mutate", {
  args: { draft: Str, op: Str, fields: Fields, success: Str },
  success: EditorMessage,
  mode: "queue",
  invalidates: () => [DraftTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, op, fields, success }) =>
      api.call(op, { draft, request: crypto.randomUUID(), ...fields }, Done).pipe(Effect.match({
        onSuccess: () => EditorMessage.SucceededMutate({ success }),
        onFailure: refused
      }))
  }))
}

class FindSkills extends Command.Service<FindSkills>()("draft-view/FindSkills", {
  args: { draft: Str, query: Str, cursor: Schema.NullOr(Str) },
  success: EditorMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, query, cursor }) =>
      api.call("find", { draft, query, ...(cursor !== null && { cursor }) }, FoundPage).pipe(Effect.match({
        onSuccess: (page) => EditorMessage.SucceededFind({ found: { query, page } }),
        onFailure: refused
      }))
  }))
}

class CompareSkill extends Command.Service<CompareSkill>()("draft-view/CompareSkill", {
  args: { draft: Str, id: Str, name: Str },
  success: EditorMessage,
  invalidates: () => [DraftTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, id, name }) => api.call("compare", { draft, ids: [id] }, Inspected).pipe(Effect.match({
      onSuccess: () => EditorMessage.SucceededCompare({ name }),
      onFailure: refused
    }))
  }))
}

class InspectCandidate extends Command.Service<InspectCandidate>()("draft-view/InspectCandidate", {
  args: { draft: Str, expected: Schema.Number, id: Str, name: Str, evidence: Schema.NullOr(Str) },
  success: EditorMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, expected, id, name, evidence }) =>
      api.call(evidence === null ? "candidate" : "request-review",
        { draft, expected, candidate: id, ...(evidence !== null && { evidence }) }, Candidate).pipe(Effect.match({
        onSuccess: (detail) => EditorMessage.ShowedCandidate({ id, name, detail, message: null }),
        onFailure: (error) => EditorMessage.ShowedCandidate({ id, name, detail: null,
          message: error.message ?? `Candidate inspection stopped (${error.error}).` })
      }))
  }))
}

const saveNote = (error: Refused) => EditorMessage.ShowedSaveNote({
  text: error.message ?? `Preview stopped (${error.error}).`, recover: error.error === "recovery-needed" })

class PreviewSave extends Command.Service<PreviewSave>()("draft-view/PreviewSave", {
  args: { draft: Str, expected: Schema.Number, direction: Direction },
  success: EditorMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ draft, expected, direction }) => api.call("preview", { draft, expected, direction }, Plan).pipe(Effect.match({
      onSuccess: (plan) => EditorMessage.ShowedPlan({ plan }),
      onFailure: saveNote
    }))
  }))
}

/** Saving goes through the confirm endpoint, with the plan the person previewed. */
class ConfirmSave extends Command.Service<ConfirmSave>()("draft-view/ConfirmSave", {
  args: { plan: Plan },
  success: EditorMessage,
  mode: "queue",
  invalidates: () => [DraftTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    return ({ plan }) => api.attempt("apply", { draft: plan.draft, expected: plan.revision, plan: plan.plan, direction: plan.direction },
      Saved, SaveRefusal, { confirm: true }).pipe(Effect.match({
        onSuccess: () => EditorMessage.SucceededSave({ direction: plan.direction }),
        onFailure: (error) => EditorMessage.RefusedSave({ error: error.error,
          ...(error.message !== undefined && { message: error.message }), ...("preview" in error && error.preview && { preview: error.preview }) })
      }))
  }))
}

class RecoverSave extends Command.Service<RecoverSave>()("draft-view/RecoverSave", {
  args: { draft: Str, expected: Schema.Number },
  success: EditorMessage,
  mode: "queue",
  invalidates: () => [DraftTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const api = yield* DraftApi
    const outcome = { finished: "The save had finished.", untouched: "The previous toolbox was preserved.",
      "external-edit": "An external edit was preserved." } as const
    return ({ draft, expected }) => api.call("recover", { draft, expected }, Recovered, { confirm: true }).pipe(Effect.match({
      onSuccess: ({ recovered }) => EditorMessage.ShowedSaveNote({ text: `${outcome[recovered]} Preview again to continue.`, recover: false }),
      onFailure: saveNote
    }))
  }))
}

// Elements that update moves focus to: the reason field when it opens, and back to the control that opened it.
const ReasonInput = Html.ref("DraftEditor.reason", "input")
const Action = Html.ref("DraftEditor.action", "button")
const SelectedHeading = Html.ref("DraftEditor.selected", "h3")
const silent = () => Component.noop
const back = (origin: string) => HtmlCommand.focus(Action.at(origin), ({ found }) => found ? Component.noop : EditorMessage.MissedFocus())

const EditorModel = Schema.Struct({
  status: Str,
  reason: Schema.NullOr(Schema.Struct({ label: Str, origin: Str, expected: Schema.Number, action: ReasonAction, value: Str })),
  query: Str,
  found: Schema.NullOr(Found),
  candidate: Schema.NullOr(Schema.Struct({ id: Str, name: Str, detail: Schema.NullOr(Candidate), message: Schema.NullOr(Str) })),
  impactOpen: Schema.Boolean,
  plan: Schema.NullOr(Plan),
  saveNote: Schema.NullOr(Schema.Struct({ text: Str, recover: Schema.Boolean }))
})

const EditorDef = Html.component({
  name: "DraftEditor",
  props: Schema.Struct({ draft: Str }),
  model: EditorModel,
  message: EditorMessage,
  queries: {
    watch: { query: WatchDraft, args: ({ props }) => ({ draft: props.draft }) },
    impact: {
      query: DraftImpact,
      args: ({ props, model, queries }) => model.impactOpen && AsyncResult.isSuccess(queries.watch)
        ? { draft: props.draft, expected: queries.watch.value.state.revision } : undefined
    }
  }
})

const mutate = (draft: string, op: string, fields: Record<string, Schema.Json>, success: string) =>
  Mutate.make({ draft, op, fields, success })

function recorded(draft: string, action: ReasonAction, reason: string, expected: number) {
  switch (action._tag) {
    case "Edit":
      return mutate(draft, "edit", { expected, changes: [{ op: action.op, id: action.id }], reason },
        `${action.name} ${action.op === "add" ? "added" : "removed"}.`)
    case "Dismiss":
      return mutate(draft, "dismiss", { expected, subject: action.subject, reason }, `${action.label} dismissed from this draft.`)
    case "Revise":
      return mutate(draft, "propose", { expected, replace: action.proposal.id,
        changes: action.proposal.changes.map(({ op, id }) => ({ op, id })), reason }, "Proposal revised.")
  }
}

const tell = (status: string) => ({ status })

export const DraftEditor = EditorDef.make({
  init: () => ({ status: "", reason: null, query: "", found: null, candidate: null, impactOpen: false, plan: null, saveNote: null }),
  update: {
    ClickedPoint: ($, { ids, view, at, name }) =>
      $.model.reason ? $.model : $.run(mutate($.props.draft, "point", { ids: [...ids], view, at }, `Pointing to ${name}.`)),
    ClickedReason: ($, reason) => $.evolve({ reason }).run(HtmlCommand.focus(ReasonInput, silent)),
    UpdatedReason: ($, { value }) => $.model.reason ? $.evolve({ reason: { ...$.model.reason, value } }) : $.model,
    SubmittedReason: ($) => {
      const reason = $.model.reason
      if (!reason) return $.model
      const text = reason.value.trim()
      if (!text) return $.evolve(tell("Enter a short reason."))
      return $.evolve({ reason: null }).run(recorded($.props.draft, reason.action, text, reason.expected)).run(back(reason.origin))
    },
    CancelledReason: ($) => {
      const reason = $.model.reason
      return reason ? $.evolve({ reason: null }).run(back(reason.origin)) : $.model
    },
    MissedFocus: ($) => $.run(HtmlCommand.focus(SelectedHeading, silent)),
    ClickedAccept: ($, { subject, expected }) => $.run(mutate($.props.draft, "accept", { expected, subject }, "Proposal accepted.")),
    ClickedUndo: ($, { expected }) => $.run(mutate($.props.draft, "undo", { expected }, "Last selection change undone.")),
    ClickedRedo: ($, { expected }) => $.run(mutate($.props.draft, "redo", { expected }, "Selection change restored.")),
    SucceededMutate: ($, { success }) => $.evolve(tell(success)),
    Refused: ($, { error }) => $.evolve(tell(notice(error))),
    UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
    SubmittedSearch: ($) => {
      const query = $.model.query.trim()
      return query ? $.run(FindSkills.make({ draft: $.props.draft, query, cursor: null })) : $.evolve(tell("Enter a skill to search for."))
    },
    ClickedNextPage: ($, { cursor }) =>
      $.model.found ? $.run(FindSkills.make({ draft: $.props.draft, query: $.model.found.query, cursor })) : $.model,
    SucceededFind: ($, { found }) => $.evolve({ found }),
    ClickedCompare: ($, { id, name }) => $.run(CompareSkill.make({ draft: $.props.draft, id, name })),
    SucceededCompare: ($, { name }) => $.evolve(tell(`Comparing ${name}.`)),
    ClickedCandidate: ($, { id, name, expected, evidence }) =>
      $.run(InspectCandidate.make({ draft: $.props.draft, expected, id, name, evidence })),
    ShowedCandidate: ($, candidate) => $.evolve({ candidate }),
    ToggledImpact: ($, { open }) => $.evolve({ impactOpen: open }),
    ClickedPreview: ($, { direction, expected }) => $.run(PreviewSave.make({ draft: $.props.draft, expected, direction })),
    ShowedPlan: ($, { plan }) => $.evolve({ plan, saveNote: null }),
    ShowedSaveNote: ($, saveNote) => $.evolve({ plan: null, saveNote }),
    ClickedConfirm: ($, { plan }) => $.model.plan === null || $.model.plan.plan !== plan.plan ? $.model : $.run(ConfirmSave.make({ plan })),
    SucceededSave: ($, { direction }) => {
      const text = direction === "inverse" ? "Save undone." : "Toolbox saved. Use or sync it separately."
      return $.evolve({ plan: null, saveNote: { text, recover: false }, status: text })
    },
    RefusedSave: ($, { error, message, preview }) => {
      const status = message ?? "Preview the current plan before confirming."
      if (preview) return $.evolve({ plan: preview, saveNote: null, status })
      return $.evolve({ plan: null, saveNote: { text: message ?? `Preview stopped (${error}).`, recover: error === "recovery-needed" }, status })
    },
    ClickedRecover: ($, { expected }) => $.run(RecoverSave.make({ draft: $.props.draft, expected }))
  },
  view: (h, model) => {
    const watched = h.queries.watch
    const current = AsyncResult.isSuccess(watched) ? watched.value : undefined
    return h.div(
      h.p.attrs({ id: "status", role: "status", "aria-live": "polite" }).children(
        model.status || (AsyncResult.isFailure(watched) && !current ? failureText(watched) : "")),
      current ? editor(h, model, current) : AsyncResult.isFailure(watched) ? null : h.p("Opening the draft…")
    )
  }
}).pipe(Component.provide(Layer.mergeAll(
  WatchDraft.layer, DraftImpact.layer, Mutate.layer, FindSkills.layer, CompareSkill.layer,
  InspectCandidate.layer, PreviewSave.layer, ConfirmSave.layer, RecoverSave.layer
)))

function failureText(result: AsyncResult.Failure<unknown, Refused>) {
  const error = AsyncResult.error(result)
  return error._tag === "Some" ? notice(error.value.error) : notice("connection")
}

type Model = typeof EditorModel.Type
const helper = EditorDef.fragment((h) => h)
type H = ReturnType<typeof helper>

const actionButton = (h: H, label: string, key: string, message: EditorMessage) =>
  h.button.attr("type", "button").ref(Action.at(key)).on("click", message).children(label)

function nameOf(watched: Watched, id: string) {
  return watched.details.find((item) => item.id === id)?.name ?? watched.state.compared.find((item) => item.id === id)?.name ?? "Missing skill"
}

function describe(item: Item) {
  const stateLabel = item.kind === "candidate" ? "Catalog candidate" : item.state.charAt(0).toUpperCase() + item.state.slice(1)
  const review: Record<string, string> = { pending: "Review pending", allow: "Approved", deny: "Review denied", authored: "Authored" }
  return [stateLabel, item.source ?? item.plugin, `${item.access} access`, review[item.review]].filter(Boolean).join(" · ")
}

const info = (h: H, name: string, summary: string | undefined, ...rest: View.Children<EditorMessage, never>) =>
  h.li.key(name).children(h.strong(name), summary ? h.p(summary) : null, ...rest)

function reasonButton(h: H, state: DraftState, label: string, key: string, prompt: string, action: ReasonAction, value = "") {
  return actionButton(h, label, key, EditorMessage.ClickedReason({ label: prompt, origin: key, expected: state.revision, action, value }))
}

function selectionButton(h: H, state: DraftState, item: { id: string; name: string }, op: "add" | "remove") {
  const key = `${op}-${item.id}`
  return reasonButton(h, state, `${op === "add" ? "Add" : "Remove"} ${item.name}`, key, `Why ${op} ${item.name}?`, { _tag: "Edit", op, id: item.id, name: item.name })
}

const dismissButton = (h: H, state: DraftState, subject: string, label: string) =>
  reasonButton(h, state, `Dismiss ${label}`, `dismiss-${subject}`, `Why dismiss ${label}?`, { _tag: "Dismiss", subject, label })

const candidateButton = (h: H, state: DraftState, item: { id: string; name: string }, surface: string, evidence: string | null = null) =>
  actionButton(h, evidence === null ? `Inspect ${item.name} provenance` : `Request review of ${item.name}`,
    `${surface}-candidate-${item.id}`, EditorMessage.ClickedCandidate({ id: item.id, name: item.name, expected: state.revision, evidence }))

function editor(h: H, model: Model, watched: Watched) {
  const { state } = watched
  const name = (id: string) => nameOf(watched, id)
  const target = state.target ?? "Choose a target name"
  const heading = state.intent === "copy" ? `Copy ${state.base} to ${target} in ${state.collection}`
    : `${state.intent === "edit" ? "Edit" : "Create"} ${target} in ${state.collection}`
  return h.article.attr("id", "editor").children(
    h.section(
      h.p.class("muted").children(heading),
      h.h2.attrs({ id: "goal", tabindex: "-1" }).children(state.goal),
      h.p(state.focus ? `Pointing to ${state.focus.ids.map(name).join(", ")}` : "No skill pointed to")
    ),
    h.div.class("columns").children(
      h.section(
        h.h3.attrs({ id: "selected-heading", tabindex: "-1" }).ref(SelectedHeading).children("Selected skills"),
        h.ol(state.selected.map((id, index) => {
          const detail = watched.details.find((item) => item.id === id)
          const item = { id, name: detail?.name ?? name(id) }
          return h.li.key(id).children(h.strong(item.name), detail?.summary ? h.p(detail.summary) : null,
            h.div.class("actions").children(
              actionButton(h, `Point to ${item.name}`, `point-${id}`,
                EditorMessage.ClickedPoint({ ids: state.selected, view: state.view, at: index + 1, name: item.name }))
                .attr("aria-pressed", `${state.focus?.ids.includes(id) ?? false}`),
              selectionButton(h, state, item, "remove")))
        })),
        h.div.class("actions").children(
          h.button.attrs({ type: "button", id: "undo" }).disabled(!state.canUndo)
            .on("click", EditorMessage.ClickedUndo({ expected: state.revision })).children("Undo"),
          h.button.attrs({ type: "button", id: "redo" }).disabled(!state.canRedo)
            .on("click", EditorMessage.ClickedRedo({ expected: state.revision })).children("Redo")
        )
      ),
      state.compared.length > 0 && h.section(
        h.h3("Comparison"),
        h.ul(state.compared.map((item) => info(h, item.name, item.summary, h.p(describe(item)),
          item.kind === "candidate" ? h.div.class("actions").children(candidateButton(h, state, item, "compared"),
            dismissButton(h, state, item.id, item.name)) : null)))
      )
    ),
    state.proposals.length > 0 && h.section(
      h.h3("Proposals"),
      h.ul(state.proposals.map((proposal) => {
        const summary = proposal.changes.map(({ op, id }) => `${op} ${name(id)}`).join(", ")
        const key = `revise-${proposal.id}`
        return h.li.key(proposal.id).children(h.strong(summary), h.p(proposal.reason), h.div.class("actions").children(
          actionButton(h, `Accept ${summary}`, `accept-${proposal.id}`, EditorMessage.ClickedAccept({ subject: proposal.id, expected: state.revision })),
          dismissButton(h, state, proposal.id, summary),
          reasonButton(h, state, "Revise reason", key, "Revised proposal reason", { _tag: "Revise", proposal }, proposal.reason)))
      }))
    ),
    model.reason && h.form.attr("id", "reason-form").on("submit", EditorMessage.SubmittedReason()).children(
      h.label.attr("for", "reason").children(model.reason.label),
      h.input.attrs({ id: "reason", maxlength: "300", required: "" }).ref(ReasonInput).value(model.reason.value)
        .on("input", ({ value }) => EditorMessage.UpdatedReason({ value })),
      h.div.class("actions").children(
        h.button.attr("type", "submit").children("Record choice"),
        h.button.attr("type", "button").on("click", EditorMessage.CancelledReason()).children("Cancel"))
    ),
    search(h, model, state),
    model.candidate && candidate(h, state, model.candidate),
    h.details(
      h.summary("Choices and dismissals"),
      h.ul(decisions(state, name).map((text, index) => h.li.key(String(index)).children(text)))
    ),
    h.details.open(model.impactOpen).on("toggle", ({ open }) => EditorMessage.ToggledImpact({ open })).children(
      h.summary("Draft impact"),
      model.impactOpen && impact(h, h.queries.impact)
    ),
    h.details(
      h.summary("Save toolbox"),
      h.div.class("actions").children(
        h.button.attr("type", "button").on("click", EditorMessage.ClickedPreview({ direction: "save", expected: state.revision })).children("Preview save"),
        h.button.attr("type", "button").on("click", EditorMessage.ClickedPreview({ direction: "inverse", expected: state.revision })).children("Preview undo save")
      ),
      h.div(save(h, model, state))
    )
  )
}

function decisions(state: DraftState, name: (id: string) => string) {
  const lines = [
    ...state.choices.map(({ id, action, reason, protected: guarded }) =>
      `${name(id)} · ${action === "include" ? "Included" : "Excluded"}${guarded ? " by you" : ""}. ${reason}`),
    ...state.dismissed.map(({ subject, reason }) => `${subject.startsWith("p") ? "Proposal" : name(subject)} · Dismissed from this draft. ${reason}`)
  ]
  return lines.length ? lines : ["No choices recorded yet."]
}

function search(h: H, model: Model, state: DraftState) {
  const found = model.found
  const expired = found !== null && found.page.revision !== state.revision
  return h.details(
    h.summary("Find skills"),
    h.form.attr("role", "search").on("submit", EditorMessage.SubmittedSearch()).children(
      h.label.attr("for", "query").children("Search skills"),
      h.div.class("actions").children(
        h.input.attrs({ id: "query", type: "search", maxlength: "120", required: "" }).value(model.query)
          .on("input", ({ value }) => EditorMessage.UpdatedQuery({ value })),
        h.button.attr("type", "submit").children("Search"))
    ),
    found && h.p(expired ? `Results for “${found.query}” expired. Search again to act on a numbered result.`
      : `Results for “${found.query}” · ${found.page.matches.length} on this page`),
    found && h.ol(found.page.matches.map((item, index) => info(h, item.name, item.summary, h.p(describe(item)),
      expired ? null : h.div.class("actions").children(
        actionButton(h, `Point to ${item.name}`, `search-point-${item.id}`, EditorMessage.ClickedPoint({
          ids: found.page.matches.map(({ id }) => id), view: found.page.view, at: index + 1, name: item.name })),
        actionButton(h, `Compare ${item.name}`, `compare-${item.id}`, EditorMessage.ClickedCompare({ id: item.id, name: item.name })),
        item.kind === "installed" && item.review !== "deny" ? selectionButton(h, state, item, item.state === "selected" ? "remove" : "add") : null,
        item.kind === "candidate" ? candidateButton(h, state, item, "search") : null)))),
    found?.page.next !== undefined && !expired &&
      h.button.attr("type", "button").on("click", EditorMessage.ClickedNextPage({ cursor: found.page.next })).children("Next page")
  )
}

function candidate(h: H, state: DraftState, shown: NonNullable<Model["candidate"]>) {
  const header = h.h3(`${shown.name} provenance`)
  const detail = shown.detail
  if (!detail) return h.section.attr("aria-live", "polite").children(header, h.p(shown.message ?? ""))
  return h.section.attr("aria-live", "polite").children(
    header,
    h.p(`${detail.collection} · ${detail.source} · ${detail.path} · ${detail.origin} · ${detail.access}`),
    detail.commit && h.p(`Cached commit ${detail.commit}`),
    detail.commit && h.p(`Cached input ${detail.input}`),
    detail.reviewedInput && h.p(`Reviewed input ${detail.reviewedInput}`),
    detail.approvedInput && h.p(`Approved input ${detail.approvedInput}`),
    h.p(detail.reason),
    detail.reviewRequest === "pending" && h.p("Review requested for this input."),
    detail.reviewRequest === "previous-input" && h.p("An earlier request covered a different input."),
    detail.canRequestReview && candidateButton(h, state, shown, "review", detail.evidence)
  )
}

const picks = (values: ReadonlyArray<string>) => values.join(", ") || "None"

function impact(h: H, result: AsyncResult.AsyncResult<Impact, Refused>) {
  return AsyncResult.match(result, {
    onInitial: () => h.p("Reading the draft impact…"),
    onFailure: (failure) => h.p(failureText(failure)),
    onSuccess: ({ value }) => h.div(
      h.p(`Selected (${value.selected.length}): ${picks(value.selected)}`),
      h.p(`Added: ${picks(value.added)}. Left out: ${picks(value.removed)}.`),
      h.ul(value.packages.map((item) => h.li.key(item.name).children(
        `${item.name} · ${item.mode === "whole" ? "Follows the whole plugin" : "Keeps a fixed skill selection"}${item.servers?.length ? ` · Declared servers: ${picks(item.servers)}` : ""}`))),
      h.p("Server, access and dependency checks are pending.")
    )
  })
}

function save(h: H, model: Model, state: DraftState) {
  const plan = model.plan
  if (!plan) {
    if (!model.saveNote) return null
    return h.div(h.p(model.saveNote.text), model.saveNote.recover &&
      h.button.attr("type", "button").on("click", EditorMessage.ClickedRecover({ expected: state.revision })).children("Recover save"))
  }
  if (plan.revision !== state.revision) return h.p("The draft changed. Preview the current revision.")
  const label = ({ new: "Create", copy: "Save a copy", edit: "Update", inverse: "Undo save" } as Record<string, string>)[plan.intent]
  return h.div(
    h.h3(`${label} · ${plan.collectionName} · ${plan.writes[0]}`),
    h.p(`Selected skills: ${picks(plan.selected)}.`),
    h.p(`Added: ${picks(plan.added)}. Removed: ${picks(plan.removed)}.`),
    h.p(`MCP servers: ${picks(plan.servers)}. Added: ${picks(plan.addedServers)}. Removed: ${picks(plan.removedServers)}.`),
    plan.packages.length > 0 && h.ul(plan.packages.flatMap((pkg) => [
      h.li.key(pkg.name).children(`${pkg.name} · ${pkg.mode === "whole" ? "whole plugin" : "fixed selection"} · ${pkg.descriptionChars === null
        ? "description size unknown" : `${pkg.descriptionChars} description characters`}${pkg.skipped ? " · unavailable" : ""}`),
      ...pkg.servers.filter((server) => server.state !== "available").map((server) => h.li.key(`${pkg.name}/${server.name}`).children(
        `${pkg.name}/${server.name} · ${server.state === "needs-approval" ? "requires server approval" : "unsupported server"}`))
    ])),
    plan.removedPackages.length > 0 && h.p(`Removed plugins: ${picks(plan.removedPackages)}.`),
    plan.relatedToolboxes.length > 0 && h.p(`Shared plugins or base: ${picks(plan.relatedToolboxes)}.`),
    ...plan.accessGaps.map((gap) => h.p(`${gap.plugin}/${gap.to}: ${gap.reason}`)),
    ...[...plan.dependencies, ...plan.unknowns, ...plan.blockers].map((line) => h.p(line)),
    plan.blockers.length === 0 && h.button.attr("type", "button").on("click", EditorMessage.ClickedConfirm({ plan }))
      .children(plan.direction === "inverse" ? "Confirm undo save" : "Confirm save")
  )
}
