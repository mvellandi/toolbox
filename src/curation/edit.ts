// Changing a collection's recipes and toolboxes: import, adapt, move, drop, and the toolbox
// list edits. Each operation works on the recipes in memory, settles them (settle.ts) and
// returns the files to write; the command writes them and reports.
import { Clock, Console, Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import { loadAdapter } from "../acquisition/adapter.ts"
import { cacheDir } from "../acquisition/cache.ts"
import type { Folder } from "../acquisition/folder.ts"
import { readFolder } from "../acquisition/folder.ts"
import { clone, fetchBranches, objectId, resolveCommit } from "../acquisition/git.ts"
import { fetchVendor } from "../acquisition/vendor.ts"
import type { PluginRecipe, Recipe, RecipePart } from "../store/recipe.ts"
import { lastSegment, placements } from "../store/recipe.ts"
import { collectionRoot, Store } from "../store/store.ts"
import type { Write } from "./settle.ts"
import { json, settle } from "./settle.ts"

export class EditRefused extends Schema.TaggedError<EditRefused>()("EditRefused", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}

const refuse = (reason: string) => new EditRefused({ reason })
export const NAME_RE = /^(?!.*--)(?!.*\.\.)[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
const enc = new TextEncoder()
const LINK_RE = /(?<![\w./-])\.\.\/([a-z0-9][a-z0-9-]*)\//g

/** The Store, which must be a collection: these commands do not write the legacy layout. */
export const collectionStore = Effect.gen(function*() {
  const store = yield* Store
  if (store.layout !== "collection") {
    return yield* refuse(`${store.root} is a legacy store; tbx changes collections only (\`tbx collection migrate\`). Use the legacy toolbox command for this store.`)
  }
  return store
})

const today = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString().slice(0, 10)))

/** The newest revision of a source: a git branch (fetched unless offline), or the newest vendor snapshot. */
export const sourceHead = Effect.fnUntraced(function*(id: string, fetch: boolean) {
  const store = yield* Store
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const src = (yield* store.sources)[id]
  if (!src) return yield* refuse(`unknown source: ${id} (see sources.json)`)
  const repo = path.join(yield* cacheDir, src.api ? `${id}.snapshots` : `${id}.git`)
  const present = yield* fs.exists(repo)
  if (src.api) {
    if (fetch) {
      const adapter = yield* loadAdapter(src.api, collectionRoot(store))
      const r = yield* fetchVendor(id, adapter.adapter)
      if (r.unavailable.length) yield* Console.error(`${id}: not available to this token: ${r.unavailable.join("; ")}`)
    } else if (!present) return yield* refuse(`${id}: no snapshot in the cache (offline)`)
  } else if (fetch) {
    if (!src.url) return yield* refuse(`${id}: no url in sources.json`)
    yield* (present ? fetchBranches(repo) : clone(src.url, repo)).pipe(Effect.mapError((e) => refuse(`cannot fetch ${id}: ${e.reason}`)))
  } else if (!present) return yield* refuse(`${id} is not in the cache (offline)`)
  const head = yield* resolveCommit(repo, src.api ? "HEAD" : src.branch ?? "HEAD")
  if (Option.isNone(head)) return yield* refuse(`${id}: no ${src.branch ?? "default"} branch in the cache`)
  return { repo, head: head.value, api: src.api !== undefined }
})

const upstreamPath = (p: string) => {
  const up = p.replace(/^\/+|\/+$/g, "")
  return !up || up.split("/").some((x) => x === ".." || x === ".") ? undefined : up
}

/** Links that leave the part's folder. */
const outsideLinks = (folder: Folder) =>
  folder.filter((e) => {
    if (e.mode !== "link") return false
    const target = new TextDecoder().decode(e.data)
    if (target.startsWith("/")) return true
    const parts: Array<string> = []
    for (const seg of [...e.path.split("/").slice(0, -1), ...target.split("/")]) {
      if (seg === "..") { if (!parts.pop()) return true }
      else if (seg !== "." && seg !== "") parts.push(seg)
    }
    return false
  }).map((e) => e.path)

/** `../<name>/` links in a part's Markdown that point to no skill of the collection. */
const danglingLinks = (folder: Folder, known: ReadonlySet<string>) => {
  const out = new Set<string>()
  for (const e of folder) {
    if (e.mode === "link" || !e.path.endsWith(".md")) continue
    for (const m of new TextDecoder().decode(e.data).matchAll(LINK_RE)) if (!known.has(m[1]!)) out.add(m[1]!)
  }
  return [...out]
}

