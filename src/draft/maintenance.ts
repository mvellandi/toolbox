import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { cachedSource } from "../acquisition/cache.ts"
import { objectId } from "../acquisition/git.ts"
import { authorizeImport } from "../curation/gate.ts"
import type { AddedRow, Row, SkillRow } from "../curation/outdated.ts"
import { outdatedRows } from "../curation/outdated.ts"
import { selectionFacts } from "../curation/selection-build.ts"
import { resolveSelection, SKILL_DESTINATION, subsetUnsafe, toolboxSelection } from "../curation/selection.ts"
import type { PluginFacts } from "../curation/selection.ts"
import { render } from "../packages/problem.ts"
import { STRICT } from "../store/catalog-schema.ts"
import type { RecipePart } from "../store/recipe.ts"
import { Id } from "../store/schema.ts"
import type { ToolboxDefinition, ToolboxPlugin } from "../store/schema.ts"
import { COLLECTION_FILE, CollectionFile, Store } from "../store/store.ts"
import { analyzeSaveDefinition } from "./save-plan.ts"

const Ref = Schema.Struct({ plugin: Id, to: Schema.String.check(Schema.isPattern(SKILL_DESTINATION)) })
const Request = Schema.Struct({
  v: Schema.Literal(1), op: Schema.Literal("maintenance"), toolbox: Id, collection: Schema.optionalKey(Id),
  replacement: Schema.optionalKey(Schema.Struct({ remove: Ref, add: Ref }))
})
type Replacement = NonNullable<typeof Request.Type["replacement"]>

class MaintenanceFault extends Schema.TaggedError<MaintenanceFault>()("MaintenanceFault", {
  code: Schema.String, detail: Schema.String
}) {}

const fail = (code: string, detail: string) => new MaintenanceFault({ code, detail })
const decode = Schema.decodeUnknownEffect(Request)
const idOf = (plugin: string, to: string) => plugin + "/" + to

function blockersForReplacement(definition: ToolboxDefinition, facts: ReadonlyArray<PluginFacts>, { remove, add }: Replacement) {
  const box = toolboxSelection(definition)
  const before = box.plugins.find((p) => p.plugin === remove.plugin)
  const destination = box.plugins.find((p) => p.plugin === add.plugin)
  const sourceFacts = facts.find((p) => p.plugin === remove.plugin)
  const targetFacts = facts.find((p) => p.plugin === add.plugin)
  if (!before || !sourceFacts || (before.mode === "only" ? !before.only.includes(remove.to) : !sourceFacts.destinations?.includes(remove.to))) {
    return { blockers: [idOf(remove.plugin, remove.to) + " is not selected."] }
  }
  if (sourceFacts.owners.length !== 1 || targetFacts?.owners.length !== 1) return { blockers: ["Choose skills with an unambiguous owner."] }
  if (!targetFacts.destinations?.includes(add.to)) return { blockers: [idOf(add.plugin, add.to) + " is not imported."] }
  if (destination?.mode === "whole" || destination?.only.includes(add.to)) return { blockers: [idOf(add.plugin, add.to) + " is already selected."] }
  const unsafe = subsetUnsafe(sourceFacts) ?? subsetUnsafe(targetFacts)
  if (unsafe) return { blockers: ["This replacement requires a fixed selection, but " + unsafe + "."] }

  const plugins: ToolboxPlugin[] = []
  for (const choice of box.plugins) {
    if (choice.plugin !== remove.plugin && choice.plugin !== add.plugin) {
      plugins.push(choice.mode === "whole" ? choice.plugin : { plugin: choice.plugin, only: choice.only })
      continue
    }
    const selected = choice.mode === "whole" ? sourceFacts.destinations! : choice.only
    const only = selected.filter((to) => choice.plugin !== remove.plugin || to !== remove.to)
    if (choice.plugin === add.plugin) only.push(add.to)
    if (only.length) plugins.push({ plugin: choice.plugin, only })
  }
  if (!destination) plugins.push({ plugin: add.plugin, only: [add.to] })
  return { blockers: [], definition: { ...definition, plugins } }
}

function trialFeedback(part: RecipePart, trials: ReadonlyArray<{ date: string; harness: string; commit?: string; parts: ReadonlyArray<string> }>) {
  return trials.filter((trial) => trial.parts.includes(part.path)).toSorted((a, b) => b.date.localeCompare(a.date)).slice(0, 5)
    .map(({ date, harness, commit }) => ({
      date, harness: harness.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 80),
      input: !commit ? "unrecorded" : commit === part.revision ? "selected-revision" : "other-revision"
    }))
}

function describeChange(row: SkillRow | AddedRow, mode: "whole" | "only", held: boolean) {
  if (row.kind === "added") return mode === "only" ? "stays-out" : held ? "held" : "joins-if-approved"
  return row.upstream === "removed" ? "keeps-installed" : held ? "held" : row.upstream === "unchanged" ? "same-content"
    : row.class === "review" ? "changes-if-approved" : "changes-if-applied"
}

