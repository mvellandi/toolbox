import fs from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { approvedHost, stateDir } from "../acquisition/approvals.ts"
import { buildsDir } from "../acquisition/cache.ts"
import { digest as folderDigest } from "../acquisition/folder.ts"
import { prepareSelection, resolveDefinitions } from "../curation/selection-build.ts"
import { describeGap, skillsInRecipeOrder } from "../curation/selection.ts"
import { serverProblem } from "../harness/mcp.ts"
import { approvedServers, pluginServerDigest } from "../installation/server-review.ts"
import { inspect } from "../packages/inspect.ts"
import { render } from "../packages/problem.ts"
import { STRICT } from "../store/catalog-schema.ts"
import { accessOf, ToolboxDefinition, toolboxPluginName } from "../store/schema.ts"
import type { ToolboxPlugin } from "../store/schema.ts"
import { COLLECTION_FILE, CollectionFile, Store } from "../store/store.ts"
import { digest, handle, readLibrary } from "./catalog.ts"
import type { Library } from "./catalog.ts"
import { disk, toolboxImage, journalHeader, readImage, SaveFault, textOf, toolboxPath } from "./save-storage.ts"
import type { Image } from "./save-storage.ts"
import type { LocalRecord, SavedDraft } from "./schema.ts"
import { DraftId, Revision } from "./schema.ts"
import { DraftStorage } from "./storage.ts"
import { baseInput } from "./views.ts"

export function saveDraft(record: LocalRecord | undefined, expected: number): SavedDraft {
  if (!record || "discarded" in record) throw new SaveFault("not-found", "Open a draft first.")
  if (record.revision !== expected) throw new SaveFault("stale", "Preview the current revision.")
  return record
}

const decodeMeta = Schema.decodeUnknownSync(Schema.fromJsonString(CollectionFile))
const decodeBox = Schema.decodeUnknownSync(Schema.fromJsonString(ToolboxDefinition))
const directoryOf = (p: string) => fs.existsSync(p) ? fs.realpathSync(p) : p
const metadata = (root: string) => readImage(path.join(root, COLLECTION_FILE))

/** Recheck the collection ID against its canonical root. An explicit store flag cannot make a
 * checkout under the followed-collection cache writable. */
export const saveTarget = Effect.fnUntraced(function*(draft: SavedDraft) {
  const store = yield* Store
  const state = yield* stateDir
  const followedCache = path.join(path.dirname(yield* buildsDir), "collections")
  return yield* disk(() => {
    const members = store.members.map((member) => ({ member, root: fs.realpathSync(member.root) }))
      .filter(({ member, root }) => handle("i", [member.id, root]) === draft.instance)
    const owner = members[0]
    if (!owner) throw new SaveFault("wrong-collection", "Open this draft's collection.")
    const { root } = owner, cache = directoryOf(followedCache)
    if (members.some(({ member }) => member.followed) || root === cache || root.startsWith(cache + path.sep)) {
      throw new SaveFault("read-only-target", "Followed collections are read-only.")
    }
    const header = metadata(root)
    const meta = header && decodeMeta(textOf(header))
    if (!meta || meta.id !== draft.collection || meta.format !== 1) throw new SaveFault("wrong-collection", "The target collection changed.")
    if (!draft.content.target) throw new SaveFault("missing-target", "Choose a toolbox name.")
    return { file: toolboxPath(root, draft.content.target), meta, header,
      lockDir: path.join(state, "draft-saves", digest(root)) }
  })
})

type Target = Effect.Success<ReturnType<typeof saveTarget>>
export type Inverse = (target: Target, draft: SavedDraft, current: Image) => Image

function definitionOf(library: Library, draft: SavedDraft, base: ToolboxDefinition | undefined, before: ToolboxDefinition | undefined) {
  const { content, intent } = draft
  const missing = () => new SaveFault("changed-selection", "Recheck moved or missing selections.")
  const selected = new Set(content.selected), whole = new Set(content.whole)
  const groupIds = new Set<string>()
  for (const id of selected) {
    const owner = content.owners[id]
    if (!owner || library.skills.get(id)?.group !== owner) throw missing()
    groupIds.add(owner)
  }
  for (const id of whole) groupIds.add(id)
  const entries = new Map([...groupIds].map((id) => {
    const group = library.groups.get(id)
    if (!group) throw missing()
    const only = group.skills.filter((s) => selected.has(s)).map((s) => library.skills.get(s)!.destination!)
    const choice: ToolboxPlugin = whole.has(id) ? group.name : { plugin: group.name, only }
    return [group.name, choice]
  }))
  const names = new Set([...(base?.plugins.map(toolboxPluginName) ?? []), ...entries.keys()])
  const plugins = [...names].flatMap((name) => {
    const entry = entries.get(name)
    return entry ? [entry] : []
  })
  // Keep the existing description and schema reference on edits. Draft reasons never enter the file.
  return { ...(intent === "edit" && before), name: content.target!, plugins } satisfies ToolboxDefinition
}

