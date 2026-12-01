// The judge: a second model reads one agent journey and writes findings about tbx's responses
// (docs/design/testing-workspace.md, "Agent journeys"). It has no tools; it judges the CLI, not the agent.
import { spawn } from "node:child_process"

export const RUBRIC = [
  ["outcome first", "Each response leads with the outcome: what happened, or what blocks it."],
  ["only needed context", "It adds only the context this decision needs; nothing the reader cannot act on."],
  ["next action", "When the reader has something to do, it offers the next action as a command they can run."],
  ["agent tokens", "For an agent, it uses as few tokens as the task permits."],
  ["identifiers and errors", "It keeps the identifiers, errors and commands the reader needs, exact and actionable."]
]

// tbx's longest output in the trials is about 4,300 characters; the judge sees each one whole up to 12,000.
const clip = (text, max = 12_000) => text.length > max ? `${text.slice(0, max)}\n[… ${text.length - max} more characters]` : text

export function judgePrompt({ task, calls, denied, answer, outcome }) {
  return `You review the responses of tbx, a command-line tool, as an AI agent experienced them while doing a task.
Judge tbx's output, not the agent. The agent is a real model given only the task below; its only tool was a shell that runs \`tbx\` and read-only commands, in an empty folder.

The rubric for every tbx response:
${RUBRIC.map(([name, text]) => `- ${name}: ${text}`).join("\n")}

Also note where the agent went wrong because of what tbx said or did not say (a wasted call, a wrong guess, a misread result).
Leave out findings about things tbx handled well. Name the call each finding is about by its number (seq).

TASK
${task.instruction}

OUTCOME (checked in the collection afterwards, not taken from the agent): ${outcome.passed ? "passed" : "failed"}: ${outcome.detail}

TBX CALLS, in order
${calls.map(c => `--- seq ${c.seq}: tbx ${c.argv.join(" ")} (exit ${c.exit}, ${c.ms} ms)\n${clip(c.stdout)}${c.stderr ? `\n[stderr]\n${clip(c.stderr)}` : ""}`).join("\n")}

${denied.length ? `COMMANDS THE HARNESS REFUSED\n${denied.map(d => `- ${d}`).join("\n")}\n` : ""}
THE AGENT'S FINAL ANSWER
${clip(answer ?? "(none)", 3000)}

Answer with one JSON object and nothing else:
{"summary": "<two sentences on how well tbx served the agent>",
 "findings": [{"seq": <call number>, "rubric": "<one of: ${RUBRIC.map(([n]) => n).join(", ")}, other>", "severity": "major" | "minor", "observation": "<what tbx did>", "suggestion": "<what it should do instead>"}]}`
}

/** Runs the judge with Claude Code in print mode: no tools, no settings, nothing saved. */
export function judge(input, { model }) {
  const args = ["-p", "--output-format", "json", "--model", model, "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", "1"]
  return new Promise((resolve) => {
    const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] })
    let out = "", err = ""
    child.stdout.on("data", d => (out += d))
    child.stderr.on("data", d => (err += d))
    child.on("error", error => resolve({ error: String(error) }))
    child.on("close", () => {
      try {
        const result = JSON.parse(out)
        const text = result.result ?? ""
        const verdict = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1))
        resolve({ ...verdict, model, costUsd: result.total_cost_usd ?? 0 })
      } catch {
        resolve({ error: `the judge gave no readable answer${err ? `: ${err.trim().slice(0, 300)}` : ""}`, raw: out.slice(0, 2000) })
      }
    })
    child.stdin.end(judgePrompt(input))
  })
}
