// `tbx agent-skill install | remove [name...]`: user-level skills, outside every toolbox. `toolbox`
// lets a session in any project report the project's toolbox state; `toolbox-curate` lets an agent
// organize the user's collections (docs/design/curation-skill.md). Copies (an npm upgrade may move
// the package), in ~/.agents/skills (Codex, Kimi Code, Pi) and ~/.claude/skills.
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
import toolboxSkill from "../../agent-skills/toolbox/SKILL.md"
import curateSkill from "../../agent-skills/toolbox-curate/SKILL.md"

/** The user-level skills tbx installs, outside every toolbox (texts in agent-skills/, embedded in the bundle). */
export const AGENT_SKILLS: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
  { name: "toolbox", text: toolboxSkill },
  { name: "toolbox-curate", text: curateSkill }
]

const places = (home: string, name: string) => [path.join(home, ".agents", "skills", name), path.join(home, ".claude", "skills", name)]

/** Only a link, or a folder whose SKILL.md is this skill, is replaced or removed. */
const ours = (p: string, name: string) => {
  let st: fs.Stats
  try {
    st = fs.lstatSync(p)
  } catch {
    return "absent" as const
  }
  if (st.isSymbolicLink()) return "ours" as const
  const md = path.join(p, "SKILL.md")
  return st.isDirectory() && fs.existsSync(md) && frontmatter(fs.readFileSync(md, "utf8")).name === name ? "ours" as const : "foreign" as const
}

const names = AGENT_SKILLS.map((s) => s.name)

export const agentSkill = Command.make(
  "agent-skill",
  {
    action: Argument.ChoiceWithValue("action", [["install", "install"], ["remove", "remove"]] as const),
    which: Argument.String("name").pipe(Argument.withDescription(`Only these skills: ${names.join(", ")} (default: all)`), Argument.variadic())
  },
  Effect.fn("agent-skill")(function*({ action, which }) {
    const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
    const unknown = which.filter((n) => !names.includes(n))
    if (unknown.length) return yield* new PlanRefused({ reason: `no such skill: ${unknown.join(", ")}; tbx has ${names.join(", ")}` })
    const chosen = AGENT_SKILLS.filter((s) => !which.length || which.includes(s.name))
    const targets = chosen.flatMap((s) => places(home, s.name).map((p) => ({ p, skill: s })))
    const foreign = targets.filter((t) => ours(t.p, t.skill.name) === "foreign")
    if (foreign.length) return yield* new PlanRefused({ reason: `${foreign.map((t) => `${t.p} exists and is not the ${t.skill.name} skill`).join("; ")}; move it away first` })
    const ops: Array<Op> = targets.map(({ p, skill }) => ({
      kind: "put",
      path: p,
      label: p,
      content: action === "install" ? { kind: "tree", folder: [{ path: "SKILL.md", mode: "file", data: new TextEncoder().encode(skill.text) }] } : { kind: "absent" }
    }))
    const applied = yield* applyOps(yield* stateDir, home, ops)
    const list = chosen.map((s) => `\`${s.name}\``).join(" and ")
    if (action === "install") {
      yield* Console.log(applied.changed.length ? `Installed ${list} for Claude Code, Codex, Kimi Code and Pi (user level):\n  ${applied.changed.join("\n  ")}` : `${list}: installed and current.`)
      yield* Console.log("Sessions that started before do not have them.")
      // Agents run tbx in non-interactive shells, where an alias does not exist.
      if (!onPath("tbx")) yield* Console.log("warning: `tbx` is not on PATH, so agents cannot run it; install the package globally (npm install -g @mvellandi/toolbox) or link dist/tbx.mjs into a folder on PATH.")
    } else yield* Console.log(applied.changed.length ? `Removed:\n  ${applied.changed.join("\n  ")}` : `${list}: not installed.`)
  })
).pipe(Command.withDescription("Install or remove the user-level skills: `toolbox` (reports a project's toolbox state) and `toolbox-curate` (organizes your collections)"))
