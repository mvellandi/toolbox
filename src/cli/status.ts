import fs from "node:fs"
import { Console, Effect } from "effect"
import { stateDir } from "../acquisition/approvals.ts"
import { inspectJournal } from "../installation/journal.ts"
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
    const found = inspectJournal(yield* stateDir, fs.realpathSync(files.project))
    if (found && !found.running) yield* Console.error("note: an interrupted tbx run left a journal here; the next tbx command that writes finishes or undoes it (`tbx recover` shows it)")
    if (json) yield* Console.log(JSON.stringify(statusData(files), null, 2))
    else for (const line of statusLines(files)) yield* Console.log(line)
  })
).pipe(Command.withDescription("Show the toolboxes and MCP servers installed in a project"))
