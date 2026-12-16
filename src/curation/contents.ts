// What a set of toolboxes contains: plugins, skills with one-line summaries, MCP servers.
// Shared by `tbx skills` and, later, the project manifest (.agents/toolbox.md).
import { Effect, Option } from "effect"
import { render } from "../packages/problem.ts"
import { StoreFileInvalid } from "../store/errors.ts"
import { hasSubsets, toolboxPluginName } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import { describeGap, skillsInRecipeOrder } from "./selection.ts"
import type { Overlap, Resolution } from "./selection.ts"
import { prepareSelection, resolveDefinitions } from "./selection-build.ts"

/** The first sentence of a text, at most `max` characters. */
export const firstSentence = (text: string | undefined, max = 110) => {
  const t = String(text ?? "").replace(/\\"/g, '"').trim()
  let s = t.match(/^(.+?[.!?])(\s|$)/)?.[1] ?? t
  if (s.length > max) s = s.slice(0, max - 1).replace(/\s+\S*$/, "") + "…"
  return s
}

export type ContentsPlugin =
  | { readonly name: string; readonly missing: true; readonly skills: readonly [] }
  | {
    readonly name: string
    readonly version?: string
    readonly summary: string
    readonly skills: ReadonlyArray<{ readonly name: string; readonly userOnly: boolean; readonly summary: string }>
  }

export interface Contents {
  readonly toolboxes: ReadonlyArray<string>
  readonly plugins: ReadonlyArray<ContentsPlugin>
  readonly mcp: ReadonlyArray<{ readonly name: string; readonly from: string }>
  readonly overlaps?: ReadonlyArray<Overlap>
}

/** Read the effective contents of a pin or list of toolboxes without populating the cache. */
export const readToolboxContents = Effect.fnUntraced(function*(names: ReadonlyArray<string>, extraMcp: ReadonlyArray<string> = [], allowUnbuilt = false) {
  const store = yield* Store
  const defs = []
  for (const n of names) {
    if (!(yield* store.hasToolbox(n))) continue
    defs.push({ ...(yield* store.toolbox(n)), name: n })
  }
  const paths = defs.map((d) => `toolboxes/${d.name}.json`).join(", ")
  const fail = (reason: string) => new StoreFileInvalid({ file: paths, reason })
  for (const d of defs) {
    const owners = yield* Effect.filter(store.members, (m) => m.hasToolbox(d.name))
    if (owners.length > 1) return yield* fail(`toolbox ${d.name} is in more than one listed collection (${owners.map((m) => m.root).join(", ")})`)
  }
  if (!defs.some(hasSubsets)) {
    return yield* toolboxContents(names, [...new Set(defs.flatMap((d) => d.plugins.map(toolboxPluginName)))], extraMcp, { allowUnbuilt })
  }
  const selection = yield* resolveDefinitions(defs)
  if (selection.problems.length) return yield* fail(selection.problems.map(render).join("\n"))
  const built = yield* prepareSelection(selection, { fetch: false, build: false, selective: true })
  const problems = [...built.blocked, ...built.gaps.filter((g) => g.cause === "excluded").map(describeGap)]
  if (problems.length) return yield* fail(problems.join("\n"))
  if (!allowUnbuilt && built.unbuilt.length) return yield* fail(`not built for this selection: ${built.unbuilt.join(", ")}; run \`tbx use ${names.join(" ")}\``)
  const contents = yield* toolboxContents(names, [...built.dirs.keys()], extraMcp, { selection, leave: built.projection.leave })
  return { ...contents, overlaps: selection.overlaps }
})

export const toolboxContents = Effect.fn("toolboxContents")(function*(
  toolboxes: ReadonlyArray<string>,
  plugins: ReadonlyArray<string>,
  extraMcp: ReadonlyArray<string> = [],
  options: {
    readonly leave?: ReadonlyMap<string, ReadonlySet<string>> | undefined
    readonly allowUnbuilt?: boolean
    readonly selection?: Resolution | undefined
  } = {}
) {
  const store = yield* Store
  const out: { plugins: Array<ContentsPlugin>; mcp: Array<{ name: string; from: string }> } = { plugins: [], mcp: [] }
  for (const name of plugins) {
    const found = yield* store.plugin(name, options.leave?.get(name)).pipe(
      Effect.catchTag("PluginNotBuilt", (e) => options.allowUnbuilt ? Effect.succeed(Option.none()) : Effect.fail(e)))
    if (Option.isNone(found)) {
      out.plugins.push({ name, missing: true, skills: [] })
      continue
    }
    const p = found.value
    const { shorts } = yield* store.adapt(name)
    const parts = options.selection?.plugins.find((plugin) => plugin.plugin === name)?.parts ?? []
    out.plugins.push({
      name,
      ...(p.version !== undefined && { version: p.version }),
      summary: firstSentence(p.description),
      skills: skillsInRecipeOrder(p.skills, parts, (s) => s.name).map((s) => ({ name: s.name, userOnly: s.userOnly, summary: shorts[s.name] || firstSentence(s.description) }))
    })
    out.mcp.push(...p.servers.map((id) => ({ name: id, from: `plugin ${name}` })))
  }
  out.mcp.push(...extraMcp.map((id) => ({ name: id, from: "project server" })))
  return { toolboxes, ...out } satisfies Contents
})

/**
 * Characters of skill descriptions an agent's skill list holds for these plugins. Claude Code
 * lists descriptions within a budget of about 16,000 characters, shared with user and account
 * skills (fact C9). User-only skills are not listed.
 */
export const descriptionChars = Effect.fnUntraced(function*(plugins: ReadonlyArray<string>, leave?: ReadonlyMap<string, ReadonlySet<string>>) {
  const store = yield* Store
  let total = 0
  for (const name of plugins) {
    const p = yield* store.plugin(name, leave?.get(name))
    if (Option.isSome(p)) for (const s of p.value.skills) if (!s.userOnly) total += s.description.length
  }
  return total
})

/** As `descriptionChars`, skipping plugins that are not built here (named in `unbuilt`). */
export const builtDescriptionChars = Effect.fnUntraced(function*(plugins: ReadonlyArray<string>, leave?: ReadonlyMap<string, ReadonlySet<string>>) {
  const unbuilt: Array<string> = []
  let chars = 0
  for (const name of plugins) {
    chars += yield* descriptionChars([name], leave).pipe(Effect.catchTag("PluginNotBuilt", () => Effect.sync(() => (unbuilt.push(name), 0))))
  }
  return { chars, unbuilt }
})
