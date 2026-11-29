// Commands that change a collection: recipes (import, adapt, move, drop) and toolboxes
// (create, add-plugin, remove-plugin).
import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Git, originIs } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { checkCollection } from "../curation/check.ts"
import { adaptPlugin, createToolbox, dropSkills, editToolbox, importParts, moveSkills } from "../curation/edit.ts"
import { catalogStub, copyCollection, defaultInto, detectLicense, ImportRefused, listFiles, probe, sourceIdFor, withStub } from "../curation/import-url.ts"
import { sourceListing } from "../curation/listing.ts"
import { discover } from "../packages/inspect.ts"
import { initCollection } from "../store/init.ts"
import { collectionName, collectionNames } from "../store/names.ts"
import { withSchema } from "../store/schema.ts"
import { applyWrites } from "../curation/settle.ts"
import type { Write } from "../curation/settle.ts"
import { Store } from "../store/store.ts"
import { collectionFor, inCollection, inFlag, json, loadCollection, store, targetCollection, withCollection } from "./shared.ts"

const offline = Flag.Boolean("offline").pipe(Flag.withDescription("Use only the source cache; download nothing"), Flag.withDefault(false))
const description = Flag.String("description").pipe(Flag.withDescription("Description of a plugin this creates"), Flag.optional)

const write = Effect.fnUntraced(function*(writes: ReadonlyArray<Write>) {
  yield* applyWrites((yield* Store).root, writes)
})

const syncHint = (plugin: string, users: ReadonlyArray<string>) =>
  users.length
    ? `Run \`tbx sync\` in projects that use: ${users.join(", ")}.`
    : `No toolbox uses ${plugin} yet: \`tbx create <name> --plugins ${plugin}\` or \`tbx add-plugin <toolbox> ${plugin}\`.`

/** Imports paths of a known source into a plugin, and prints what happened. */
const importInto = Effect.fnUntraced(function*(a: { source: string; paths: ReadonlyArray<string>; into: string; as: Option.Option<string>; description: Option.Option<string>; fetch: boolean; asJson: boolean }) {
  const r = yield* importParts({ source: a.source, paths: a.paths, into: a.into, as: a.as, description: a.description, fetch: a.fetch })
  yield* write(r.writes)
  if (a.asJson) {
    const { writes, ...rest } = r
    yield* Console.log(JSON.stringify({ plugin: a.into, source: a.source, ...rest, written: writes.map((w) => w.path) }, null, 2))
    return
  }
  for (const w of r.warnings) yield* Console.error(`warning: ${w}`)
  yield* Console.log(`${r.created ? "Created" : "Updated"} plugin ${a.into} ${r.version}: imported ${r.locals.join(", ")} from ${a.source} at ${r.head.slice(0, 7)}.`)
  if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
  if (r.dangling.length) yield* Console.log(`Links to skills that are not imported (they stay as they are):\n  ${r.dangling.join("\n  ")}`)
  if (r.leftOut.length) yield* Console.log(`Left out, for one harness only: ${r.leftOut.join(", ")}`)
  if (r.created && r.follows) yield* Console.log(`${a.into} follows ${a.source} ${r.follows}: \`tbx outdated\` lists what is added there, and \`tbx upgrade\` takes it after review.`)
  yield* Console.log(syncHint(a.into, r.users))
})