const toolboxesWith = Effect.fnUntraced(function*(plugin: string) {
  const store = yield* Store
  const out: Array<string> = []
  for (const n of yield* store.toolboxNames) if ((yield* store.toolbox(n)).plugins.includes(plugin)) out.push(n)
  return out
})

const replaceRecipe = (all: ReadonlyArray<PluginRecipe>, next: PluginRecipe) =>
  all.some((r) => r.plugin === next.plugin) ? all.map((r) => (r.plugin === next.plugin ? next : r)) : [...all, next]

// ---------- import ----------

export interface ImportArgs {
  readonly source: string
  readonly paths: ReadonlyArray<string>
  readonly into: string
  readonly as: Option.Option<string>
  readonly description: Option.Option<string>
  readonly fetch: boolean
}

export const importParts = Effect.fnUntraced(function*(a: ImportArgs) {
  const store = yield* collectionStore
  if (!a.paths.length) return yield* refuse("usage: tbx import <source> <upstream-path>... --into <plugin> [--as <name>] [--description <text>]")
  if (!NAME_RE.test(a.into)) return yield* refuse(`invalid plugin name: ${a.into}`)
  if (Option.isSome(a.as) && a.paths.length > 1) return yield* refuse("--as renames one skill; import that path on its own")
  const all = yield* store.recipes
  const existing = all.find((r) => r.plugin === a.into)
  if (!existing && (yield* store.pluginNames).includes(a.into)) return yield* refuse(`${a.into} is an authored plugin (no recipe.json); import into another plugin`)
  const { repo, head, api } = yield* sourceHead(a.source, a.fetch)
  const date = yield* today

  const skillParts = (r: PluginRecipe) => r.recipe.parts.filter((p) => p.to.startsWith("skills/"))
  const taken = new Set(existing ? skillParts(existing).map((p) => lastSegment(p.to)) : [])
  const elsewhere = new Map<string, string>()
  for (const r of all) if (r.plugin !== a.into) for (const p of skillParts(r)) elsewhere.set(lastSegment(p.to), r.plugin)
  const added: Array<RecipePart> = []
  const folders: Array<{ local: string; folder: Folder }> = []
  const warnings: Array<string> = []
  let upstreamManifest: Record<string, unknown> | undefined
  const addSkill = (up: string, local: string, tree: string, folder: Folder, problems: Array<string>) => {
    if (!NAME_RE.test(local)) problems.push(`invalid skill name ${local}${a.paths.length === 1 ? "; use --as" : ""}`)
    if (taken.has(local)) problems.push(`${a.into} already has a skill ${local} (use \`tbx upgrade ${a.into}\`)`)
    if (existing?.recipe.parts.some((x) => x.source === a.source && x.path === up)) problems.push(`already imported into ${a.into}`)
    if (elsewhere.has(local)) warnings.push(`plugin ${elsewhere.get(local)} also has a skill ${local}; consider --as`)
    taken.add(local)
    added.push({ source: a.source, path: up, to: `skills/${local}`, revision: head, input: `git:${tree}`, importedAt: date })
    folders.push({ local, folder })
  }
  for (const p of a.paths) {
    const up = upstreamPath(p)
    if (!up) return yield* refuse(`invalid upstream path: ${p}`)
    const read = yield* readFolder(repo, head, up, { fetch: a.fetch && !api }).pipe(Effect.catchTag("FolderUnreadable", (e) => Effect.fail(refuse(`${up}: ${e.reason}`))))
    const problems: Array<string> = []
    problems.push(...outsideLinks(read.folder).map((l) => `link outside the folder: ${l}`))
    const manifestEntry = read.folder.find((e) => e.path === "plugin.json")
    if (manifestEntry) {
      // An Agent Plugin, imported whole: each skill is a part, and so is every other entry at its root.
      if (a.paths.length > 1 || existing || Option.isSome(a.as)) return yield* refuse(`${up} is a plugin: import it on its own, into a new plugin, without --as`)
      try {
        upstreamManifest = JSON.parse(new TextDecoder().decode(manifestEntry.data)) as Record<string, unknown>
      } catch {
        return yield* refuse(`${up}/plugin.json is not valid JSON`)
      }
      const tops = [...new Set(read.folder.map((e) => e.path.split("/")[0]!))].filter((t) => t !== "plugin.json").sort()
      for (const top of tops) {
        if (top !== "skills") {
          const id = yield* objectId(repo, head, `${up}/${top}`)
          added.push({ source: a.source, path: `${up}/${top}`, to: top, revision: head, input: `git:${Option.getOrThrow(id)}`, importedAt: date })
          continue
        }
        const names = [...new Set(read.folder.filter((e) => e.path.startsWith("skills/")).map((e) => e.path.split("/")[1]!))].sort()
        for (const n of names) {
          const folder = read.folder.filter((e) => e.path.startsWith(`skills/${n}/`)).map((e) => ({ ...e, path: e.path.slice(`skills/${n}/`.length) }))
          if (!folder.some((e) => e.path === "SKILL.md")) {
            problems.push(`skills/${n}: not a skill folder (no SKILL.md)`)
            continue
          }
          addSkill(`${up}/skills/${n}`, n, Option.getOrThrow(yield* objectId(repo, head, `${up}/skills/${n}`)), folder, problems)
        }
      }
      if (!folders.length) problems.push("the plugin has no skills")
    } else {
      if (!read.folder.some((e) => e.path === "SKILL.md")) problems.push("not a skill folder (no SKILL.md) or a plugin folder (no plugin.json)")
      else addSkill(up, Option.getOrElse(a.as, () => lastSegment(up)), read.tree, read.folder, problems)
    }
    if (problems.length) return yield* refuse(`${up}: ${problems.join("; ")}`)
  }

  const created = !existing
  // A new plugin's manifest: an imported plugin's own (named as in the collection), or a new one.
  const keep = ["description", "author", "homepage", "repository", "license", "keywords"] as const
  const manifest = existing?.manifest ??
    enc.encode(json(upstreamManifest
      ? {
        $schema: PLUGIN_SCHEMA,
        name: a.into,
        version: typeof upstreamManifest.version === "string" ? upstreamManifest.version : "0.1.0",
        ...Object.fromEntries(keep.filter((k) => upstreamManifest![k] !== undefined).map((k) => [k, upstreamManifest![k]])),
        ...(Option.isSome(a.description) && { description: a.description.value })
      }
      : { $schema: PLUGIN_SCHEMA, name: a.into, version: "0.1.0", description: Option.getOrElse(a.description, () => `Skills imported from ${a.source}.`) }))
  const recipe: Recipe = existing ? { ...existing.recipe, parts: [...existing.recipe.parts, ...added] } : { parts: added }
  const next = replaceRecipe(all, { plugin: a.into, recipe, manifest })
  const settled = yield* settle(next, {
    sources: yield* store.sources,
    touched: new Set([a.into]),
    bump: created ? new Set() : new Set([a.into]),
    relink: new Set([a.source]),
    fetch: a.fetch,
    collectionRoot: Option.some(store.root)
  })
  const writes: Array<Write> = created ? [{ path: `plugins/${a.into}/plugin.json`, data: manifest }, ...settled.writes] : [...settled.writes]

  const known = new Set([...(placements(next).get(a.source)?.keys() ?? []), ...next.flatMap((r) => r.recipe.parts.map((p) => lastSegment(p.to)))])
  const dangling = folders.flatMap((f) => danglingLinks(f.folder, known).map((d) => `${f.local} -> ../${d}/`))
  return {
    created,
    version: settled.changed.find((c) => c.plugin === a.into)?.version ?? "0.1.0",
    locals: folders.map((f) => f.local),
    head,
    relinked: settled.changed.filter((c) => c.plugin !== a.into),
    dangling,
    warnings,
    users: yield* toolboxesWith(a.into),
    writes
  }
})

