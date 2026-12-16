import { digest } from "./catalog.ts"
import type { DraftGroup, Library } from "./catalog.ts"
import { refuse } from "./schema.ts"
import type { Actor, Content, ExplicitChange, SavedDraft } from "./schema.ts"

export function groupsFor(library: Library, names: ReadonlyArray<string>) {
  return names.map((name) => {
    const matches = [...library.groups.values()].filter((group) => group.name === name)
    if (matches.length > 1) refuse("ambiguous")
    return matches[0] ?? refuse("not-found")
  })
}

export function baseline(groups: ReadonlyArray<{ group: DraftGroup; only?: ReadonlyArray<string> }>, library: Library, goal: string, target?: string): Content {
  const selected = groups.flatMap(({ group, only }) => only
    ? group.skills.filter((id) => only.includes(library.skills.get(id)!.destination!))
    : group.skills)
  return { goal, ...(target && { target }), selected, whole: groups.filter(({ only }) => !only).map(({ group }) => group.id), choices: {},
    inputs: Object.fromEntries(selected.map((id) => [id, library.skills.get(id)!.input])),
    owners: Object.fromEntries(selected.map((id) => [id, library.skills.get(id)!.group!])) }
}

export function changedContent(before: Content, after: Content) {
  const changed = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.filter((id) => !b.includes(id))
  const choices = [...new Set([...Object.keys(before.choices), ...Object.keys(after.choices)])]
    .filter((id) => digest(before.choices[id]) !== digest(after.choices[id]))
  return [...new Set([...changed(before.selected, after.selected), ...changed(after.selected, before.selected), ...choices])]
}

const groupChange = (change: ExplicitChange) => change.op === "whole" || change.op === "omit"

export function facts(library: Library, draft: SavedDraft, changes: ReadonlyArray<ExplicitChange>) {
  const { content } = draft
  const relevant = changes.flatMap((change) => {
    if (!groupChange(change)) return [change.id]
    const group = library.groups.get(change.id)
    return [change.id, ...new Set([...(group?.skills ?? []), ...content.selected.filter((id) => content.owners[id] === change.id)])]
  })
  // Individual skill proposals survive other changes in their plugin. Group proposals cover the group.
  return digest([...new Set(relevant)].sort().map((id) => [id, library.skills.get(id)?.input ?? library.groups.get(id)?.input,
    content.selected.includes(id), content.whole.includes(id), content.choices[id]]))
}

export function editContent(library: Library, before: Content, changes: ReadonlyArray<ExplicitChange>, reason: string, actor: Actor): Content {
  const selected = new Set(before.selected)
  const whole = new Set(before.whole)
  const choices = { ...before.choices }
  const inputs = { ...before.inputs }
  const owners = { ...before.owners }
  const seen = new Set<string>()
  const groups = new Set(changes.filter(groupChange).map((change) => change.id))

  for (const change of changes) {
    const include = change.op === "add" || change.op === "whole"
    if (groupChange(change)) {
      const group = library.groups.get(change.id)
      const previouslySelected = before.selected.filter((id) => owners[id] === change.id)
      if (!group && (include || (!whole.has(change.id) && !previouslySelected.length))) refuse("not-found")
      if (seen.has(change.id)) refuse("invalid")
      seen.add(change.id)
      if (include && group) {
        groupsFor(library, [group.name])
        whole.add(group.id)
      } else {
        whole.delete(change.id)
      }
      const members = new Set(group?.skills ?? [])
      for (const id of new Set([...members, ...previouslySelected])) update(id, include && members.has(id))
    } else {
      const skill = library.skills.get(change.id)
      if (skill && !skill.group) refuse("unavailable")
      if (!skill && (include || !before.selected.includes(change.id))) refuse("not-found")
      const owner = skill?.group ?? owners[change.id]
      if (owner && groups.has(owner)) refuse("invalid")
      if (include && skill?.plugin) groupsFor(library, [skill.plugin])
      if (owner && selected.has(change.id) !== include) whole.delete(owner)
      update(change.id, include)
    }
  }

  const next = { ...before, selected: [...selected], whole: [...whole], choices, inputs, owners }
  if (digest(next) === digest(before)) refuse("no-change")
  return next

  function update(id: string, include: boolean) {
    if (seen.has(id)) refuse("invalid")
    seen.add(id)
    const action = include ? "include" : "exclude"
    const protectedChoice = choices[id]?.protected
    if (actor === "agent" && protectedChoice && choices[id]?.action !== action) refuse("protected")
    if (actor === "agent" && selected.has(id) === include) return
    if (include) {
      selected.add(id)
      const skill = library.skills.get(id)!
      inputs[id] = skill.input
      owners[id] = skill.group!
    } else {
      selected.delete(id)
      delete inputs[id]
      delete owners[id]
    }
    choices[id] = { action, reason, protected: actor === "human" || protectedChoice === true }
  }
}

export function transition(before: SavedDraft, op: "undo" | "redo") {
  const content = before[op].at(-1) ?? refuse("no-change")
  return { content, undo: op === "undo" ? before.undo.slice(0, -1) : [...before.undo, before.content],
    redo: op === "redo" ? before.redo.slice(0, -1) : [...before.redo, before.content] }
}