export const importCommand = Command.make(
  "import",
  {
    target: Argument.String("source-or-url").pipe(Argument.withDescription("A source id, a collection name (such as tbx), or a git URL")),
    paths: Argument.String("upstream-path").pipe(Argument.variadic()),
    into: Flag.String("into").pipe(Flag.withDescription("The plugin that gets the skills (created when new; default: the imported plugin's name, or the source's)"), Flag.optional),
    as: Flag.String("as").pipe(Flag.withDescription("Another name for the one imported skill"), Flag.optional),
    access: Flag.Literals("access", ["public", "premium", "private"]).pipe(Flag.withDescription("For a new source from a URL: who can fetch it (default public)"), Flag.optional),
    in: inFlag,
    description,
    offline,
    json,
    store
  },
  Effect.fn("import")(function*({ target, paths, into, as, access, in: inName, description, offline, json: asJson, store: storeFlag }) {
    const fetch = !offline
    const found = yield* loadCollection(storeFlag).pipe(
      Effect.map((s) => ({ store: Option.some(s), tried: s.root })),
      Effect.catchTag("StoreNotFound", (e) => Effect.succeed({ store: Option.none<Store["Service"]>(), tried: e.tried }))
    )
    const inStore = <A, E, R>(s: Store["Service"], effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(Store, s))
    // A recipe uses its own collection's sources: the plugin goes where the source is.
    const holderOf = Effect.fnUntraced(function*(u: Store["Service"], source: string, plugin: string) {
      const m = yield* inStore(u, collectionFor("source", source))
      const ph = yield* u.memberOf("plugin", plugin)
      if (Option.isSome(ph) && ph.value.root !== m.root) {
        return yield* new ImportRefused({ reason: `plugin ${plugin} is in ${ph.value.root}, source ${source} in ${m.root}: a recipe takes parts from its own collection's sources` })
      }
      return m
    })

    // A known source id: import from it, as before.
    const isUrl = /[/:]/.test(target)
    if (!isUrl && Option.isSome(found.store) && (yield* found.store.value.sources)[target]) {
      const plugin = Option.getOrElse(into, () => target)
      const m = yield* holderOf(found.store.value, target, plugin)
      return yield* inStore(m, importInto({ source: target, paths, into: plugin, as, description, fetch, asJson }))
    }
    let url = target, fromConfig = false
    if (!isUrl) {
      const named = yield* collectionName(target)
      if (Option.isNone(named)) {
        return yield* new ImportRefused({ reason: `unknown source or collection: ${target}. Give a source id from sources.json, a collection name (${(yield* collectionNames).join(", ")}), or a git URL.` })
      }
      url = named.value.url
      fromConfig = named.value.fromConfig
    }
    const p = yield* probe(url, fetch)
    url = p.url
    yield* Console.error(`${target}: ${p.collection ? "a collection" : "a source"} at ${url}, commit ${p.head.slice(0, 7)}${fromConfig ? " (the name is from your config)" : ""}.`)

    if (p.collection) {
      if (Option.isSome(found.store)) {
        return yield* new ImportRefused({ reason: `You already have a collection, at ${found.store.value.root}. To use this one too, follow it: \`tbx collection add ${target}\`. To get an editable copy, import it with --store <new folder>.` })
      }
      if (paths.length) return yield* new ImportRefused({ reason: `${url} is a collection: it is copied whole, without paths` })
      if (!found.tried || found.tried === "no location given") return yield* new ImportRefused({ reason: "no place for the collection: pass --store <folder>, or set HOME" })
      const c = yield* copyCollection(url, p.repo, p.head, found.tried)
      if (asJson) {
        yield* Console.log(JSON.stringify(c, null, 2))
        return
      }
      yield* Console.log(`Copied collection ${c.name} to ${c.dir} (id ${c.id}, ${c.files} files)${c.committed ? ", committed as its own git repository" : "; git could not commit it (set a git identity), so it is not committed yet"}.`)
      yield* Console.log(`It is yours now: nothing follows ${url}. Its catalog notes are the publisher's opinions.`)
      if (c.adapters.length) yield* Console.log(`Not copied: its vendor adapters (${c.adapters.join(", ")}); tbx uses its own.`)
      if (c.servers) yield* Console.log("Its MCP servers wait for your approval before they run: an install names them, and `tbx mcp approve` approves one.")
      const problems = yield* checkCollection().pipe(Effect.provide(Store.layer(Option.some(c.dir))), Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly severity: string }>))
      const errs = problems.filter((x) => x.severity === "error")
      yield* Console.log(errs.length ? `tbx check found ${errs.length} problem(s): run \`tbx check\`.` : "tbx check: no problems.")
      yield* Console.log(["Next:", ...c.premium.map((s) => `  tbx source token ${s}    (premium; without a token its parts are left out)`), "  tbx list", "  tbx use <toolbox>    (in a project)"].join("\n"))
      return
    }

    // A source: list it, or add it and import the paths.
    const files = yield* listFiles(p.repo, p.head)
    const label = Option.isSome(found.store) ? sourceIdFor(url, yield* found.store.value.sources) : sourceIdFor(url, {})
    if (typeof label === "string") return yield* new ImportRefused({ reason: label })
    if (!paths.length) {
      for (const l of sourceListing({ label: label.id, head: p.head, files, importAs: target })) yield* Console.log(l)
      return
    }
    let s: Store["Service"]
    if (Option.isSome(found.store)) {
      // An existing source keeps its collection; a new one goes where --in says, else to the first one the user edits.
      const u = found.store.value
      const plugin = Option.getOrElse(into, () => defaultInto(label.id, paths, files))
      if (label.known) s = yield* holderOf(u, label.id, plugin)
      else {
        // A new source goes where the plugin it feeds is; --in must agree with that.
        const owner = yield* u.memberOf("plugin", plugin)
        if (Option.isSome(owner)) {
          if (Option.isSome(inName)) {
            const named = yield* inStore(u, targetCollection(inName))
            if (named.root !== owner.value.root) return yield* new ImportRefused({ reason: `plugin ${plugin} is in ${owner.value.root}, not in ${named.root}: import into it there (leave out --in), or name a new plugin` })
          }
          s = yield* inStore(u, collectionFor("plugin", plugin))
        } else s = yield* inStore(u, targetCollection(inName))
      }
    } else {
      if (!found.tried || found.tried === "no location given") return yield* new ImportRefused({ reason: "no place for a new collection: pass --store <folder>, or set HOME" })
      yield* initCollection(found.tried, "Toolboxes")
      yield* Console.log(`Created a collection at ${found.tried}.`)
      s = yield* loadCollection(Option.some(found.tried))
    }
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!label.known) {
      const license = yield* detectLicense(p.repo, p.head, files)
      const catalogFile = path.join(s.root, "CATALOG.md")
      if (yield* fs.exists(catalogFile)) {
        const catalog = yield* fs.readFileString(catalogFile)
        if (!catalog.includes(`- **id:** \`${label.id}\``)) {
          const d = discover(files)
          const stub = catalogStub({ id: label.id, url, head: p.head, license, found: `${d.plugins.filter((x) => x.skills.length).length} plugin(s), ${d.skills.length + d.plugins.reduce((n, x) => n + x.skills.length, 0)} skills`, date: new Date().toISOString().slice(0, 10) })
          yield* fs.writeFileString(catalogFile, withStub(catalog, stub))
          yield* Console.log(`CATALOG.md: added ${label.id} as pending review; review it there and set its verdict.`)
        }
      }
      const sources = { ...(yield* s.sources) }
      sources[label.id] = { url, ...(Option.isSome(license) && { license: license.value.license }), ...(Option.isSome(access) && access.value !== "public" && { access: access.value }) }
      yield* inStore(s, write([{ path: "sources.json", data: `${JSON.stringify(withSchema("sources", { sources }), null, 2)}\n` }]))
      // The probe is this source's cache now.
      const cache = path.join(path.dirname(p.repo), `${label.id}.git`)
      if ((yield* fs.exists(cache)) && !(yield* originIs(cache, url).pipe(Effect.orElseSucceed(() => false)))) yield* fs.remove(cache, { recursive: true })
      if (!(yield* fs.exists(cache))) yield* fs.rename(p.repo, cache)
      yield* Console.log(`Added source ${label.id} (${Option.match(license, { onNone: () => "license unknown: nothing recorded", onSome: (l) => `${l.license}, from ${l.from}` })}${Option.isSome(access) ? `, ${access.value}` : ""}).`)
    }
    const plugin = Option.getOrElse(into, () => defaultInto(label.id, paths, files))
    yield* inStore(s, importInto({ source: label.id, paths, into: plugin, as, description, fetch, asJson }))
  }, (effect) => effect.pipe(Effect.provide(Git.layer), Effect.provide(Secrets.layer)))
).pipe(Command.withDescription("Import from a source: skills or a plugin of a known source, a git repository by URL (added as a source), or a whole collection by name or URL when you have none"))

