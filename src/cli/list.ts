import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { pluginAccess, unavailableParts } from "../curation/availability.ts"
import { builtDescriptionChars } from "../curation/contents.ts"
import type { Access } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import { json, store, withCollection } from "./shared.ts"

/** Above this, a toolbox is too big to combine with another in one project. */
const TOOLBOX_DESCRIPTION_TARGET = 7000

const access = Flag.Literals("access", ["public", "premium", "private"]).pipe(
  Flag.withDescription("Only toolboxes with parts of this access"),
  Flag.optional
)

export const list = Command.make(
  "list",
  { access, json, store },
  Effect.fn("list")(function*({ access: only, json: asJson }: { readonly access: Option.Option<Access>; readonly json: boolean; readonly store: Option.Option<string> }) {
    const s = yield* Store
    const sources = yield* s.sources
    const recipes = new Map((yield* s.recipes).map((r) => [r.plugin, r.recipe]))
    const accessOfPlugin = (p: string) => pluginAccess(Option.fromNullishOr(recipes.get(p)), sources)
    const defs = yield* Effect.forEach(yield* s.toolboxNames, (n) => s.toolbox(n))
    const unavailable = yield* unavailableParts(new Set(defs.flatMap((d) => d.plugins)))
    const leave = new Map<string, Set<string>>()
    for (const u of unavailable) leave.set(u.plugin, (leave.get(u.plugin) ?? new Set()).add(u.to))
    const rows: Array<Record<string, unknown>> = []
    for (const d of defs) {
      const kinds = (["public", "premium", "private"] as const).filter((a) => d.plugins.some((p) => accessOfPlugin(p).includes(a)))
      if (Option.isSome(only) && !kinds.includes(only.value)) continue
      const { chars, unbuilt } = yield* builtDescriptionChars(d.plugins.filter((p) => !recipes.get(p)?.parts.every((x) => leave.get(p)?.has(x.to)) || !recipes.has(p)), leave)
      const over = chars > TOOLBOX_DESCRIPTION_TARGET ? ` (above ${TOOLBOX_DESCRIPTION_TARGET}: too big to combine)` : ""
      const notBuilt = unbuilt.length ? ` (not built: ${unbuilt.join(", ")}; \`tbx build\`)` : ""
      const missing = unavailable.filter((u) => d.plugins.includes(u.plugin))
      const why = [...new Map(missing.map((m) => [m.source, `${m.source}: ${m.reason}`])).values()]
      const unavail = missing.length ? ` (${missing.length} unavailable: ${why.join("; ")})` : ""
      const holder = yield* s.memberOf("toolbox", d.name)
      rows.push({
        name: d.name,
        collection: Option.match(holder, { onNone: () => s.root, onSome: (m) => m.root }),
        description: d.description ?? null,
        plugins: d.plugins.map((p) => ({ name: p, access: accessOfPlugin(p) })),
        access: kinds,
        descriptionChars: chars,
        tooBigToCombine: chars > TOOLBOX_DESCRIPTION_TARGET,
        notBuilt: unbuilt,
        unavailable: missing.map((m) => ({ plugin: m.plugin, part: m.to, source: m.source, access: m.access, reason: m.reason }))
      })
      if (!asJson) yield* Console.log(`${d.name}\t${d.plugins.join(", ")}\t${chars} chars${over}${notBuilt}\t${kinds.join(" + ")}${unavail}\t${d.description ?? ""}`)
    }
    const used = new Set(defs.flatMap((d) => d.plugins))
    const orphans = (yield* s.pluginNames).filter((p) => !used.has(p))
    if (asJson) return yield* Console.log(JSON.stringify({ toolboxes: rows, pluginsInNoToolbox: Option.isSome(only) ? [] : orphans }, null, 2))
    if (Option.isSome(only)) return
    if (orphans.length) {
      yield* Console.log(`\nWARN  plugins in no toolbox: ${orphans.join(", ")}. Add each to a toolbox (\`tbx add-plugin\`) or drop it.`)
    }
  }, withCollection)
).pipe(Command.withDescription("Toolboxes with the size of their skill descriptions, their access (public, premium, private) and what is unavailable to you; plugins in no toolbox"))