export const analyzeSaveDefinition = Effect.fnUntraced(function*(definition: ToolboxDefinition | undefined, visibility: "private" | "public" | undefined) {
  const store = yield* Store
  const resolved = yield* resolveDefinitions(definition ? [definition] : [])
  const prepared = yield* prepareSelection(resolved, { fetch: false, build: "memory", selective: true })
  const blocked = [...resolved.problems.map(render), ...prepared.blocked, ...prepared.gaps.filter((g) => g.cause === "excluded").map(describeGap)]
  const privateReference = visibility === "public" ? "public collections cannot save private references."
    : `declare collection visibility in ${COLLECTION_FILE} before saving private references.`
  const packages = []
  const serverSeen = new Set<string>(), skillSeen = new Set<string>()
  const exact = []
  for (const item of resolved.plugins) {
    const { plugin } = item
    const owner = Option.getOrThrow(yield* store.memberOf("plugin", plugin))
    const ownerVisibility = yield* disk(() => {
      const header = metadata(owner.root)
      return header ? decodeMeta(textOf(header)).visibility : undefined
    })
    if (ownerVisibility === "private" && visibility !== "private") blocked.push(`${plugin}: ${privateReference}`)
    const recipe = (yield* owner.recipes).find((r) => r.plugin === plugin)
    const sources = recipe ? yield* owner.sources : {}
    const catalog = recipe ? yield* owner.catalog : undefined
    const parts = yield* Effect.forEach(recipe?.recipe.parts.filter((p) => item.parts.includes(p.to)) ?? [], (part) => Effect.gen(function*() {
      const source = sources[part.source]
      const entry = catalog?.entries.get(part.source)?.entry
      const approval = entry?.parts[part.path]?.decision
      if (!source || !entry) blocked.push(`${plugin}/${part.to}: unknown source provenance.`)
      else if (accessOf(source) === "private" && visibility !== "private") {
        blocked.push(`${plugin}/${part.to}: ${privateReference}`)
      }
      if (entry?.decision?.state === "deny" || approval?.state !== "allow" || (part.input && part.input !== approval.input)) {
        blocked.push(`${plugin}/${part.to}: this input lacks catalog approval.`)
      }
      return { part, source, approval, decision: entry?.decision, host: Option.getOrUndefined(yield* approvedHost(part.source)) }
    }))
    const folder = prepared.contents.get(plugin)
    const output = folder && folderDigest(folder)
    const pkg = folder && inspect(folder, { built: true })
    const skills = pkg?._tag === "AgentPlugin" ? skillsInRecipeOrder(pkg.skills, item.parts, (s) => s.name) : []
    for (const { name } of skills) {
      if (skillSeen.has(name)) blocked.push(`Skill ${name} is selected from more than one plugin.`)
      skillSeen.add(name)
    }
    const servers: Array<{ name: string; state: "available" | "needs-approval" | "unsupported" }> = []
    const mcp = folder?.find((f) => f.path === "mcp.json")
    if (folder && mcp && pkg?._tag === "AgentPlugin" && pkg.mcpServers.length) {
      const declared = (JSON.parse(Buffer.from(mcp.data).toString("utf8")) as { mcpServers: Record<string, unknown> }).mcpServers
      const approved = Option.isSome(owner.from) ? yield* approvedServers(owner.from.value.url) : undefined
      for (const [name, value] of Object.entries(declared)) {
        const state = serverProblem(value) ? "unsupported"
          : approved && !approved(`${plugin}/${name}`, pluginServerDigest(value, output!)) ? "needs-approval" : "available"
        servers.push({ name, state })
        if (state !== "available") continue
        if (serverSeen.has(name)) blocked.push(`MCP server ${name} is selected from more than one plugin.`)
        serverSeen.add(name)
      }
    }
    exact.push({ owner: [owner.id, owner.root, owner.from, ownerVisibility], parts,
      recipe: recipe && { ...recipe.recipe, parts: parts.map((p) => p.part) }, output })
    packages.push({ name: plugin, collection: owner.id, mode: item.mode, skills: skills.map((s) => s.name),
      descriptionChars: folder ? skills.reduce((n, s) => n + (s.frontmatter["disable-model-invocation"] === "true" ? 0 : (s.frontmatter.description?.length ?? 0)), 0) : null,
      servers, skipped: prepared.skip.has(plugin) })
  }
  const selected = packages.flatMap((pkg) => pkg.skills.map((skill) => pkg.name + "/" + skill))
  const servers = packages.flatMap((pkg) => pkg.servers.filter((s) => s.state === "available").map((s) => pkg.name + "/" + s.name))
  return { packages, selected, servers, exact, blocked: [...new Set(blocked)],
    accessGaps: prepared.projection.left, dependencies: prepared.gaps.map(describeGap) }
})

