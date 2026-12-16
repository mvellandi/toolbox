import { digest, sign } from "./catalog.ts"
import type { Library } from "./catalog.ts"
import type { ToolboxDefinition } from "../store/schema.ts"
import { toolboxPluginName } from "../store/schema.ts"
import type { Request, SavedDraft, Section } from "./schema.ts"
import { refuse } from "./schema.ts"

export const PAGE_SIZE = 10

export function page<T>(items: ReadonlyArray<T>, cursor: string | undefined, key: string, scope: unknown) {
  const token = (offset: number) => offset + "." + sign(key, [scope, offset])
  const offset = cursor ? Number(cursor.split(".")[0]) : 0
  if (cursor && (!Number.isSafeInteger(offset) || offset <= 0 || offset >= items.length || cursor !== token(offset))) refuse("stale-view")
  const next = offset + PAGE_SIZE
  return { items: items.slice(offset, next), ...(next < items.length && { next: token(next) }) }
}

const relevant = (library: Library, ids: ReadonlyArray<string>) =>
  ids.map((id) => [id, library.skills.get(id)?.input ?? library.groups.get(id)?.input])

const catalogView = (library: Library) =>
  [...library.skills.values()].map(({ id, input, name, summary }) => [id, input, name, summary])

export const viewToken = (library: Library, state: SavedDraft, ids: ReadonlyArray<string>) =>
  sign(state.secret, ["view", state.revision, catalogView(library), ids])

export const focusToken = (library: Library, state: SavedDraft, ids: ReadonlyArray<string>) =>
  sign(state.secret, ["focus", state.focusGeneration, relevant(library, ids)])

export function activeFocus(library: Library, state: SavedDraft) {
  return state.focus?.ids.every((id) => library.skills.has(id)) &&
    state.focus.token === focusToken(library, state, state.focus.ids) ? state.focus : undefined
}

const proposalView = ({ id, changes, reason }: SavedDraft["proposals"][number]) => ({ id, changes, reason })

function skillView(library: Library, state: SavedDraft, id: string) {
  const skill = library.skills.get(id) ?? refuse("not-found")
  const { name, summary, collection, source, plugin, access, review } = skill
  return { id, name, summary, collection, ...(source && { source }), ...(plugin && { plugin }), access, review,
    state: state.content.selected.includes(id) ? "selected" : state.content.choices[id]?.action === "exclude" ? "excluded"
      : state.proposals.some((proposal) => proposal.changes.some((change) => change.id === id)) ? "suggested" : !plugin || review === "deny" ? "unavailable" : "available",
    kind: plugin ? "installed" : "candidate" }
}