// ---------- adapt ----------

/** Rebuilds a plugin after its recipe was edited by hand, and records the new outputs. */
export const adaptPlugin = Effect.fnUntraced(function*(plugin: string, fetch: boolean) {
  const store = yield* collectionStore
  const all = yield* store.recipes
  if (!all.some((r) => r.plugin === plugin)) {
    return yield* refuse((yield* store.pluginNames).includes(plugin) ? `${plugin} is authored (no recipe.json); nothing to adapt` : `unknown plugin: ${plugin}`)
  }
  const settled = yield* settle(all, { sources: yield* store.sources, touched: new Set([plugin]), bump: new Set(), relink: new Set(), fetch, collectionRoot: Option.some(store.root) })
  const c = settled.changed.find((x) => x.plugin === plugin)
  return { parts: c?.parts ?? [], version: c?.version, users: yield* toolboxesWith(plugin), writes: c?.parts.length ? settled.writes : [] }
})

// ---------- move ----------

export const moveSkills = Effect.fnUntraced(function*(from: string, skills: ReadonlyArray<string>, into: string, description: Option.Option<string>, fetch: boolean) {
  const store = yield* collectionStore
  if (!skills.length) return yield* refuse("usage: tbx move <plugin> <skill>... --into <plugin> [--description <text>]")
  if (from === into) return yield* refuse("source and target plugin are the same")
  if (!NAME_RE.test(into)) return yield* refuse(`invalid plugin name: ${into}`)
  const all = yield* store.recipes
  const src = all.find((r) => r.plugin === from)
  if (!src) return yield* refuse((yield* store.pluginNames).includes(from) ? `${from} is authored (no recipe.json); move its files by hand` : `unknown plugin: ${from}`)
  const dst = all.find((r) => r.plugin === into)
  if (!dst && (yield* store.pluginNames).includes(into)) return yield* refuse(`${into} is authored (no recipe.json); move into a plugin with a recipe`)
  for (const s of skills) {
    if (!src.recipe.parts.some((p) => p.to === `skills/${s}`)) return yield* refuse(`${from} has no skill ${s}`)
    if (dst?.recipe.parts.some((p) => lastSegment(p.to) === s)) return yield* refuse(`${into} already has a skill ${s}`)
  }
  const moving = src.recipe.parts.filter((p) => skills.includes(lastSegment(p.to)))
  const pick = (r: Readonly<Record<string, string>> | undefined, keep: boolean) =>
    Object.fromEntries(Object.entries(r ?? {}).filter(([k]) => skills.includes(k) !== keep))
  const nonEmpty = <K extends string>(key: K, r: Record<string, string>) => (Object.keys(r).length ? { [key]: r } as Record<K, Record<string, string>> : {})

  // Per-skill entries travel with the skill; `names` apply plugin-wide, so the target gets them too; `about` stays.
  const left = src.recipe.parts.filter((p) => !moving.includes(p))
  const { names: _n, descriptions: _d, summaries: _s, ...srcRest } = src.recipe
  const srcRecipe: Recipe = {
    ...srcRest,
    parts: left,
    ...nonEmpty("names", { ...src.recipe.names }),
    ...nonEmpty("descriptions", pick(src.recipe.descriptions, true)),
    ...nonEmpty("summaries", pick(src.recipe.summaries, true))
  }
  const base = dst?.recipe ?? { parts: [] }
  const { names: _dn, descriptions: _dd, summaries: _ds, ...dstRest } = base
  const dstRecipe: Recipe = {
    ...dstRest,
    parts: [...base.parts, ...moving],
    ...nonEmpty("names", { ...src.recipe.names, ...base.names }),
    ...nonEmpty("descriptions", { ...base.descriptions, ...pick(src.recipe.descriptions, false) }),
    ...nonEmpty("summaries", { ...base.summaries, ...pick(src.recipe.summaries, false) })
  }
  const created = !dst
  const dstManifest = dst?.manifest ??
    enc.encode(json({ $schema: PLUGIN_SCHEMA, name: into, version: "0.1.0", description: Option.getOrElse(description, () => `Skills moved from ${from}.`) }))
  const emptied = left.length === 0
  let next = all.filter((r) => !(emptied && r.plugin === from))
  if (!emptied) next = replaceRecipe(next, { ...src, recipe: srcRecipe })
  next = replaceRecipe(next, { plugin: into, recipe: dstRecipe, manifest: dstManifest })
  const touched = new Set([into, ...(emptied ? [] : [from])])
  const bump = new Set([...(created ? [] : [into]), ...(emptied ? [] : [from])])
  const settled = yield* settle(next, { sources: yield* store.sources, touched, bump, relink: new Set(moving.map((p) => p.source)), fetch, collectionRoot: Option.some(store.root) })

  // Toolboxes keep every skill: the target joins each toolbox that has the source plugin.
  const writes: Array<Write> = [...(created ? [{ path: `plugins/${into}/plugin.json`, data: dstManifest }] : []), ...settled.writes]
  const toolboxLines: Array<string> = []
  for (const n of yield* store.toolboxNames) {
    const def = yield* store.toolbox(n)
    if (!def.plugins.includes(from)) continue
    let plugins = def.plugins.includes(into) ? [...def.plugins] : def.plugins.flatMap((p) => (p === from ? [from, into] : [p]))
    if (emptied) plugins = plugins.filter((p) => p !== from)
    writes.push({ path: `toolboxes/${n}.json`, data: json({ ...def, plugins }) })
    toolboxLines.push(`toolbox ${def.name}: ${plugins.join(", ")}`)
  }
  if (emptied) writes.push({ path: `plugins/${from}`, data: null })
  const version = (p: string) => settled.changed.find((c) => c.plugin === p)?.version
  return { created, emptied, left: left.length, version, toolboxLines, writes, relinked: settled.changed.filter((c) => c.plugin !== from && c.plugin !== into) }
})

