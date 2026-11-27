import { Console, Effect } from "effect"
import { Command, Flag } from "effect/cli"
import { readProjectFiles } from "../installation/project-files.ts"
import { statusData, statusLines } from "../installation/status.ts"

export const project = Flag.String("project").pipe(
  Flag.withDescription("Project folder (default: the current folder)"),
  Flag.withDefault(".")
)

export const status = Command.make(
  "status",
  {
    project,
    json: Flag.Boolean("json").pipe(Flag.withDescription("Print the state as JSON"), Flag.withDefault(false))
  },
  Effect.fn("status")(function*({ project, json }) {
    const files = yield* readProjectFiles(project)
    if (json) yield* Console.log(JSON.stringify(statusData(files), null, 2))
    else for (const line of statusLines(files)) yield* Console.log(line)
  })
).pipe(Command.withDescription("Show the toolboxes and MCP servers installed in a project"))
