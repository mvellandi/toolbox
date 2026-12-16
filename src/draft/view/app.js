const $ = (id) => document.getElementById(id)
// A `#claim=` link is single use: it is exchanged once for this tab's credentials, so whoever
// passed the link on (such as an agent opening it in a built-in browser) holds a spent code.
async function credentials() {
  const fragment = location.hash.slice(1)
  history.replaceState(null, "", location.pathname)
  if (fragment.startsWith("claim=")) {
    try {
      const response = await fetch("/claim", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ v: 1, code: fragment.slice(6) }), signal: AbortSignal.timeout(10_000) })
      const reply = await response.json()
      if (typeof reply.human === "string" && typeof reply.confirm === "string") {
        const key = reply.human + "." + reply.confirm
        sessionStorage.setItem("draft-key", key)
        return key
      }
    } catch { /* falls through to an earlier claim in this tab */ }
  } else if (fragment) {
    sessionStorage.setItem("draft-key", fragment)
    return fragment
  }
  return sessionStorage.getItem("draft-key") ?? ""
}
const [bearer, confirmBearer] = (await credentials()).split(".")
const el = (tag, text) => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}
const button = (label, key, action) => {
  const control = el("button", label)
  control.type = "button"
  control.dataset.key = key
  control.addEventListener("click", action)
  return control
}
const messages = {
  forbidden: "This page has no access. Start `tbx draft --view` again and open its new link.",
  stale: "The draft changed. Check the current selection and try again.",
  "stale-view": "This numbered view expired. Open the current results and point again.",
  "stale-focus": "Focus moved. Point to the intended skill again.",
  "stale-proposal": "The skills in this proposal changed. Review the current selection.",
  unavailable: "This skill is available for comparison while review is pending.",
  protected: "A person already made a choice about this skill.",
  "no-change": "This choice is already recorded.",
  connection: "The draft view stopped. Start `tbx draft --view` again and open its new link."
}
const status = (message) => { $("status").textContent = message }
const tell = (reply) => status(messages[reply.error] ?? `Operation stopped (${reply.error}).`)
async function call(op, fields = {}, confirm = false) {
  try {
    const response = await fetch(confirm ? "/confirm" : "/human", {
      method: "POST", headers: { authorization: `Bearer ${confirm ? confirmBearer : bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ v: 1, op, ...fields }), signal: AbortSignal.timeout(10_000)
    })
    return await response.json()
  } catch { return { error: "connection" } }
}

let state, details = new Map(), pending, busy = false, refreshing, lastView = ""
let searchPage, searchRun = 0, lastDrafts = "", selectedDraft
let savePreview
const labels = new Map()
const skillLabel = (id) => details.get(id)?.name ?? labels.get(id) ?? "Missing skill"
const shownId = () => selectedDraft
const fromDraft = (op, fields = {}) => call(op, { draft: shownId(), ...fields })

async function mutate(op, fields, success, expected = state.revision) {
  if (busy) return
  busy = true
  try {
    const keyed = { request: crypto.randomUUID(), ...fields }
    const reply = await fromDraft(op, op === "point" ? keyed : { expected, ...keyed })
    await refresh(true)
    if (reply.error) tell(reply)
    else status(success)
  } finally { busy = false }
}

function askReason(label, origin, action, original = "") {
  const expected = state.revision
  pending = { origin, confirm: (reason) => action(reason, expected) }
  $("reason-label").textContent = label
  $("reason").value = original
  $("reason-form").hidden = false
  $("reason").focus()
}
function focusKey(key) {
  const control = [...document.querySelectorAll("[data-key]")].find((node) => node.dataset.key === key)
  if (control && !control.disabled) control.focus()
  else $("selected-heading").focus()
}
function closeReason() {
  const next = pending
  pending = undefined
  $("reason-form").hidden = true
  return next
}
$("reason-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  const reason = $("reason").value.trim()
  if (!reason) return status("Enter a short reason.")
  const next = closeReason()
  if (next) {
    await next.confirm(reason)
    focusKey(next.origin)
  }
})
$("cancel-reason").addEventListener("click", () => focusKey(closeReason()?.origin))

function point(ids, view, at, name) {
  return mutate("point", { ids, view, at }, `Pointing to ${name}.`)
}
function selectionButton(item, action) {
  const { id, name } = item
  const key = `${action}-${id}`
  const label = action === "add" ? "Add" : "Remove"
  return button(`${label} ${name}`, key, () => askReason(`Why ${action} ${name}?`, key, (reason, expected) =>
    mutate("edit", { changes: [{ op: action, id }], reason }, `${name} ${action === "add" ? "added" : "removed"}.`, expected)))
}
function info(item) {
  const row = el("li", "")
  row.append(el("strong", item.name))
  if (item.summary) row.append(el("p", item.summary))
  return row
}
function render(view) {
  const focused = document.activeElement?.dataset.key
  $("editor").hidden = false
  $("goal").textContent = view.goal
  const target = view.target ?? "Choose a target name"
  $("target").textContent = view.intent === "copy" ? `Copy ${view.base} to ${target} in ${view.collection}`
    : `${view.intent === "edit" ? "Edit" : "Create"} ${target} in ${view.collection}`
  $("shared-focus").textContent = view.focus ? `Pointing to ${view.focus.ids.map(skillLabel).join(", ")}` : "No skill pointed to"
  $("selected").replaceChildren(...view.selected.map((id, i) => {
    const item = details.get(id) ?? { id, name: skillLabel(id) }
    const row = info(item)
    const actions = el("div", "")
    actions.className = "actions"
    const control = button(`Point to ${item.name}`, `point-${id}`, () => point(view.selected, view.view, i + 1, item.name))
    control.setAttribute("aria-pressed", String(view.focus?.ids.includes(id) ?? false))
    actions.append(control, selectionButton(item, "remove"))
    row.append(actions)
    return row
  }))
  $("undo").disabled = !view.canUndo
  $("redo").disabled = !view.canRedo
  $("proposals").hidden = !view.proposals.length
  $("proposal-list").replaceChildren(...view.proposals.map((proposal) => {
    const summary = proposal.changes.map(({ op, id }) => `${op} ${skillLabel(id)}`).join(", ")
    const row = el("li", "")
    row.append(el("strong", summary), el("p", proposal.reason))
    const actions = el("div", "")
    actions.className = "actions"
    const key = `revise-${proposal.id}`
    actions.append(
      button(`Accept ${summary}`, `accept-${proposal.id}`, () => mutate("accept", { subject: proposal.id }, "Proposal accepted.")),
      button(`Dismiss ${summary}`, `dismiss-${proposal.id}`, () => dismiss(proposal.id, summary)),
      button("Revise reason", key, () => askReason("Revised proposal reason", key, (reason, expected) =>
        mutate("propose", { replace: proposal.id, changes: proposal.changes, reason }, "Proposal revised.", expected), proposal.reason))
    )
    row.append(actions)
    return row
  }))
  $("comparison").hidden = !view.compared.length
  $("compared").replaceChildren(...view.compared.map((item) => {
    const row = info(item)
    row.append(el("p", description(item)))
    if (item.kind === "candidate") row.append(candidateButton(item, "compared"),
      button(`Dismiss ${item.name}`, `dismiss-${item.id}`, () => dismiss(item.id, item.name)))
    return row
  }))
  const decisions = [...view.choices.map(({ id, action, reason, protected: guarded }) =>
    `${skillLabel(id)} · ${action === "include" ? "Included" : "Excluded"}${guarded ? " by you" : ""}. ${reason}`),
    ...view.dismissed.map(({ subject, reason }) => `${subject.startsWith("p") ? "Proposal" : skillLabel(subject)} · Dismissed from this draft. ${reason}`)]
  $("decision-list").replaceChildren(...(decisions.length ? decisions : ["No choices recorded yet."]).map((text) => el("li", text)))
  if (focused && document.activeElement === document.body) focusKey(focused)
}
function dismiss(id, label) {
  askReason(`Why dismiss ${label}?`, `dismiss-${id}`, (reason, expected) =>
    mutate("dismiss", { subject: id, reason }, `${label} dismissed from this draft.`, expected))
}
function description(item) {
  const stateLabel = item.kind === "candidate" ? "Catalog candidate" : item.state[0].toUpperCase() + item.state.slice(1)
  const review = { pending: "Review pending", allow: "Approved", deny: "Review denied", authored: "Authored" }
  return [stateLabel, item.source ?? item.plugin, `${item.access} access`, review[item.review]].filter(Boolean).join(" · ")
}

async function refresh(force = false) {
  if (!force && (refreshing || busy || pending)) return
  while (refreshing) await refreshing
  const request = refreshView()
  refreshing = request
  try { await request } finally { refreshing = undefined }
}

async function refreshView() {
  const draft = shownId()
  if (!draft) {
    const list = await call("list")
    if (list.error) return tell(list)
    const stamp = JSON.stringify(list.drafts.map(({ draft, target }) => [draft, target]))
    if (stamp === lastDrafts) return
    lastDrafts = stamp
    $("drafts").replaceChildren(...list.drafts.map((item) => button(`Open ${item.target ?? "untitled draft"} · ${item.draft.slice(-6)}`,
      `open-${item.draft}`, () => selectDraft(item.draft))))
    if (!list.drafts.length) $("drafts").append(el("p", "No drafts yet. Ask your agent to open one."))
    return
  }
  const reply = await call("watch", { draft })
  if (draft !== shownId()) return
  if (reply.error) return tell(reply)
  const stamp = JSON.stringify(reply)
  if (stamp === lastView) return
  const ids = [...new Set([...reply.selected, ...reply.choices.map(({ id }) => id), ...reply.proposals.flatMap(({ changes }) => changes.map(({ id }) => id)),
    ...reply.dismissed.map(({ subject }) => subject).filter((id) => id.startsWith("c")), ...(reply.focus?.ids ?? [])])]
  const requested = []
  for (let offset = 0; offset < ids.length; offset += 10) requested.push(call("inspect", { draft, ids: ids.slice(offset, offset + 10) }))
  const pages = await Promise.all(requested)
  if (draft !== shownId() || pages.some((page) => page.revision !== undefined && page.revision !== reply.revision)) return
  details = new Map(pages.flatMap((page) => page.items ?? []).map((item) => [item.id, item]))
  for (const item of [...details.values(), ...reply.compared]) labels.set(item.id, item.name)
  const differentRevision = state?.revision !== reply.revision
  state = reply
  lastView = stamp
  render(reply)
  if (differentRevision && savePreview) {
    savePreview = undefined
    $("save-preview").replaceChildren(el("p", "The draft changed. Preview the current revision."))
  }
  if (searchPage && differentRevision) showSearch(searchPage)
  if ($("impact").open && differentRevision) await showImpact()
}
function selectDraft(draft) {
  selectedDraft = draft
  $("drafts").hidden = !!draft
  $("choose-draft").hidden = !draft
  state = undefined
  lastView = ""
  closeReason()
  searchRun++
  searchPage = undefined
  $("results").replaceChildren()
  $("search-context").textContent = ""
  $("query").value = ""
  $("candidate-detail").hidden = true
  $("next").hidden = true
  $("impact-body").replaceChildren()
  $("editor").hidden = true
  status("")
  void refresh(true).then(() => { if (draft && state) $("goal").focus() })
}
$("choose-draft").addEventListener("click", () => {
  selectDraft(undefined)
  $("drafts").querySelector("button")?.focus()
})
$("undo").addEventListener("click", () => void mutate("undo", {}, "Last selection change undone."))
$("redo").addEventListener("click", () => void mutate("redo", {}, "Selection change restored."))

async function search(cursor) {
  const query = cursor ? searchPage.query : $("query").value.trim()
  if (!query) return status("Enter a skill to search for.")
  const generation = ++searchRun
  const reply = await fromDraft("find", { query, ...(cursor && { cursor }) })
  if (generation !== searchRun) return
  if (reply.error) return tell(reply)
  searchPage = { ...reply, query }
  showSearch(searchPage)
}
function showSearch(page) {
  const expired = page.revision !== state?.revision
  $("search-context").textContent = expired ? `Results for “${page.query}” expired. Search again to act on a numbered result.`
    : `Results for “${page.query}” · ${page.matches.length} on this page`
  $("next").hidden = !page.next || expired
  $("results").replaceChildren(...page.matches.map((item, index) => {
    const row = info(item)
    row.append(el("p", description(item)))
    if (expired) return row
    const actions = el("div", "")
    actions.className = "actions"
    actions.append(button(`Point to ${item.name}`, `search-point-${item.id}`, () =>
      point(page.matches.map(({ id }) => id), page.view, index + 1, item.name)),
      button(`Compare ${item.name}`, `compare-${item.id}`, async () => {
        const reply = await fromDraft("compare", { ids: [item.id] })
        if (reply.error) tell(reply)
        else { status(`Comparing ${item.name}.`); await refresh(true) }
      }))
    if (item.kind === "installed" && item.review !== "deny") actions.append(selectionButton(item, item.state === "selected" ? "remove" : "add"))
    if (item.kind === "candidate") actions.append(candidateButton(item, "search"))
    row.append(actions)
    return row
  }))
}
$("search-form").addEventListener("submit", (event) => { event.preventDefault(); void search() })
$("next").addEventListener("click", () => void search(searchPage.next))

function candidateButton(item, surface) {
  return button(`Inspect ${item.name} provenance`, `${surface}-candidate-${item.id}`, () => void showCandidate(item))
}

async function showCandidate(item, evidence) {
  if (!state || busy) return
  busy = true
  const { draft, revision } = state
  const area = $("candidate-detail")
  try {
    const reply = await call(evidence ? "request-review" : "candidate", {
      draft, expected: revision, candidate: item.id, ...(evidence && { evidence })
    })
    if (draft !== shownId() || revision !== state.revision) return
    area.hidden = false
    const header = el("h3", `${item.name} provenance`)
    header.tabIndex = -1
    if (reply.error) {
      area.replaceChildren(header, el("p", reply.message ?? `Candidate inspection stopped (${reply.error}).`))
      header.focus()
      return
    }
    const visible = [header, el("p", `${reply.collection} · ${reply.source} · ${reply.path} · ${reply.origin} · ${reply.access}`)]
    if (reply.commit) visible.push(el("p", `Cached commit ${reply.commit}`), el("p", `Cached input ${reply.input}`))
    if (reply.reviewedInput) visible.push(el("p", `Reviewed input ${reply.reviewedInput}`))
    if (reply.approvedInput) visible.push(el("p", `Approved input ${reply.approvedInput}`))
    visible.push(el("p", reply.reason))
    if (reply.reviewRequest === "pending") visible.push(el("p", "Review requested for this input."))
    if (reply.reviewRequest === "previous-input") visible.push(el("p", "An earlier request covered a different input."))
    if (reply.canRequestReview) visible.push(button(`Request review of ${item.name}`, `review-${item.id}`, () => void showCandidate(item, reply.evidence)))
    area.replaceChildren(...visible)
    header.focus()
  } finally { busy = false }
}

async function showImpact() {
  if (!state) return
  const current = state
  const impact = await fromDraft("impact", { expected: current.revision })
  if (current !== state) return
  if (impact.error) return tell(impact)
  const picks = (values) => values.join(", ") || "None"
  $("impact-body").replaceChildren(
    el("p", `Selected (${impact.selected.length}): ${picks(impact.selected)}`),
    el("p", `Added: ${picks(impact.added)}. Left out: ${picks(impact.removed)}.`),
    el("ul", ""), el("p", "Server, access and dependency checks are pending.")
  )
  const list = $("impact-body").querySelector("ul")
  for (const item of impact.packages) {
    const mode = item.mode === "whole" ? "Follows the whole plugin" : "Keeps a fixed skill selection"
    list.append(el("li", `${item.name} · ${mode}${item.servers?.length ? ` · Declared servers: ${picks(item.servers)}` : ""}`))
  }
}
$("impact").addEventListener("toggle", () => { if ($("impact").open) void showImpact() })

function showSave(plan) {
  savePreview = plan
  const display = (items) => items.join(", ") || "None"
  const label = { new: "Create", copy: "Save a copy", edit: "Update", inverse: "Undo save" }[plan.intent]
  const view = [
    el("h3", `${label} · ${plan.collectionName} · ${plan.writes[0]}`),
    el("p", `Selected skills: ${display(plan.selected)}.`),
    el("p", `Added: ${display(plan.added)}. Removed: ${display(plan.removed)}.`),
    el("p", `MCP servers: ${display(plan.servers)}. Added: ${display(plan.addedServers)}. Removed: ${display(plan.removedServers)}.`)
  ]
  const packages = el("ul", "")
  for (const pkg of plan.packages) {
    const mode = pkg.mode === "whole" ? "whole plugin" : "fixed selection"
    const count = pkg.descriptionChars === null ? "description size unknown" : `${pkg.descriptionChars} description characters`
    packages.append(el("li", `${pkg.name} · ${mode} · ${count}${pkg.skipped ? " · unavailable" : ""}`))
    for (const server of pkg.servers.filter(({ state }) => state !== "available")) {
      packages.append(el("li", `${pkg.name}/${server.name} · ${server.state === "needs-approval" ? "requires server approval" : "unsupported server"}`))
    }
  }
  if (plan.packages.length) view.push(packages)
  if (plan.removedPackages.length) view.push(el("p", `Removed plugins: ${display(plan.removedPackages)}.`))
  if (plan.relatedToolboxes.length) view.push(el("p", `Shared plugins or base: ${display(plan.relatedToolboxes)}.`))
  for (const gap of plan.accessGaps) view.push(el("p", `${gap.plugin}/${gap.to}: ${gap.reason}`))
  for (const line of [...plan.dependencies, ...plan.unknowns]) view.push(el("p", line))
  for (const blocker of plan.blockers) view.push(el("p", blocker))
  if (!plan.blockers.length) {
    view.push(button(plan.direction === "inverse" ? "Confirm undo save" : "Confirm save", "confirm-save", async () => {
      if (busy || savePreview !== plan || shownId() !== plan.draft || state.revision !== plan.revision) return
      busy = true
      try {
        const reply = await call("apply", { draft: plan.draft, expected: plan.revision, plan: plan.plan, direction: plan.direction }, true)
        if (reply.error) {
          if (reply.preview) showSave(reply.preview)
          else showSaveFailure(reply)
          return status(reply.message ?? "Preview the current plan before confirming.")
        }
        savePreview = undefined
        const message = plan.direction === "inverse" ? "Save undone." : "Toolbox saved. Use or sync it separately."
        $("save-preview").replaceChildren(el("p", message))
        status(message)
      } finally { busy = false }
    }))
  }
  $("save-preview").replaceChildren(...view)
}

function showSaveFailure(reply) {
  savePreview = undefined
  $("save-preview").replaceChildren(el("p", reply.message ?? `Preview stopped (${reply.error}).`))
  if (reply.error === "recovery-needed") {
    $("save-preview").append(button("Recover save", "recover-save", async () => {
      const result = await call("recover", { draft: shownId(), expected: state.revision }, true)
      if (result.error) return showSaveFailure(result)
      const outcome = { finished: "The save had finished.", untouched: "The previous toolbox was preserved.",
        "external-edit": "An external edit was preserved." }[result.recovered]
      $("save-preview").replaceChildren(el("p", `${outcome} Preview again to continue.`))
    }))
  }
}

async function previewSave(direction) {
  if (!state || busy) return
  const { draft, revision } = state
  busy = true
  try {
    const result = await call("preview", { draft, expected: revision, direction })
    if (draft !== shownId() || revision !== state.revision) return
    if (result.error) showSaveFailure(result)
    else showSave(result)
  } finally { busy = false }
}
$("preview-save").addEventListener("click", () => void previewSave("save"))
$("preview-inverse").addEventListener("click", () => void previewSave("inverse"))
void refresh()
setInterval(() => { if (!document.hidden) void refresh() }, 1000)
