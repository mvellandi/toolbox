// Selection (docs/design/collaborative-curation.md, "Composition and installation"): what a set
// of toolboxes installs when a toolbox may follow a whole plugin or name a fixed subset of a
// recipe's skills. Pure: the collection is read by the caller and passed in as facts. Nothing
// here reads toolbox files.
import { Result, Schema } from "effect"
import type { Folder } from "../acquisition/folder.ts"
import { ToolboxDefinition } from "../store/schema.ts"
import { lastSegment } from "../store/recipe.ts"
import type { LeftOut } from "./availability.ts"
import type { DanglingLink } from "./build.ts"
import { danglingLinks } from "./build.ts"
import type { Problem } from "../packages/problem.ts"
import { error, fromSchemaError } from "../packages/problem.ts"

/** One plugin of a toolbox: all of it (and what it gains later), or a fixed set of its skill destinations. */
export type PluginChoice =
  | { readonly plugin: string; readonly mode: "whole" }
  | { readonly plugin: string; readonly mode: "only"; readonly only: ReadonlyArray<string> }

export interface ToolboxSelection {
  readonly name: string
  /** Declared order. */
  readonly plugins: ReadonlyArray<PluginChoice>
}

/** What the resolver needs to know about a plugin, read by the caller from every listed collection. */
export interface PluginFacts {
  readonly plugin: string
  /** The collections that hold a plugin of this name, in reading order; more than one is ambiguous. */
  readonly owners: ReadonlyArray<string>
  /** The recipe's part destinations (`to`), in recipe order; absent for an authored plugin. */
  readonly destinations?: ReadonlyArray<string>
  /** Whether the plugin declares MCP servers. */
  readonly servers: boolean
}

export interface SelectedPlugin {
  readonly plugin: string
  readonly kind: "recipe" | "authored"
  /** `whole` when any toolbox takes the whole plugin; else the union of the fixed sets. */
  readonly mode: "whole" | "only"
  /** The destinations installed, in recipe order (empty for an authored plugin, which is always whole). */
  readonly parts: ReadonlyArray<string>
  /** The destinations left out on purpose, in recipe order. */
  readonly excluded: ReadonlyArray<string>
  /** The toolboxes that use the plugin, in the order given. */
  readonly toolboxes: ReadonlyArray<string>
}

/** Keep recipe destinations in order, then retain any skills from a whole package layout. */
export const skillsInRecipeOrder = <A>(skills: ReadonlyArray<A>, parts: ReadonlyArray<string>, name: (skill: A) => string) => {
  if (!parts.length) return skills
  const positions = new Map(parts.map((part, i) => [part, i]))
  const rank = (skill: A) => positions.get(`skills/${name(skill)}`) ?? parts.length
  return [...skills].sort((a, b) => rank(a) - rank(b))
}

/** A skill one toolbox leaves out that the others put back. */
export interface Overlap {
  readonly toolbox: string
  readonly plugin: string
  readonly to: string
  readonly by: ReadonlyArray<string>
}

export interface Resolution {
  /** In the order the toolboxes and their plugins first name them. Only toolboxes without errors count. */
  readonly plugins: ReadonlyArray<SelectedPlugin>
  /** Every problem of every toolbox, each checked on its own. */
  readonly problems: ReadonlyArray<Problem>
  readonly overlaps: ReadonlyArray<Overlap>
  /** The toolboxes left out of `plugins` because of their errors. */
  readonly refused: ReadonlyArray<string>
}

export const SKILL_DESTINATION = /^skills\/[a-z0-9][a-z0-9._-]*$/

/** Why a fixed subset of this plugin is not allowed; undefined when it is. */
export const subsetUnsafe = (facts: PluginFacts): string | undefined => {
  if (!facts.destinations) return "it is an authored plugin, not made from a recipe"
  if (facts.servers) return "it has MCP servers"
  const other = facts.destinations.find((d) => !SKILL_DESTINATION.test(d))
  if (other !== undefined) return `its part ${other} is not a skill folder (skills/<name>)`
  return undefined
}

const fileOf = (toolbox: string) => `toolboxes/${toolbox}.json`