/** A read-only view over saved selections and the same cached observations used by upgrade. */
export const previewMaintenance = Effect.fnUntraced(function*(input: unknown) {
  const request = yield* decode(input, STRICT).pipe(Effect.mapError(() => fail("invalid", "Expected a version 1 maintenance request.")))
  const store = yield* Store
  const owners = yield* Effect.filter(store.members, (member) => member.hasToolbox(request.toolbox))
  const matches = owners.filter((member) => !request.collection || member.id === request.collection)
  if (matches.length > 1 || owners.length > 1) return yield* fail("ambiguous", "This toolbox name has more than one owner.")
  const member = matches[0]
  if (!member) return yield* fail("not-found", "No matching saved toolbox.")
  const definition = { ...(yield* member.toolbox(request.toolbox)), name: request.toolbox }
  const box = toolboxSelection(definition)
  const pluginNames = box.plugins.map((p) => p.plugin)
  const facts = yield* selectionFacts([...pluginNames, ...(request.replacement ? [request.replacement.add.plugin] : [])])
  const resolution = resolveSelection([box], facts)
  const packages = []
  const byOwner = new Map<string, ReadonlyArray<Row>>()

  for (const choice of box.plugins) {
    const { plugin, mode } = choice
    const fact = facts.find((value) => value.plugin === plugin)
    if (fact?.owners.length !== 1) continue
    const owner = Option.getOrThrow(yield* store.memberOf("plugin", plugin))
    const recipe = (yield* owner.recipes).find((record) => record.plugin === plugin)?.recipe
    if (!recipe) {
      packages.push({ plugin, mode, authored: true, selected: [], updates: [], feedback: [] })
      continue
    }
    const catalog = yield* owner.catalog
    const sources = yield* owner.sources
    let rows = byOwner.get(owner.root)
    if (!rows) {
      rows = yield* outdatedRows().pipe(Effect.provideService(Store, owner))
      byOwner.set(owner.root, rows)
    }
    const selected = mode === "whole" ? recipe.parts.map((part) => part.to) : choice.only
    const chosen = recipe.parts.filter((part) => selected.includes(part.to))
    const feedback = chosen.flatMap((part) => {
      const trials = trialFeedback(part, catalog.entries.get(part.source)?.entry.trials ?? [])
      return trials.length ? [{ to: part.to, trials }] : []
    })
    const relevant = rows.filter((row): row is SkillRow | AddedRow => (row.kind === "skill" || row.kind === "added") &&
      row.plugin === plugin && (row.kind === "added" || (row.class !== "current" && selected.includes(row.part))))
    const updates = yield* Effect.forEach(relevant, (row) => Effect.gen(function*() {
      const part = row.kind === "skill" ? chosen.find((value) => value.to === row.part) : undefined
      const to = row.kind === "added" ? row.to : row.part
      const partPath = row.kind === "added" ? row.path : part!.path
      // Same gate as upgrade: a retained part needs an allow at its pinned or new input.
      // An addition requires its own exact allow. Removed parts remain pinned.
      const current = part && !authorizeImport(catalog, row.source, [{ path: partPath, input: part.input }]).length
      let held = false
      if (!current && (row.kind === "added" || row.upstream !== "removed")) {
        const source = sources[row.source]
        const cached = source ? yield* cachedSource(row.source, source) : Option.none()
        const tree = Option.isSome(cached) ? yield* objectId(cached.value.repo, cached.value.head, partPath) : Option.none()
        held = !!authorizeImport(catalog, row.source, [{ path: partPath, input: Option.map(tree, (id) => "git:" + id).pipe(Option.getOrUndefined) }]).length
      }
      return { to, source: row.source, upstream: row.kind === "added" ? "added" : row.upstream,
        class: row.class, effect: describeChange(row, mode, held),
        ...(held && { reason: "Exact catalog approval is required." }) }
    }))
    const missing = selected.filter((to) => !chosen.some((part) => part.to === to))
    const unfetched = [...new Set(chosen.map((part) => part.source))]
      .filter((source) => rows.some((row) => row.kind === "source" && row.source === source))
    const upstreamIssues = rows.flatMap((row) => row.kind === "follow" && row.plugin === plugin ? [row.state] : [])
    packages.push({ plugin, mode, authored: false, selected, updates, feedback, missing, unfetched, upstreamIssues })
  }

  let replacement
  if (request.replacement) {
    const { remove, add } = request.replacement
    const projected = blockersForReplacement(definition, facts, request.replacement)
    const problems = [...projected.blockers]
    if (projected.definition) {
      if (member.followed) problems.push("Followed collections are read-only.")
      if (!problems.length) {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const text = yield* fs.readFileString(path.join(member.root, COLLECTION_FILE))
        const meta = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CollectionFile))(text)
        const preview = yield* analyzeSaveDefinition(projected.definition, meta.visibility)
        problems.push(...preview.blocked, ...preview.dependencies)
        problems.push(...preview.accessGaps.map((part) => idOf(part.plugin, part.to) + " is unavailable."))
      }
    }
    replacement = {
      remove, add, blockers: problems.map((problem) => problem.replace(/(^|\s|["'(])\/(?:[^/\s"'()]+\/)+[^\s"'()]+/g, "$1<local path>")),
      ...(projected.definition && { plugins: projected.definition.plugins })
    }
  }
  return { v: 1, toolbox: request.toolbox, collection: member.id, packages, blockers: resolution.problems.map(render),
    ...(replacement && { replacement }) } as const
})

export function maintenanceFailure(error: unknown) {
  return { v: 1, error: error instanceof MaintenanceFault ? error.code : "maintenance-unavailable",
    message: error instanceof MaintenanceFault ? error.detail : "Could not read the collection or source cache.", written: false }
}
