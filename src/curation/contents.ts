// What a set of toolboxes contains: plugins, skills with one-line summaries, MCP servers.
// Shared by `tbx skills` and, later, the project manifest (.agents/toolbox.md).
import { Effect, Option } from "effect"
import { Store } from "../store/store.ts"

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
}

/** The plugins of several toolboxes, in order, each once. Unknown toolboxes are skipped. */
export const toolboxPlugins = Effect.fnUntraced(function*(names: ReadonlyArray<string>) {
  const store = yield* Store
  const out: Array<string> = []
  for (const n of names) {
    if (!(yield* store.hasToolbox(n))) continue
    for (const p of (yield* store.toolbox(n)).plugins) if (!out.includes(p)) out.push(p)
  }
  return out
})

export const toolboxContents = Effect.fn("toolboxContents")(function*(
  toolboxes: ReadonlyArray<string>,
  plugins: ReadonlyArray<string>,
  extraMcp: ReadonlyArray<string> = [],
  /** Recipe parts left out per plugin, as the install built them. */
  leave?: ReadonlyMap<string, ReadonlySet<string>>
) {
  const store = yield* Store
  const out: { plugins: Array<ContentsPlugin>; mcp: Array<{ name: string; from: string }> } = { plugins: [], mcp: [] }
  for (const name of plugins) {
    const found = yield* store.plugin(name, leave?.get(name))
    if (Option.isNone(found)) {
      out.plugins.push({ name, missing: true, skills: [] })
      continue
    }
    const p = found.value
    const { shorts } = yield* store.adapt(name)
    out.plugins.push({
      name,
      ...(p.version !== undefined && { version: p.version }),
      summary: firstSentence(p.description),
      skills: p.skills.map((s) => ({ name: s.name, userOnly: s.userOnly, summary: shorts[s.name] || firstSentence(s.description) }))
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