/** The problems of one toolbox, on its own. */
export const checkToolbox = (t: ToolboxSelection, facts: ReadonlyMap<string, PluginFacts>): Array<Problem> => {
  const file = fileOf(t.name)
  const out: Array<Problem> = []
  const seenPlugins = new Set<string>()
  const fixed = t.plugins.some((c) => c.mode === "only")
  t.plugins.forEach((c, i) => {
    const where = `plugins[${i}]`
    // Two strings for one plugin are harmless (today's reader); a selection must be the only entry.
    if (fixed && seenPlugins.has(c.plugin)) {
      out.push(error(file, `${where}: ${c.plugin} is already listed; give one entry per plugin`))
      return
    }
    seenPlugins.add(c.plugin)
    const f = facts.get(c.plugin)
    if (!f || !f.owners.length) {
      out.push(error(file, `${where}: no plugin ${c.plugin} in the collections`))
      return
    }
    if (f.owners.length > 1) {
      out.push(error(file, `${where}: plugin ${c.plugin} is in more than one collection (${f.owners.join(", ")}); remove or rename one`))
      return
    }
    if (c.mode === "whole") return
    if (!c.only.length) {
      out.push(error(file, `${where}.only: empty; list the skills, or name the plugin alone to take all of it`))
      return
    }
    const unsafe = subsetUnsafe(f)
    if (unsafe) {
      out.push(error(file, `${where}: ${c.plugin} cannot be split: ${unsafe}. Take the whole plugin, or leave it out`))
      return
    }
    const seen = new Set<string>()
    c.only.forEach((to, j) => {
      if (seen.has(to)) out.push(error(file, `${where}.only[${j}]: ${to} is listed twice`))
      else if (!f.destinations!.includes(to)) out.push(error(file, `${where}.only[${j}]: ${c.plugin} has no ${to}`))
      seen.add(to)
    })
  })
  return out
}

/**
 * Resolves toolboxes to the plugins and skill destinations they install: each toolbox is checked
 * on its own, then the valid ones are combined. Per plugin, whole wins over a subset and subsets
 * are united; plugins keep the order they are first named in, parts keep recipe order.
 */
export const resolveSelection = (toolboxes: ReadonlyArray<ToolboxSelection>, facts: ReadonlyArray<PluginFacts>): Resolution => {
  const byName = new Map(facts.map((f) => [f.plugin, f]))
  const problems: Array<Problem> = []
  const refused: Array<string> = []
  const acc = new Map<string, { whole: boolean; only: Set<string>; toolboxes: Array<string> }>()
  const chosen: Array<ToolboxSelection> = []
  for (const t of toolboxes) {
    const found = checkToolbox(t, byName)
    problems.push(...found)
    if (found.length) {
      refused.push(t.name)
      continue
    }
    chosen.push(t)
    for (const c of t.plugins) {
      const a = acc.get(c.plugin) ?? { whole: false, only: new Set<string>(), toolboxes: [] }
      if (c.mode === "whole") a.whole = true
      else for (const to of c.only) a.only.add(to)
      if (!a.toolboxes.includes(t.name)) a.toolboxes.push(t.name)
      acc.set(c.plugin, a)
    }
  }
  const plugins: Array<SelectedPlugin> = []
  for (const [plugin, a] of acc) {
    const all = byName.get(plugin)!.destinations
    if (!all) {
      plugins.push({ plugin, kind: "authored", mode: "whole", parts: [], excluded: [], toolboxes: a.toolboxes })
      continue
    }
    const parts = a.whole ? [...all] : all.filter((d) => a.only.has(d))
    plugins.push({ plugin, kind: "recipe", mode: a.whole ? "whole" : "only", parts, excluded: all.filter((d) => !parts.includes(d)), toolboxes: a.toolboxes })
  }
  // What one toolbox leaves out that another puts back: shown, so a person sees why it is installed.
  const overlaps: Array<Overlap> = []
  for (const t of chosen) {
    for (const c of t.plugins) {
      if (c.mode !== "only") continue
      const p = plugins.find((x) => x.plugin === c.plugin)!
      for (const to of p.parts) {
        if (c.only.includes(to)) continue
        const by = chosen.filter((o) => o !== t && o.plugins.some((x) => x.plugin === c.plugin && (x.mode === "whole" || x.only.includes(to)))).map((o) => o.name)
        overlaps.push({ toolbox: t.name, plugin: c.plugin, to, by })
      }
    }
  }
  return { plugins, problems, overlaps, refused }
}

/** Whether a resolution installs this part (for checking availability of wanted parts only). */
export const wants = (r: Resolution) => {
  const set = new Set(r.plugins.flatMap((p) => p.parts.map((to) => `${p.plugin}\0${to}`)))
  return (plugin: string, to: string) => set.has(`${plugin}\0${to}`)
}

