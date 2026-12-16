// Take one offline snapshot. Only owner-written summaries and identifiers leave the store.
import { createHash } from "node:crypto"
import { Effect, Option } from "effect"
import { authorizeImport, partsOf } from "../../../../src/curation/gate.ts"
import { lastSegment } from "../../../../src/store/recipe.ts"
import { Store } from "../../../../src/store/store.ts"
import { sourceOf } from "../../../../src/store/catalog-schema.ts"
import { accessOf } from "../../../../src/store/schema.ts"

export interface Skill {
  id: string
  name: string
  plugin: string | null
  summary: string
  source: string
  access: string
  review: string
  overlap: string[]
}

export const snapshot = Effect.gen(function*() {
  const store = yield* Store
  const scope = createHash("sha256").update(JSON.stringify(store.members.map(m => [m.root, m.id]))).digest("hex").slice(0, 20)
  const toolboxes = yield* Effect.forEach(yield* store.toolboxNames, name => store.toolbox(name))
  const skills: Skill[] = []
  const seen = new Set<string>()
  const plugins: { name: string; servers: readonly string[] | null }[] = []
  for (const member of store.members) {
    const catalog = yield* member.catalog
    const recipes = yield* member.recipes
    const taken = new Set<string>()
    const overlap = (ref: string) => [...catalog.overlaps.values()].filter(o => o.parts.includes(ref)).map(o => o.title)
    for (const plugin of yield* member.pluginNames) {
      if (seen.has(plugin)) continue
      seen.add(plugin)
      const built = Option.getOrUndefined(yield* member.plugin(plugin).pipe(Effect.catchTag("PluginNotBuilt", () => Effect.succeed(Option.none()))))
      plugins.push({ name: plugin, servers: built?.servers ?? null })
      const recipe = recipes.find(r => r.plugin === plugin)?.recipe
      if (!recipe) {
        for (const { name } of built?.skills ?? []) skills.push({
          id: plugin + "/" + name, name, plugin, summary: "", source: "Authored", access: "local", review: "", overlap: []
        })
        continue
      }
      for (const part of recipe.parts) {
        if (!part.to.startsWith("skills/")) continue
        const ref = part.source + ":" + part.path
        taken.add(ref)
        const name = lastSegment(part.to)
        const entry = catalog.entries.get(part.source)?.entry
        const decision = entry?.parts[part.path]?.decision
        const blocked = authorizeImport(catalog, part.source, [{ path: part.path, input: part.input }]).length
        skills.push({
          id: plugin + "/" + name, name, plugin, source: part.source,
          summary: recipe.summaries?.[name] ?? entry?.parts[part.path]?.summary ?? "",
          access: entry ? accessOf(sourceOf(entry) ?? {}) : "unknown",
          review: blocked ? "Approval missing or changed" : decision?.basis === "upgrade" ? "Upgraded since review" : "",
          overlap: overlap(ref)
        })
      }
    }
    for (const record of catalog.entries.values()) {
      const e = record.entry
      if (e.decision || !["skills", "plugin"].includes(e.kind)) continue
      for (const path of partsOf(record)) {
        const ref = e.id + ":" + path
        const part = e.parts[path]
        const observed = record.upstream?.parts[path]
        if (taken.has(ref) || part?.decision?.state === "deny" || (observed ? observed.kind !== "skill" : !/(^|\/)skills\/[^/]+$/.test(path))) continue
        skills.push({
          id: member.id + ":" + ref, name: observed?.name ?? lastSegment(path), plugin: null,
          summary: part?.summary ?? "", source: e.id, access: accessOf(sourceOf(e) ?? {}), overlap: overlap(ref),
          review: part?.decision?.state === "allow" && part.decision.input && part.decision.input === observed?.input ? "Needs import" : "Needs review"
        })
      }
    }
  }
  return { scope, toolboxes, plugins, skills }
})
export type Library = Effect.Success<typeof snapshot>