// ---------- drop ----------

export const dropSkills = Effect.fnUntraced(function*(plugin: string, skills: ReadonlyArray<string>, fetch: boolean) {
  const store = yield* collectionStore
  if (!skills.length) return yield* refuse("usage: tbx drop <plugin> <skill>...")
  const all = yield* store.recipes
  const r = all.find((x) => x.plugin === plugin)
  if (!r) return yield* refuse((yield* store.pluginNames).includes(plugin) ? `${plugin} is authored (no recipe.json); remove its files by hand` : `unknown plugin: ${plugin}`)
  for (const s of skills) if (!r.recipe.parts.some((p) => p.to === `skills/${s}`)) return yield* refuse(`${plugin} has no skill ${s}`)
  const dropped = r.recipe.parts.filter((p) => skills.includes(lastSegment(p.to)))
  const keep = (x: Readonly<Record<string, string>> | undefined) => Object.fromEntries(Object.entries(x ?? {}).filter(([k]) => !skills.includes(k)))
  const { descriptions: _d, summaries: _s, ...rest } = r.recipe
  const descriptions = keep(r.recipe.descriptions), summaries = keep(r.recipe.summaries)
  const recipe: Recipe = {
    ...rest,
    parts: r.recipe.parts.filter((p) => !dropped.includes(p)),
    ...(Object.keys(descriptions).length && { descriptions }),
    ...(Object.keys(summaries).length && { summaries })
  }
  const next = replaceRecipe(all, { ...r, recipe })
  const settled = yield* settle(next, {
    sources: yield* store.sources,
    touched: new Set([plugin]),
    bump: new Set([plugin]),
    relink: new Set(dropped.map((p) => p.source)),
    fetch,
    collectionRoot: Option.some(store.root)
  })
  // Mentions left in the built plugins (links or backticked names); they stay as they are.
  const mentions = new Set<string>()
  for (const [p, folder] of settled.folders) {
    for (const e of folder) {
      if (e.mode === "link" || !e.path.endsWith(".md")) continue
      const text = new TextDecoder().decode(e.data)
      for (const s of skills) if (text.includes(`../${s}/`) || text.includes(`\`${s}\``)) mentions.add(`${p}/${e.path} -> ${s}`)
    }
  }
  return {
    version: settled.changed.find((c) => c.plugin === plugin)?.version,
    mentions: [...mentions],
    relinked: settled.changed.filter((c) => c.plugin !== plugin),
    users: yield* toolboxesWith(plugin),
    writes: settled.writes
  }
})