export interface Projection {
  /** Per plugin, the parts a build leaves out: intentional exclusions and unavailable wanted parts. Use for builds and cache lookups. */
  readonly leave: ReadonlyMap<string, ReadonlySet<string>>
  /** The intentional exclusions alone. */
  readonly excluded: ReadonlyMap<string, ReadonlySet<string>>
  /** Wanted parts this user cannot install: the only omissions that make an install incomplete. */
  readonly left: ReadonlyArray<LeftOut>
  /** Plugins with no selected part available: not installed, so their servers stay off. */
  readonly skip: ReadonlySet<string>
}

/**
 * Combines intentional exclusions and unavailable wanted parts, keeping their reasons apart. An
 * unavailable part that is not wanted is dropped here, whatever the caller passed.
 */
export const projectSelection = (r: Resolution, unavailable: ReadonlyArray<LeftOut>): Projection => {
  const wanted = wants(r)
  const left = unavailable.filter((u) => wanted(u.plugin, u.to))
  const leave = new Map<string, Set<string>>()
  const excluded = new Map<string, Set<string>>()
  for (const p of r.plugins) if (p.excluded.length) {
    excluded.set(p.plugin, new Set(p.excluded))
    leave.set(p.plugin, new Set(p.excluded))
  }
  for (const l of left) leave.set(l.plugin, (leave.get(l.plugin) ?? new Set()).add(l.to))
  const skip = new Set(r.plugins.filter((p) => p.kind === "recipe" && p.parts.every((to) => left.some((l) => l.plugin === p.plugin && l.to === to))).map((p) => p.plugin))
  return { leave, excluded, left, skip }
}

/** A link from an installed file to a skill that is not installed. */
export interface LinkGap extends DanglingLink {
  /** The plugin of the file. */
  readonly from: string
  /** `excluded`: a toolbox leaves the skill out, which blocks the selection. `unavailable`: this user cannot install it, so `from` is not installed. */
  readonly cause: "excluded" | "unavailable"
  /** What would close the gap, for an excluded skill. */
  readonly fixes: ReadonlyArray<string>
}

const leftKeys = (m: ReadonlyMap<string, ReadonlySet<string>>) =>
  new Set([...m].flatMap(([plugin, tos]) => [...tos].filter((to) => to.startsWith("skills/")).map((to) => `${plugin}/${lastSegment(to)}`)))

/** Gives each dangling link of plugin `from` its cause and, for an excluded skill, the choices that fix it. */
export const classifyGaps = (from: string, dangling: ReadonlyArray<DanglingLink>, p: Projection): Array<LinkGap> => {
  const excluded = leftKeys(p.excluded)
  return dangling.map((d) => {
    const cause = excluded.has(`${d.plugin}/${d.skill}`) ? "excluded" as const : "unavailable" as const
    const owner = d.file.match(/^skills\/([^/]+)\//)?.[1]
    const fixes = cause === "excluded"
      ? [`add ${d.plugin}/skills/${d.skill}`, `take the whole plugin ${d.plugin}`, ...(owner ? [`remove ${from}/skills/${owner}`] : [])]
      : []
    return { ...d, from, cause, fixes }
  })
}

/**
 * The links of selected plugins' contents (fresh builds and cached ones alike) to skills that are
 * left out. Links to plugins outside the selection are not checked, as before.
 */
export const linkGaps = (contents: ReadonlyArray<{ readonly plugin: string; readonly folder: Folder }>, p: Projection): Array<LinkGap> => {
  const all = leftKeys(p.leave)
  return contents.filter((c) => !p.skip.has(c.plugin)).flatMap((c) => classifyGaps(c.plugin, danglingLinks(c.folder, c.plugin, all), p))
}

/** A gap as one line, with its fixes. */
export const describeGap = (g: LinkGap) =>
  `${g.from}/${g.file} links to ${g.plugin}/${g.skill}, which ${g.cause === "excluded" ? `the selection leaves out (${g.fixes.join(", or ")})` : "is not available"}`

export const toolboxSelection = (definition: ToolboxDefinition, name = definition.name): ToolboxSelection => ({
  name,
  plugins: definition.plugins.map((e): PluginChoice => typeof e === "string" ? { plugin: e, mode: "whole" } : { plugin: e.plugin, mode: "only", only: e.only })
})

/** The proposed `toolboxes/<name>.json` as a selection, or its problems. */
export const decodeProposed = (raw: unknown, file: string): ToolboxSelection | Array<Problem> => {
  const r = Schema.decodeUnknownResult(ToolboxDefinition, { errors: "all", onExcessProperty: "error" })(raw)
  return Result.isFailure(r) ? fromSchemaError(r.failure, file) : toolboxSelection(r.success)
}
