// `tbx agent-skill install | remove`: one user-level skill, outside every toolbox, so that a
// session in any project can report the project's toolbox state. A copy (an npm upgrade may
// move the package), in ~/.agents/skills (Codex, Kimi Code, Pi) and ~/.claude/skills.
import fs from "node:fs"
import path from "node:path"
import { Config, Console, Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { stateDir } from "../acquisition/approvals.ts"
import { onPath } from "../harness/detect.ts"
import type { Op } from "../installation/journal.ts"
import { applyOps } from "../installation/journal.ts"
import { PlanRefused } from "../installation/plan.ts"
import { frontmatter } from "../store/frontmatter.ts"

export const AGENT_SKILL = "toolbox"

export const AGENT_SKILL_TEXT = `---
name: toolbox
description: Show the toolbox state of the current project, meaning which toolboxes, plugins, skills and MCP servers the \`tbx\` command installed. Use when the user asks which toolboxes are active, or before changing toolboxes, so that the previous state is on record in the conversation.
---

# Toolbox state

\`tbx\` is a command on \`PATH\` that installs named toolboxes of agent skills and MCP servers into a project. This skill puts the current project's state into the conversation, so that the user can see it now and find it again later.

## Report the state

1. Run \`tbx status --json\` in the project root: the folder with \`.agents/toolbox.json\`, usually the working directory.
2. Print this block, filled in from the JSON, and nothing more unless the user asks:

   \`\`\`
   Toolbox state: <project folder name>, <local date and time>
   - Toolboxes: <installed.toolboxes, or "none">
   - Project MCP servers: <projectServers ids, or "none">
   - Plugins: <name@version for each of installed.plugins>
   - Pin: <"matches the install", or "differs: the pin names <pin.toolboxes>; run \`tbx sync\`">
   \`\`\`

3. If the command is missing or fails, say so and show its error. Do not work out the state from files.

## What the state means for this session

The state is the project's state now. A session keeps the skills and MCP servers it started with. If the toolboxes changed after this session started, it still has the old ones; a new, resumed or forked session gets the new ones. Say this when the user is about to change toolboxes.

This skill only reports. The user changes toolboxes with \`tbx use <toolbox>...\`.
`

const places = (home: string) => [path.join(home, ".agents", "skills", AGENT_SKILL), path.join(home, ".claude", "skills", AGENT_SKILL)]

/** Only a link, or a folder whose SKILL.md is this skill, is replaced or removed. */
const ours = (p: string) => {
  let st: fs.Stats
  try {
    st = fs.lstatSync(p)
  } catch {
    return "absent" as const
  }
  if (st.isSymbolicLink()) return "ours" as const
  const md = path.join(p, "SKILL.md")
  return st.isDirectory() && fs.existsSync(md) && frontmatter(fs.readFileSync(md, "utf8")).name === AGENT_SKILL ? "ours" as const : "foreign" as const
}

export const agentSkill = Command.make(
  "agent-skill",
  { action: Argument.ChoiceWithValue("action", [["install", "install"], ["remove", "remove"]] as const) },
  Effect.fn("agent-skill")(function*({ action }) {
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
    const targets = places(home)
    const foreign = targets.filter((p) => ours(p) === "foreign")
    if (foreign.length) return yield* new PlanRefused({ reason: `${foreign.join(", ")} exists and is not the ${AGENT_SKILL} skill; move it away first` })
    const ops: Array<Op> = targets.map((p) => ({
      kind: "put",
      path: p,
      label: p,
      content: action === "install" ? { kind: "tree", folder: [{ path: "SKILL.md", mode: "file", data: new TextEncoder().encode(AGENT_SKILL_TEXT) }] } : { kind: "absent" }
    }))
    const applied = yield* applyOps(yield* stateDir, home, ops)
    if (action === "install") {
      yield* Console.log(applied.changed.length ? `Installed the \`${AGENT_SKILL}\` skill for Claude Code, Codex, Kimi Code and Pi (user level):\n  ${targets.join("\n  ")}` : `The \`${AGENT_SKILL}\` skill is installed and current.`)
      yield* Console.log("Sessions that started before do not have it.")
      // Agents run tbx in non-interactive shells, where an alias does not exist.
      if (!onPath("tbx")) yield* Console.log("warning: `tbx` is not on PATH, so agents cannot run it; install the package globally (npm install -g @mvellandi/toolbox) or link dist/tbx.mjs into a folder on PATH.")
    } else yield* Console.log(applied.changed.length ? `Removed:\n  ${applied.changed.join("\n  ")}` : `The \`${AGENT_SKILL}\` skill is not installed.`)
  })
).pipe(Command.withDescription("Install or remove the user-level `toolbox` skill, which reports a project's toolbox state"))
