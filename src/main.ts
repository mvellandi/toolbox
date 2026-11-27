import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { build } from "./cli/build.ts"
import { catalog } from "./cli/catalog.ts"
import { collection } from "./cli/collection.ts"
import { list } from "./cli/list.ts"
import { outdated } from "./cli/outdated.ts"
import { skills } from "./cli/skills.ts"
import { status } from "./cli/status.ts"

declare const TBX_VERSION: string

const tbx = Command.make("tbx").pipe(
  Command.withDescription("Install curated toolboxes of agent skills and MCP servers into projects"),
  Command.withSubcommands([build, catalog, collection, list, outdated, skills, status])
)

tbx.pipe(
  Command.run({ version: typeof TBX_VERSION === "string" ? TBX_VERSION : "dev" }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
