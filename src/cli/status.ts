import { Console, Effect } from "effect"
import { Command } from "effect/cli"
import { readProjectFiles } from "../installation/project-files.ts"
import { statusData, statusLines } from "../installation/status.ts"
import { json, project } from "./shared.ts"


export const status = Command.make(
  "status",
  {
    project,
    json
  },
  Effect.fn("status")(function*({ project, json }) {
    const files = yield* readProjectFiles(project)
    if (json) yield* Console.log(JSON.stringify(statusData(files), null, 2))
    else for (const line of statusLines(files)) yield* Console.log(line)
  })
).pipe(Command.withDescription("Show the toolboxes and MCP servers installed in a project"))