const difference = (after: ReadonlyArray<string>, before: ReadonlyArray<string>) => after.filter((item) => !before.includes(item))
const parse = (bytes: Image) => bytes ? decodeBox(textOf(bytes), STRICT) : undefined
const clean = (line: string) => line.replace(/(^|\s|["'(])\/(?:[^/\s"'()]+\/)+[^\s"'()]+/g, "$1<local path>").slice(0, 500)

export const planSave = Effect.fnUntraced(function*(draft: SavedDraft, target: Target, inverse?: Inverse) {
  const { file, lockDir, meta, header } = target
  const journal = yield* disk(() => journalHeader(lockDir, file))
  if (journal?.status === "pending") return yield* Effect.fail(new SaveFault("recovery-needed", "Recover the interrupted save before changing this toolbox."))
  const before = yield* disk(() => readImage(file.file))
  if (!inverse && draft.intent !== "edit" && before) {
    return yield* Effect.fail(new SaveFault("target-exists", "This toolbox already exists. Choose a new name."))
  }
  const current = yield* disk(() => parse(before))
  const library = yield* readLibrary
  const boxes = library.toolboxes.filter((b) => b.name === file.target)
  if (boxes.some((b) => b.instance !== draft.instance) || boxes.length > 1) {
    return yield* Effect.fail(new SaveFault("ambiguous", "Another collection has this toolbox name."))
  }
  const base = library.toolboxes.find((b) => b.name === draft.base)
  let after: Image, definition: ToolboxDefinition | undefined
  if (inverse) {
    after = yield* disk(() => inverse(target, draft, before))
    definition = yield* disk(() => parse(after))
  } else {
    if (draft.intent === "edit") {
      if (!current || base?.instance !== draft.instance || baseInput(library, current) !== draft.baseDigest) {
        return yield* Effect.fail(new SaveFault("changed-target", "Toolbox or inputs changed. Open a new edit draft."))
      }
    }
    definition = yield* disk(() => definitionOf(library, draft, base?.definition, current))
    const bytes = JSON.stringify(definition, null, 2) + "\n"
    after = yield* disk(() => toolboxImage(bytes, before?.mode))
  }
  const old = yield* analyzeSaveDefinition(current, meta.visibility)
  const next = yield* analyzeSaveDefinition(definition, meta.visibility)
  const names = new Set([...(current?.plugins ?? []), ...(definition?.plugins ?? [])].map(toolboxPluginName))
  const related = library.toolboxes.filter((b) => b.name !== file.target &&
    (b === base || b.definition.plugins.some((p) => names.has(toolboxPluginName(p)))))
  const blockers = next.blocked.map(clean)
  if (!inverse && current && digest(current) === digest(definition)) blockers.push("The toolbox is unchanged.")
  const details = { v: 1, draft: draft.draft, revision: draft.revision, target: file.target, collection: draft.collection,
    collectionName: meta.name, intent: inverse ? "inverse" : draft.intent, direction: inverse ? "inverse" : "save",
    writes: [file.relative], selected: next.selected, servers: next.servers, packages: next.packages,
    added: difference(next.selected, old.selected), removed: difference(old.selected, next.selected),
    addedServers: difference(next.servers, old.servers), removedServers: difference(old.servers, next.servers),
    removedPackages: difference(old.packages.map((p) => p.name), next.packages.map((p) => p.name)),
    accessGaps: next.accessGaps, dependencies: next.dependencies, blockers,
    relatedToolboxes: related.map((b) => b.name),
    unknowns: next.packages.length ? ["Script dependencies are unknown."] : []
  } as const
  const id = digest([details, draft.instance, file.directory, header, before, after, journal,
    old.exact, next.exact, related, draft.baseDigest])
  return { before, after, reply: { ...details, plan: id } }
})

export const PreviewInput = Schema.Struct({ v: Schema.Literal(1), op: Schema.Literal("preview"), draft: DraftId,
  expected: Revision, direction: Schema.optionalKey(Schema.Literals(["save", "inverse"])) })

export const previewSave = Effect.fnUntraced(function*(input: unknown, inverse?: Inverse) {
  const command = yield* Schema.decodeUnknownEffect(PreviewInput)(input, STRICT).pipe(
    Effect.mapError(() => new SaveFault("invalid", "Check the version and fields of the preview request.")))
  const record = yield* (yield* DraftStorage).read(command.draft)
  const state = yield* disk(() => saveDraft(record, command.expected))
  const target = yield* saveTarget(state)
  if (command.direction === "inverse" && !inverse) {
    return yield* Effect.fail(new SaveFault("forbidden", "Preview undo in the human client."))
  }
  return (yield* planSave(state, target, command.direction === "inverse" ? inverse : undefined)).reply
})
