import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import type { Contents } from "../curation/contents.ts"
import { readToolboxContents } from "../curation/contents.ts"
import { NoPin } from "../installation/errors.ts"
import { toolboxList } from "../installation/pin.ts"
import { readProjectFiles } from "../installation/project-files.ts"
import { Store } from "../store/store.ts"
import { UnknownToolbox } from "../store/errors.ts"
import { json, project, store, withCollection } from "./shared.ts"

const toolbox = Flag.String("toolbox").pipe(
  Flag.withDescription("Toolboxes from the collection, comma-separated, instead of the project's pin"),
  Flag.optional
)

const print = (c: Contents, fromStore: boolean) =>
  Effect.gen(function*() {
    const count = c.plugins.reduce((n, p) => n + p.skills.length, 0)
    const width = Math.min(34, Math.max(0, ...c.plugins.flatMap((p) => p.skills.map((s) => s.name.length + (s.userOnly ? 11 : 0)))) + 2)
    const label = c.toolboxes.join(" + ") || "(none)"
    yield* Console.log(`Toolbox${c.toolboxes.length > 1 ? "es" : ""} ${label}${fromStore ? " (store)" : ""}: ${c.plugins.length} plugins, ${count} skills, ${c.mcp.length} MCP servers`)
    yield* Console.log("Call a skill by name: Claude /<skill> or /<plugin>:<skill> · Codex $<skill> · Kimi /skill:<skill>")
    for (const p of c.plugins) {
      yield* Console.log(`\n${p.name}${"summary" in p && p.summary ? `  ${p.summary}` : ""}`)
      for (const s of p.skills) yield* Console.log(`  ${(s.name + (s.userOnly ? " (you start)" : "")).padEnd(width)}${s.summary}`)
    }
    if (c.mcp.length) {
      yield* Console.log("\nMCP servers")
      for (const m of c.mcp) yield* Console.log(`  ${m.name.padEnd(width)}${m.from}`)
    }
    for (const o of c.overlaps ?? []) yield* Console.log(`${o.plugin}/${o.to}: ${o.toolbox} leaves it out; ${o.by.join(" + ")} includes it.`)
    yield* Console.log("\nYour harness may also provide other skills and MCP servers; they are not part of this toolbox.")
  })

export const skills = Command.make(
  "skills",
  { project, toolbox, json, store },
  Effect.fn("skills")(function*({ project, toolbox, json }) {
    const s = yield* Store
    let c: Contents
    if (Option.isSome(toolbox)) {
      const names = toolbox.value.split(",").map((x) => x.trim()).filter(Boolean)
      for (const n of names) if (!(yield* s.hasToolbox(n))) return yield* new UnknownToolbox({ name: n })
      c = yield* readToolboxContents(names)
    } else {
      const files = yield* readProjectFiles(project)
      if (Option.isNone(files.pin)) return yield* new NoPin({ project: files.project })
      const names = toolboxList(files.pin.value)
      c = yield* readToolboxContents(names, files.pin.value.mcp ?? [])
    }
    if (json) yield* Console.log(JSON.stringify(c, null, 2))
    else yield* print(c, Option.isSome(toolbox))
  }, withCollection)
).pipe(Command.withDescription("Plugins, skills with one-line summaries, and MCP servers of a project's toolboxes or of named ones"))
