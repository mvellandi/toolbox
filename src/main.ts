import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { Command } from "effect/cli"
import { agentSkill } from "./cli/agent-skill.ts"
import { build } from "./cli/build.ts"
import { catalog } from "./cli/catalog.ts"
import { check } from "./cli/check.ts"
import { doctor } from "./cli/doctor.ts"
import { draft } from "./cli/draft.ts"
import { clear, mcp, recoverCommand, sync, trust, use, worktreeCreated } from "./cli/install.ts"
import { collection } from "./cli/collection.ts"
import { list } from "./cli/list.ts"
import { outdated } from "./cli/outdated.ts"
import { adaptCommand, addPluginCommand, createCommand, dropCommand, importCommand, moveCommand, removePluginCommand } from "./cli/recipes.ts"
import { report } from "./cli/report.ts"
import { reviewer } from "./cli/reviewer.ts"
import { skills } from "./cli/skills.ts"
import { source } from "./cli/source.ts"
import { status } from "./cli/status.ts"
import { update, upgrade } from "./cli/upgrade.ts"
import { verify } from "./cli/verify.ts"

declare const TBX_VERSION: string

const tbx = Command.make("tbx").pipe(
  Command.withDescription("Install curated toolboxes of agent skills and MCP servers into projects. No collection yet? `tbx import tbx` copies a curated one; `tbx collection init` starts an empty one."),
  Command.withSubcommands([
    adaptCommand,
    addPluginCommand,
    agentSkill,
    build,
    catalog,
    clear,
    collection,
    createCommand,
    check,
    doctor,
    draft,
    dropCommand,
    importCommand,
    list,
    mcp,
    moveCommand,
    outdated,
    recoverCommand,
    removePluginCommand,
    report,
    reviewer,
    skills,
    source,
    status,
    sync,
    trust,
    update,
    upgrade,
    use,
    verify,
    worktreeCreated
  ])
)

tbx.pipe(
  Command.run({ version: typeof TBX_VERSION === "string" ? TBX_VERSION : "dev" }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