export const adaptCommand = Command.make(
  "adapt",
  { plugin: Argument.String("plugin"), offline, store },
  Effect.fn("adapt")(function*({ plugin, offline }) {
    const m = yield* collectionFor("plugin", plugin)
    const r = yield* inCollection(m)(adaptPlugin(plugin, !offline))
    yield* applyWrites(m.root, r.writes)
    if (!r.parts.length) {
      yield* Console.log(`${plugin}: nothing to adjust.`)
      return
    }
    for (const p of r.parts) yield* Console.log(`${p.slice(p.lastIndexOf("/") + 1)}: adjusted`)
    yield* Console.log(`${plugin} is now ${r.version}.`)
    if (r.users.length) yield* Console.log(syncHint(plugin, r.users))
  }, withCollection)
).pipe(Command.withDescription("Apply a hand-edited recipe (names, descriptions): rebuild the plugin and record its new contents"))

export const moveCommand = Command.make(
  "move",
  {
    plugin: Argument.String("plugin"),
    skills: Argument.String("skill").pipe(Argument.variadic()),
    into: Flag.String("into").pipe(Flag.withDescription("The plugin that gets the skills (created when new)")),
    description,
    offline,
    store
  },
  Effect.fn("move")(function*({ plugin, skills, into, description, offline }) {
    const m = yield* collectionFor("plugin", plugin)
    const target = yield* (yield* Store).memberOf("plugin", into)
    if (Option.isSome(target) && target.value.root !== m.root) return yield* new ImportRefused({ reason: `${into} is in ${target.value.root}, ${plugin} in ${m.root}: skills move only within one collection` })
    const r = yield* inCollection(m)(moveSkills(plugin, skills, into, description, !offline))
    // An emptied plugin is removed, with its entries in this collection's toolboxes; another collection's toolbox would be left pointing at nothing.
    if (r.emptied) {
      const users: Array<string> = []
      for (const other of (yield* Store).members.filter((x) => x.root !== m.root)) {
        for (const t of yield* other.toolboxNames) if ((yield* other.toolbox(t)).plugins.includes(plugin)) users.push(`${t} (${other.root})`)
      }
      if (users.length) return yield* new ImportRefused({ reason: `moving every skill out removes ${plugin}, which toolboxes in another collection use: ${users.join(", ")}. Remove it from them first (\`tbx remove-plugin\`); nothing was changed.` })
    }
    yield* applyWrites(m.root, r.writes)
    yield* Console.log(`${into} ${r.created ? "0.1.0 (new)" : r.version(into)}: moved in ${skills.join(", ")}.`)
    yield* Console.log(r.emptied ? `${plugin} is empty and was removed.` : `${plugin} ${r.version(plugin)}: ${r.left} skills left.`)
    for (const l of r.toolboxLines) yield* Console.log(l)
    if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
  }, withCollection)
).pipe(Command.withDescription("Move skills to another plugin, with their recipe entries; toolboxes keep every skill"))