export function find(library: Library, state: SavedDraft, request: Extract<Request, { op: "find" }>) {
  const terms = request.query.toLowerCase().trim().split(/\s+/)
  const matches = [...library.skills.values()].filter((skill) => {
    if (request.scope && request.scope !== (skill.group ? "installed" : "candidate")) return false
    if (state.dismissed.some((item) => item.subject === skill.id && item.signature === skill.input)) return false
    const haystack = [skill.name, skill.summary, skill.source, skill.plugin].join(" ").toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
  const results = page(matches, request.cursor, state.secret, ["find", state.revision, request.query, request.scope, catalogView(library)])
  return { matches: results.items.map(({ id }) => skillView(library, state, id)), next: results.next,
    view: viewToken(library, state, results.items.map(({ id }) => id)) }
}

export function inspect(library: Library, state: SavedDraft, ids: ReadonlyArray<string>) {
  if (new Set(ids).size !== ids.length) refuse("invalid")
  const items = ids.map((id) => {
    const proposal = state.proposals.find((proposal) => proposal.id === id)
    if (proposal) return proposalView(proposal)
    const group = library.groups.get(id)
    if (group) return { id, name: group.name, count: group.skills.length, whole: state.content.whole.includes(id) }
    const choice = state.content.choices[id]
    const dismissal = state.dismissed.find((item) => item.subject === id && item.signature === library.skills.get(id)?.input)
    const skill = skillView(library, state, id)
    return { ...skill, overlaps: library.skills.get(id)!.overlaps.slice(0, PAGE_SIZE),
      ...(choice && { choice }), ...(dismissal && { dismissed: dismissal.reason }) }
  })
  return { items, view: viewToken(library, state, ids) }
}

function sections(state: SavedDraft) {
  return {
    selected: state.content.selected,
    baseline: state.baseline.selected,
    whole: state.content.whole,
    choices: Object.entries(state.content.choices).map(([id, choice]) => ({ id, ...choice })),
    proposals: state.proposals.map(proposalView),
    dismissed: state.dismissed.map(({ subject, reason }) => ({ subject, reason })),
    history: state.log.toReversed()
  }
}

export const baseInput = (library: Library, definition: ToolboxDefinition) =>
  digest([definition, definition.plugins.map((entry) => [...library.groups.values()]
    .filter((group) => group.name === toolboxPluginName(entry)).map((group) => group.input))])

export function resume(library: Library, state: SavedDraft, request: Extract<Request, { op: "resume" }>) {
  const { section, cursor } = request
  const data = sections(state)
  const readPage = <S extends Section>(name: S, items: ReadonlyArray<(typeof data)[S][number]>, after?: string) =>
    page(items, after, state.secret, [name, state.revision])
  if (section) {
    const result = readPage(section, data[section], cursor)
    return { section, ...result,
      ...(section === "selected" && { view: viewToken(library, state, result.items as typeof state.content.selected) }) }
  }
  if (cursor) refuse("invalid")
  const selected = readPage("selected", data.selected)
  const choices = readPage("choices", data.choices)
  const proposals = readPage("proposals", data.proposals)
  const dismissed = readPage("dismissed", data.dismissed)
  const foundBase = library.toolboxes.find((box) => box.name === state.base)
  const drift = Object.entries(state.content.inputs).filter(([id, input]) => library.skills.get(id)?.input !== input).map(([id]) => id)
  const missing = state.content.selected.some((id) => !library.skills.has(id))
  const followed = library.collections.find((collection) => collection.instance === state.instance)?.followed
  const unavailableTarget = state.intent !== "edit" && library.toolboxes.some((box) => box.name === state.content.target)
  // Names for every skill the reply mentions, so a new session can talk about them without inspecting each.
  const mentioned = JSON.stringify([selected.items, choices.items, proposals.items, dismissed.items]).match(/"[sc][a-f0-9]{24}"/g) ?? []
  const names = Object.fromEntries([...new Set(mentioned)].map((quoted) => JSON.parse(quoted) as string)
    .map((id) => [id, library.skills.get(id)?.name ?? "missing skill"]))
  return {
    goal: state.content.goal, intent: state.intent, base: state.base, target: state.content.target, collection: state.collection, instance: state.instance,
    names,
    selected: selected.items, whole: state.content.whole.slice(0, PAGE_SIZE), baseline: data.baseline.slice(0, PAGE_SIZE),
    choices: choices.items, proposals: proposals.items, dismissed: dismissed.items,
    next: { selected: selected.next, choices: choices.next, proposals: proposals.next, dismissed: dismissed.next,
      baseline: readPage("baseline", data.baseline).next, whole: readPage("whole", data.whole).next },
    focus: activeFocus(library, state), canUndo: state.undo.length > 0, canRedo: state.redo.length > 0,
    drift: { base: !!state.baseDigest && (!foundBase || baseInput(library, foundBase.definition) !== state.baseDigest),
      skills: drift.slice(0, PAGE_SIZE), total: drift.length },
    blockers: [...(missing ? ["missing-skills"] : []), ...(state.content.target ? [] : ["missing-target"]),
      ...(followed ? ["read-only-target"] : []), ...(unavailableTarget ? ["target-exists"] : [])],
    questions: state.content.target ? [] : ["Choose a target name."],
    view: viewToken(library, state, selected.items)
  }
}
