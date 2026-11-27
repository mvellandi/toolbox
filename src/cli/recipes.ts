// Commands that change a collection: recipes (import, adapt, move, drop) and toolboxes
// (create, add-plugin, remove-plugin). They refuse a legacy store.
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { adaptPlugin, createToolbox, dropSkills, editToolbox, importParts, moveSkills } from "../curation/edit.ts"
import { applyWrites } from "../curation/settle.ts"
import type { Write } from "../curation/settle.ts"
import { Store } from "../store/store.ts"
import { store } from "./shared.ts"

const offline = Flag.Boolean("offline").pipe(Flag.withDescription("Use only the source cache; download nothing"), Flag.withDefault(false))
const description = Flag.String("description").pipe(Flag.withDescription("Description of a plugin this creates"), Flag.optional)
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, s: Option.Option<string>) => effect.pipe(Effect.provide(Store.layer(s)), Effect.provide(Git.layer), Effect.provide(Secrets.layer))

const write = Effect.fnUntraced(function*(writes: ReadonlyArray<Write>) {
  yield* applyWrites((yield* Store).root, writes)
})

const syncHint = (plugin: string, users: ReadonlyArray<string>) =>
  users.length
    ? `Run \`tbx sync\` in projects that use: ${users.join(", ")}.`
    : `No toolbox uses ${plugin} yet: \`tbx create <name> --plugins ${plugin}\` or \`tbx add-plugin <toolbox> ${plugin}\`.`

export const importCommand = Command.make(
  "import",
  {
    source: Argument.String("source"),
    paths: Argument.String("upstream-path").pipe(Argument.variadic()),
    into: Flag.String("into").pipe(Flag.withDescription("The plugin that gets the skills (created when new)")),
    as: Flag.String("as").pipe(Flag.withDescription("Another name for the one imported skill"), Flag.optional),
    description,
    offline,
    store
  },
  Effect.fn("import")(function*({ source, paths, into, as, description, offline }) {
    const r = yield* importParts({ source, paths, into, as, description, fetch: !offline })
    yield* write(r.writes)
    for (const w of r.warnings) yield* Console.error(`warning: ${w}`)
    yield* Console.log(`${r.created ? "Created" : "Updated"} plugin ${into} ${r.version}: imported ${r.locals.join(", ")} from ${source} at ${r.head.slice(0, 7)}.`)
    if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
    if (r.dangling.length) yield* Console.log(`Links to skills that are not imported (they stay as they are):\n  ${r.dangling.join("\n  ")}`)
    if (r.leftOut.length) yield* Console.log(`Left out, for one harness only: ${r.leftOut.join(", ")}`)
    if (r.created && r.follows) yield* Console.log(`${into} follows ${source} ${r.follows}: \`tbx outdated\` lists what is added there, and \`tbx upgrade\` takes it after review.`)
    yield* Console.log(syncHint(into, r.users))
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Import skill folders, or a whole plugin folder, from a source into a plugin's recipe"))

export const adaptCommand = Command.make(
  "adapt",
  { plugin: Argument.String("plugin"), offline, store },
  Effect.fn("adapt")(function*({ plugin, offline }) {
    const r = yield* adaptPlugin(plugin, !offline)
    yield* write(r.writes)
    if (!r.parts.length) {
      yield* Console.log(`${plugin}: nothing to adjust.`)
      return
    }
    for (const p of r.parts) yield* Console.log(`${p.slice(p.lastIndexOf("/") + 1)}: adjusted`)
    yield* Console.log(`${plugin} is now ${r.version}.`)
    if (r.users.length) yield* Console.log(syncHint(plugin, r.users))
  }, (effect, { store }) => provide(effect, store))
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
    const r = yield* moveSkills(plugin, skills, into, description, !offline)
    yield* write(r.writes)
    yield* Console.log(`${into} ${r.created ? "0.1.0 (new)" : r.version(into)}: moved in ${skills.join(", ")}.`)
    yield* Console.log(r.emptied ? `${plugin} is empty and was removed.` : `${plugin} ${r.version(plugin)}: ${r.left} skills left.`)
    for (const l of r.toolboxLines) yield* Console.log(l)
    if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Move skills to another plugin, with their recipe entries; toolboxes keep every skill"))

export const dropCommand = Command.make(
  "drop",
  { plugin: Argument.String("plugin"), skills: Argument.String("skill").pipe(Argument.variadic()), offline, store },
  Effect.fn("drop")(function*({ plugin, skills, offline }) {
    const r = yield* dropSkills(plugin, skills, !offline)
    yield* write(r.writes)
    yield* Console.log(`${plugin} ${r.version}: removed ${skills.join(", ")}.`)
    if (r.relinked.length) yield* Console.log(`Links updated in: ${r.relinked.map((c) => `${c.plugin} ${c.version}`).join(", ")}`)
    if (r.mentions.length) yield* Console.log(`Still mentioned (links or names; they stay as they are):\n  ${r.mentions.join("\n  ")}`)
    if (r.users.length) yield* Console.log(syncHint(plugin, r.users))
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Remove skills from a plugin's recipe"))

export const createCommand = Command.make(
  "create",
  {
    name: Argument.String("toolbox"),
    plugins: Flag.String("plugins").pipe(Flag.withDescription("Plugins, comma-separated")),
    description: Flag.String("description").pipe(Flag.withDescription("What the toolbox is for"), Flag.optional),
    store
  },
  Effect.fn("create")(function*({ name, plugins, description }) {
    const writes = yield* createToolbox(name, plugins.split(",").map((p) => p.trim()).filter(Boolean), description)
    yield* write(writes)
    yield* Console.log(`Created toolboxes/${name}.json`)
  }, (effect, { store }) => provide(effect, store))
).pipe(Command.withDescription("Create a toolbox: a named list of plugins"))

const editCommand = (add: boolean) =>
  Command.make(
    add ? "add-plugin" : "remove-plugin",
    { name: Argument.String("toolbox"), plugin: Argument.String("plugin"), store },
    Effect.fn(add ? "add-plugin" : "remove-plugin")(function*({ name, plugin }) {
      const r = yield* editToolbox(name, plugin, add)
      yield* write(r.writes)
      yield* Console.log(`${name}: ${r.plugins.join(", ")}\nRun \`tbx sync\` in each project that uses ${name}.`)
    }, (effect, { store }) => provide(effect, store))
  ).pipe(Command.withDescription(add ? "Add a plugin to a toolbox" : "Remove a plugin from a toolbox"))

export const addPluginCommand = editCommand(true)
export const removePluginCommand = editCommand(false)