export const dropCommand = Command.make(
  "drop",
  { plugin: Argument.String("plugin"), skills: Argument.String("skill").pipe(Argument.variadic()), offline, store },
  Effect.fn("drop")(function*({ plugin, skills, offline }) {
    const m = yield* collectionFor("plugin", plugin)
    const r = yield* inCollection(m)(dropSkills(plugin, skills, !offline))
    yield* applyWrites(m.root, r.writes)
    yield* Console.log(`${plugin} ${r.version}: removed ${skills.join(", ")}.`)
    if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
    if (r.mentions.length) yield* Console.log(`Still mentioned (links or names; they stay as they are):\n  ${r.mentions.join("\n  ")}`)
    if (r.users.length) yield* Console.log(syncHint(plugin, r.users))
  }, withCollection)
).pipe(Command.withDescription("Remove skills from a plugin's recipe"))

export const createCommand = Command.make(
  "create",
  {
    name: Argument.String("toolbox"),
    plugins: Flag.String("plugins").pipe(Flag.withDescription("Plugins, comma-separated")),
    description: Flag.String("description").pipe(Flag.withDescription("What the toolbox is for"), Flag.optional),
    in: inFlag,
    store
  },
  Effect.fn("create")(function*({ name, plugins, description, in: inName }) {
    // Plugins may come from any listed collection; the toolbox goes into one.
    const writes = yield* createToolbox(name, plugins.split(",").map((p) => p.trim()).filter(Boolean), description)
    const m = yield* targetCollection(inName)
    yield* applyWrites(m.root, writes)
    yield* Console.log(`Created toolboxes/${name}.json${(yield* Store).members.length > 1 ? ` in ${m.root}` : ""}`)
  }, withCollection)
).pipe(Command.withDescription("Create a toolbox: a named list of plugins"))

const editCommand = (add: boolean) =>
  Command.make(
    add ? "add-plugin" : "remove-plugin",
    { name: Argument.String("toolbox"), plugin: Argument.String("plugin"), store },
    Effect.fn(add ? "add-plugin" : "remove-plugin")(function*({ name, plugin }) {
      const m = yield* collectionFor("toolbox", name)
      const r = yield* editToolbox(name, plugin, add)
      yield* applyWrites(m.root, r.writes)
      yield* Console.log(`${name}: ${r.plugins.join(", ")}\nRun \`tbx sync\` in each project that uses ${name}.`)
    }, withCollection)
  ).pipe(Command.withDescription(add ? "Add a plugin to a toolbox" : "Remove a plugin from a toolbox"))

export const addPluginCommand = editCommand(true)
export const removePluginCommand = editCommand(false)
