// Commands that change a collection: recipes (import, adapt, move, drop) and toolboxes
// (create, add-plugin, remove-plugin).
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { checkCollection } from "../curation/check.ts"
import { adaptPlugin, createToolbox, dropSkills, EditRefused, editToolbox, importParts, moveSkills } from "../curation/edit.ts"
import { copyCollection, defaultInto, ImportRefused, listFiles, probe, sourceIdFor } from "../curation/import-url.ts"
import { sourceListing } from "../curation/listing.ts"
import { affectedSelections } from "../curation/selection-edits.ts"
import { collectionName, collectionNames } from "../store/names.ts"
import { toolboxPluginName } from "../store/schema.ts"
import { applyWrites } from "../curation/settle.ts"
import { Store } from "../store/store.ts"
import { collectionFor, inCollection, inFlag, json, loadCollection, store, targetCollection, withCollection } from "./shared.ts"

const offline = Flag.Boolean("offline").pipe(Flag.withDescription("Use only the source cache; download nothing"), Flag.withDefault(false))
const description = Flag.String("description").pipe(Flag.withDescription("Description of a plugin this creates"), Flag.optional)

const writeRecipes = Effect.fnUntraced(function*(
  collections: Store["Service"], member: Store["Service"],
  staged: Pick<Effect.Success<ReturnType<typeof importParts>>, "writes" | "folders">,
  move?: { readonly from: string; readonly into: string }
) {
  const problems = yield* affectedSelections(collections, member, staged.writes, staged.folders, move)
  if (problems.length) return yield* new EditRefused({ reason: `nothing changed: these selections would be affected\n  ${problems.join("\n  ")}` })
  yield* applyWrites(member.root, staged.writes)
})

const syncHint = (plugin: string, users: ReadonlyArray<string>) =>
  users.length
    ? `Run \`tbx sync\` in projects that use: ${users.join(", ")}.`
    : `No toolbox uses ${plugin} yet: \`tbx create <name> --plugins ${plugin}\` or \`tbx add-plugin <toolbox> ${plugin}\`.`

/** Imports paths of a known source into a plugin, and prints what happened. */
const importInto = Effect.fnUntraced(function*(collections: Store["Service"], a: { source: string; paths: ReadonlyArray<string>; into: string; as: Option.Option<string>; description: Option.Option<string>; fetch: boolean; asJson: boolean }) {
  const r = yield* importParts({ source: a.source, paths: a.paths, into: a.into, as: a.as, description: a.description, fetch: a.fetch })
  yield* writeRecipes(collections, yield* Store, r)
  if (a.asJson) {
    const { writes, folders: _, ...rest } = r
    yield* Console.log(JSON.stringify({ plugin: a.into, source: a.source, ...rest, written: writes.map((w) => w.path) }, null, 2))
    return
  }
  for (const w of r.warnings) yield* Console.error(`warning: ${w}`)
  yield* Console.log(`${r.created ? "Created" : "Updated"} plugin ${a.into} ${r.version}: imported ${r.locals.join(", ")} from ${a.source} at ${r.head.slice(0, 7)}.`)
  if (r.behind) yield* Console.log(`Taken at the approved commit, not the newest: \`tbx outdated\` shows ${a.into} behind upstream.`)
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
    access: Flag.Literals("access", ["public", "premium", "private"]).pipe(Flag.withDescription("For a source not in the catalog yet: who can fetch it, for the `tbx catalog add` the refusal suggests"), Flag.optional),
    description,
    offline,
    json,
    store
  },
  Effect.fn("import")(function*({ target, paths, into, as, access, description, offline, json: asJson, store: storeFlag }) {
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
      return yield* inStore(m, importInto(found.store.value, { source: target, paths, into: plugin, as, description, fetch, asJson }))
    }
    let url = target, fromConfig = false
    if (!isUrl) {
      for (const m of Option.isSome(found.store) ? found.store.value.members : []) {
        if ((yield* m.catalog).entries.get(target)?.entry.decision?.state === "deny") return yield* new ImportRefused({ reason: `${target} cannot be imported: denied in the catalog of ${m.root}` })
      }
      const named = yield* collectionName(target)
      if (Option.isNone(named)) {
        return yield* new ImportRefused({ reason: `unknown source or collection: ${target}. Give a source id (a catalog entry), a collection name (${(yield* collectionNames).join(", ")}), or a git URL.` })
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
      yield* Console.log(`It is yours now: nothing follows ${url}. Its catalog is the publisher's judgment: every decision is pending until you make it (\`tbx catalog --decision pending\` lists them; \`tbx catalog allow <id> --publisher --all\` accepts the publisher's approvals of an entry).`)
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
    // No import before review: a source that is not in the catalog is listed and reviewed first.
    if (!label.known || Option.isNone(found.store)) {
      return yield* new ImportRefused({
        reason: [
          `nothing imported: ${url} is not in your catalog. List it, review it, then approve what you take:`,
          `  tbx catalog add ${url} --category <slug>${Option.isSome(access) && access.value !== "public" ? ` --access ${access.value}` : ""}`,
          `  (read the parts; write catalog/${label.id}/review.md)`,
          `  tbx catalog reviewed ${label.id} ${paths.join(" ")}`,
          `  tbx catalog allow ${label.id} ${paths.join(" ")}`,
          `  tbx import ${label.id} ${paths.join(" ")}`
        ].join("\n")
      })
    }
    const u = found.store.value
    const s = yield* holderOf(u, label.id, Option.getOrElse(into, () => defaultInto(label.id, paths, files)))
    const plugin = Option.getOrElse(into, () => defaultInto(label.id, paths, files))
    yield* inStore(s, importInto(u, { source: label.id, paths, into: plugin, as, description, fetch, asJson }))
  }, (effect) => effect.pipe(Effect.provide(Git.layer), Effect.provide(Secrets.layer)))
).pipe(Command.withDescription("Import approved parts of a cataloged source (by id or URL), or copy a whole collection by name or URL when you have none"))

export const adaptCommand = Command.make(
  "adapt",
  { plugin: Argument.String("plugin"), offline, store },
  Effect.fn("adapt")(function*({ plugin, offline }) {
    const m = yield* collectionFor("plugin", plugin)
    const r = yield* inCollection(m)(adaptPlugin(plugin, !offline))
    yield* writeRecipes(yield* Store, m, r)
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
    const u = yield* Store
    const issues = yield* affectedSelections(u, m, r.writes, r.folders, { from: plugin, into })
    // An emptied plugin is removed, with its entries in this collection's toolboxes; another collection's toolbox would be left pointing at nothing.
    if (r.emptied) {
      const users: Array<string> = []
      for (const other of u.members.filter((x) => x.root !== m.root)) {
        for (const t of yield* other.toolboxNames) if ((yield* other.toolbox(t)).plugins.some((p) => toolboxPluginName(p) === plugin)) users.push(`${t} (${other.root})`)
      }
      if (users.length) issues.push(`moving every skill out removes ${plugin}, which toolboxes in another collection use: ${users.join(", ")}. Remove it from them first (\`tbx remove-plugin\`); nothing was changed.`)
    }
    if (issues.length) return yield* new EditRefused({ reason: issues.join("\n") })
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
    yield* writeRecipes(yield* Store, m, r)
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
