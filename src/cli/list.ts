import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { pluginAccess, unavailableParts } from "../curation/availability.ts"
import { builtDescriptionChars } from "../curation/contents.ts"
import { describeGap } from "../curation/selection.ts"
import { prepareSelection, resolveDefinitions } from "../curation/selection-build.ts"
import { render } from "../packages/problem.ts"
import { StoreFileInvalid } from "../store/errors.ts"
import type { Access } from "../store/schema.ts"
import { hasSubsets, toolboxPluginName } from "../store/schema.ts"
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
    const unavailable = yield* unavailableParts(new Set(defs.filter((d) => !hasSubsets(d)).flatMap((d) => d.plugins.map(toolboxPluginName))))
    const leave = new Map<string, Set<string>>()
    for (const u of unavailable) leave.set(u.plugin, (leave.get(u.plugin) ?? new Set()).add(u.to))
    const rows: Array<Record<string, unknown>> = []
    for (const d of defs) {
      const fixed = hasSubsets(d)
      const names = d.plugins.map(toolboxPluginName)
      const resolution = yield* resolveDefinitions([d])
      if (fixed && resolution.problems.length) return yield* new StoreFileInvalid({ file: `toolboxes/${d.name}.json`, reason: resolution.problems.map(render).join("\n") })
      const selected = new Map(resolution.plugins.map((p) => [p.plugin, p]))
      const accessFor = (p: string) => {
        const recipe = recipes.get(p)
        const selection = selected.get(p)
        return fixed && recipe && selection
          ? pluginAccess(Option.some({ ...recipe, parts: recipe.parts.filter((part) => selection.parts.includes(part.to)) }), sources)
          : accessOfPlugin(p)
      }
      const kinds = (["public", "premium", "private"] as const).filter((a) => names.some((p) => accessFor(p).includes(a)))
      if (Option.isSome(only) && !kinds.includes(only.value)) continue
      const prepared = fixed ? yield* prepareSelection(resolution, { fetch: false, build: false, selective: true }) : undefined
      const blockers = prepared ? [...prepared.blocked, ...prepared.gaps.filter((g) => g.cause === "excluded").map(describeGap)] : []
      const { chars, unbuilt } = prepared
        ? { chars: (yield* builtDescriptionChars([...prepared.dirs.keys()], prepared.projection.leave)).chars, unbuilt: prepared.unbuilt }
        : yield* builtDescriptionChars(names.filter((p) => !recipes.get(p)?.parts.every((x) => leave.get(p)?.has(x.to)) || !recipes.has(p)), leave)
      const size = fixed && (unbuilt.length || blockers.length) ? null : chars
      const tooBig = size !== null && size > TOOLBOX_DESCRIPTION_TARGET
      const over = tooBig ? ` (above ${TOOLBOX_DESCRIPTION_TARGET}: too big to combine)` : ""
      const buildHint = fixed ? `tbx use ${d.name}` : "tbx build"
      const notBuilt = unbuilt.length ? ` (not built: ${unbuilt.join(", ")}; \`${buildHint}\`)` : ""
      const missing = prepared?.projection.left ?? unavailable.filter((u) => names.includes(u.plugin))
      const why = [...new Map(missing.map((m) => [m.source, `${m.source}: ${m.reason}`])).values()]
      const unavail = missing.length ? ` (${missing.length} unavailable: ${why.join("; ")})` : ""
      const holder = yield* s.memberOf("toolbox", d.name)
      rows.push({
        name: d.name,
        collection: Option.match(holder, { onNone: () => s.root, onSome: (m) => m.root }),
        description: d.description ?? null,
        plugins: d.plugins.map((p) => ({ name: toolboxPluginName(p), access: accessFor(toolboxPluginName(p)), ...(typeof p !== "string" && { only: selected.get(p.plugin)?.parts }) })),
        access: kinds,
        descriptionChars: size,
        tooBigToCombine: tooBig,
        notBuilt: unbuilt,
        ...(blockers.length > 0 && { blockers }),
        unavailable: missing.map((m) => ({ plugin: m.plugin, part: m.to, source: m.source, access: m.access, reason: m.reason }))
      })
      const labels = d.plugins.map((p) => typeof p === "string" ? p : `${p.plugin} (only ${selected.get(p.plugin)?.parts.join(", ")})`)
      if (!asJson) yield* Console.log(`${d.name}\t${labels.join(", ")}\t${size === null ? "unknown size" : `${size} chars`}${over}${notBuilt}\t${kinds.join(" + ")}${unavail}\t${d.description ?? ""}${blockers.length ? `\n  ${blockers.join("\n  ")}` : ""}`)
    }
    const used = new Set(defs.flatMap((d) => d.plugins.map(toolboxPluginName)))
    const orphans = (yield* s.pluginNames).filter((p) => !used.has(p))
    if (asJson) return yield* Console.log(JSON.stringify({ toolboxes: rows, pluginsInNoToolbox: Option.isSome(only) ? [] : orphans }, null, 2))
    if (Option.isSome(only)) return
    if (orphans.length) {
      yield* Console.log(`\nWARN  plugins in no toolbox: ${orphans.join(", ")}. Add each to a toolbox (\`tbx add-plugin\`) or drop it.`)
    }
  }, withCollection)
).pipe(Command.withDescription("Toolboxes with the size of their skill descriptions, their access (public, premium, private) and what is unavailable to you; plugins in no toolbox"))
