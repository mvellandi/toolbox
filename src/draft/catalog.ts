import { createHash, createHmac } from "node:crypto"
import { realpathSync } from "node:fs"
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { resolveDefinitions } from "../curation/selection-build.ts"
import { canonical } from "../store/canonical.ts"
import type { Access, ToolboxDefinition } from "../store/schema.ts"
import { hasSubsets } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import { DraftFault } from "./schema.ts"

export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex")
export const handle = (prefix: string, value: unknown) => prefix + digest(value).slice(0, 24)
export const sign = (key: string, value: unknown) => createHmac("sha256", key).update(canonical(value)).digest("hex")

interface Collection {
  readonly id: string
  readonly instance: string
  readonly followed: boolean
  readonly root: string
}

export interface DraftSkill {
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly collection: string
  readonly instance: string
  readonly source?: string
  readonly upstreamPath?: string
  readonly destination?: string
  readonly plugin?: string
  readonly group?: string
  readonly access: Access | "unknown"
  readonly review: "allow" | "deny" | "pending" | "authored"
  readonly input: string
  readonly overlaps: ReadonlyArray<{ title: string; note?: string }>
}
export interface DraftGroup {
  readonly id: string
  readonly name: string
  readonly instance: string
  readonly skills: ReadonlyArray<string>
  readonly input: string
}
interface Toolbox {
  readonly name: string
  readonly instance: string
  readonly definition: ToolboxDefinition
  readonly invalidSelection?: boolean
}
export interface Library {
  readonly collections: ReadonlyArray<Collection>
  readonly skills: ReadonlyMap<string, DraftSkill>
  readonly groups: ReadonlyMap<string, DraftGroup>
  readonly toolboxes: ReadonlyArray<Toolbox>
}

const last = (name: string) => name.split("/").at(-1) ?? name
const summary = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 180)

export const readLibrary = Effect.gen(function*() {
  const store = yield* Store
  const collections = new Map<string, Collection>()
  const skills = new Map<string, DraftSkill>()
  const groups = new Map<string, DraftGroup>()
  const toolboxes: Toolbox[] = []

  for (const member of store.members) {
    const root = yield* Effect.try(() => realpathSync(member.root))
    const instance = handle("i", [member.id, root])
    if (collections.has(instance)) continue
    const collection = member.id
    collections.set(instance, { id: collection, instance, followed: member.followed, root })
    const catalog = yield* member.catalog
    const recipes = new Map((yield* member.recipes).map((recipe) => [recipe.plugin, recipe]))
    const imported = new Set<string>()
    const overlaps = (source: string, upstreamPath: string) => [...catalog.overlaps.values()]
      .filter((overlap) => overlap.parts.includes(source + ":" + upstreamPath))
      .map((overlap) => ({ title: summary(overlap.title), ...(overlap.note && { note: summary(overlap.note) }) }))
    for (const name of yield* member.toolboxNames) {
      const definition = yield* member.toolbox(name)
      const invalidSelection = hasSubsets(definition) && (yield* resolveDefinitions([definition])).problems.length > 0
      toolboxes.push({ name, instance, definition, ...(invalidSelection && { invalidSelection }) })
    }

    for (const plugin of yield* member.pluginNames) {
      const group = handle("g", [instance, plugin])
      const members: string[] = []
      const packaged = recipes.get(plugin)
      const recipe = packaged?.recipe
      let authoredInput: string | undefined
      if (recipe) {
        for (const part of recipe.parts) {
          if (!/^skills\/[^/]+$/.test(part.to)) continue
          const name = last(part.to)
          const record = catalog.entries.get(part.source)
          const entry = record?.entry
          const info = entry?.parts[part.path]
          const review = entry?.decision?.state ?? info?.decision?.state ?? "pending"
          const id = handle("s", [instance, plugin, part.to, part.source, part.path])
          if (skills.has(id) || members.some((other) => skills.get(other)?.name === name)) {
            return yield* new DraftFault({ error: "ambiguous" })
          }
          imported.add(canonical([part.source, part.path]))
          skills.set(id, { id, name, summary: summary(recipe.summaries?.[name] ?? info?.summary ?? ""),
            collection, instance, source: part.source, upstreamPath: part.path, destination: part.to, plugin, group, access: entry?.access ?? (entry ? "public" : "unknown"),
            review, input: digest([part, info, entry?.access, entry?.decision, record?.upstream?.parts[part.path]?.input]),
            overlaps: overlaps(part.source, part.path) })
          members.push(id)
        }
      } else {
        const authored = yield* member.plugin(plugin)
        if (Option.isSome(authored)) {
          authoredInput = digest(authored.value)
          for (const skill of authored.value.skills) {
            const id = handle("s", [instance, plugin, "skills/" + skill.name])
            skills.set(id, { id, name: skill.name, summary: summary(skill.description), collection, instance,
              plugin, group, destination: "skills/" + skill.name, access: "public", review: "authored", input: digest(skill), overlaps: [] })
            members.push(id)
          }
        }
      }
      groups.set(group, { id: group, name: plugin, instance, skills: members,
        input: digest([recipe, packaged && Buffer.from(packaged.manifest).toString("base64"), authoredInput, members.map((id) => skills.get(id)?.input)]) })
    }

    for (const { entry, upstream } of catalog.entries.values()) {
      const paths = new Set([...Object.keys(entry.parts), ...Object.keys(upstream?.parts ?? {})])
      for (const part of paths) {
        const observed = upstream?.parts[part]
        if (observed ? observed.kind !== "skill" : !/(^|\/)skills\/[^/]+$/.test(part)) continue
        if (imported.has(canonical([entry.id, part]))) continue
        const info = entry.parts[part]
        const id = handle("c", [instance, entry.id, part])
        skills.set(id, { id, name: observed?.name ?? last(part), summary: summary(info?.summary ?? ""),
          collection, instance, source: entry.id, upstreamPath: part, access: entry.access ?? "public",
          review: entry.decision?.state ?? info?.decision?.state ?? "pending",
          input: digest([entry.locator, entry.decision, entry.access, info, observed]), overlaps: overlaps(entry.id, part) })
      }
    }
  }
  return { collections: [...collections.values()], skills, groups, toolboxes } satisfies Library
}).pipe(Effect.mapError((e) => e instanceof DraftFault ? e : new DraftFault({ error: "catalog" })))

/** Each invocation can provide an offline collection reader or an injected library. */
export class DraftCatalog extends Context.Service<DraftCatalog, {
  readonly read: Effect.Effect<Library, DraftFault>
}>()("toolbox/draft/Catalog") {
  static readonly layer = Layer.effect(DraftCatalog, Effect.gen(function*() {
    const store = yield* Store
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return { read: readLibrary.pipe(Effect.provideService(Store, store), Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)) }
  }))
}
