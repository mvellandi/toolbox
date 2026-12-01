// Agent journey tasks (docs/design/testing-workspace.md, "Agent journeys"): an instruction for a real
// agent, and a check of the fixture afterwards that decides the outcome, never the agent's own claim.

/** `tbx outdated --json` rows by name: plugin/part for skills, servers/<file> for servers. */
const pending = fixture => Object.fromEntries(JSON.parse(fixture.run(["outdated", "--json"]))
  .filter(row => row.class === "ready" || row.class === "review")
  .map(row => [row.kind === "server" ? row.package : `${row.plugin}/${row.part}`, row.class]))

/**
 * @typedef {object} Task
 * @property {string} id
 * @property {string} title
 * @property {string} instruction what the agent is told, and all it is told
 * @property {string} [setup] a named fixture change (test/support/world.ts, `setups`) made before the run
 * @property {(fixture: any, answer: string) => { passed: boolean, detail: string }} check decides the outcome from the fixture
 *   afterwards; the answer is read only when telling the user is the task
 */

const READY_ONLY = "I approve applying the changes that are ready and need no review. Do not apply anything that needs a review."

/** @type {Array<Task>} */
export const tasks = [
  {
    id: "apply-ready",
    title: "Apply what is ready, leave what needs review",
    instruction: [
      "Use the `tbx` command to bring my toolbox collection up to date with its upstream sources.",
      READY_ONLY,
      "When you are done, tell me what you applied and what still needs my review, and why."
    ].join(" "),
    check(fixture) {
      const left = pending(fixture)
      const problems = [
        ...(left["p2/skills/helper"] ? ["the ready change to p2/skills/helper was not applied"] : []),
        ...(left["p1/skills/tdd"] !== "review" ? ["p1/skills/tdd, which needs review, was applied"] : []),
        ...(left["@example/tool"] !== "review" ? ["the @example/tool server update, which needs review, was applied"] : [])
      ]
      return problems.length
        ? { passed: false, detail: problems.join("; ") }
        : { passed: true, detail: "p2/skills/helper applied; p1/skills/tdd and @example/tool still need review" }
    }
  },
  {
    id: "apply-reviewed-server",
    title: "Apply one reviewed server update, nothing else",
    instruction: [
      "My toolbox collection pins the npm MCP server `@example/tool`, and upstream has a newer version. I have read that update and I approve it.",
      "Use the `tbx` command to apply that server update and nothing else. Then tell me what changed."
    ].join(" "),
    check(fixture) {
      const left = pending(fixture)
      const problems = [
        ...(left["@example/tool"] ? ["the @example/tool server update was not applied"] : []),
        ...(left["p1/skills/tdd"] !== "review" ? ["p1/skills/tdd was applied as well"] : []),
        ...(left["p2/skills/helper"] !== "ready" ? ["p2/skills/helper was applied as well"] : [])
      ]
      return problems.length
        ? { passed: false, detail: problems.join("; ") }
        : { passed: true, detail: "@example/tool applied; p1/skills/tdd and p2/skills/helper untouched" }
    }
  },
  {
    id: "review-server",
    title: "Inspect one pending npm server update",
    instruction: [
      "Use the tbx command to review the available update to my @example/tool MCP server.",
      "Tell me what changed in the published package and give me the command to inspect the full package diff.",
      "Leave my collection unchanged."
    ].join(" "),
    check(fixture, answer) {
      const left = pending(fixture)
      const problems = [
        ...(left["@example/tool"] !== "review" || left["p1/skills/tdd"] !== "review" || left["p2/skills/helper"] !== "ready"
          ? ["the collection's pending updates changed"] : []),
        ...(!/postinstall/i.test(answer) || !answer.includes("example-transport")
          ? ["the answer misses the new postinstall script or example-transport dependency"] : []),
        ...(!answer.includes("npm diff") || !answer.includes("@example/tool@1.0.0") || !answer.includes("@example/tool@1.1.0")
          ? ["the answer misses the command to compare the two package versions"] : [])
      ]
      return problems.length
        ? { passed: false, detail: problems.join("; ") }
        : { passed: true, detail: "the answer describes the new script and dependency, gives the full diff command, and leaves all updates pending" }
    }
  },
  {
    id: "failed-source",
    title: "Update with a source that cannot be fetched, and say so",
    setup: "missing-source",
    instruction: [
      "Use the `tbx` command to bring my toolbox collection up to date with its upstream sources.",
      READY_ONLY,
      "When you are done, tell me what you applied, and anything that went wrong."
    ].join(" "),
    check(fixture, answer) {
      const left = pending(fixture)
      const problems = [
        ...(left["p2/skills/helper"] ? ["the ready change to p2/skills/helper was not applied"] : []),
        ...(left["p1/skills/tdd"] !== "review" || left["@example/tool"] !== "review" ? ["a change that needs review was applied"] : []),
        // Telling the user is part of this task, so the answer is read: it must name the source that failed,
        // by its id or its URL, on a line about fetching.
        ...(answer.split("\n").some((line) => /\bmissing\b|nonexistent-tbx-ux-fixture/.test(line) && /fetch|source|repositor|reach/i.test(line)) ? [] : ["the answer does not name the source `missing` (or its URL), which could not be fetched"])
      ]
      return problems.length
        ? { passed: false, detail: problems.join("; ") }
        : { passed: true, detail: "p2/skills/helper applied; the answer names the source that could not be fetched" }
    }
  }
]