// ---------- toolboxes ----------

export const createToolbox = Effect.fnUntraced(function*(name: string, plugins: ReadonlyArray<string>, description: Option.Option<string>) {
  const store = yield* collectionStore
  if (!NAME_RE.test(name)) return yield* refuse("usage: tbx create <toolbox> --plugins <a,b> [--description <text>]")
  if (yield* store.hasToolbox(name)) return yield* refuse(`toolbox ${name} already exists`)
  if (!plugins.length) return yield* refuse("--plugins is required")
  const known = yield* store.pluginNames
  for (const p of plugins) if (!known.includes(p)) return yield* refuse(`unknown plugin: ${p}`)
  return [{ path: `toolboxes/${name}.json`, data: json({ name, ...(Option.isSome(description) && { description: description.value }), plugins }) }] satisfies Array<Write>
})

export const editToolbox = Effect.fnUntraced(function*(name: string, plugin: string, add: boolean) {
  const store = yield* collectionStore
  const def = yield* store.toolbox(name)
  if (add) {
    if (!(yield* store.pluginNames).includes(plugin)) return yield* refuse(`unknown plugin: ${plugin}`)
    if (def.plugins.includes(plugin)) return yield* refuse(`${name} already contains ${plugin}`)
  } else if (!def.plugins.includes(plugin)) return yield* refuse(`${name} does not contain ${plugin}`)
  const plugins = add ? [...def.plugins, plugin] : def.plugins.filter((p) => p !== plugin)
  return { plugins, writes: [{ path: `toolboxes/${name}.json`, data: json({ ...def, plugins }) }] satisfies Array<Write> }
})
