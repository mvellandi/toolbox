// Agent journey tasks (docs/design/testing-workspace.md, "Agent journeys"): an instruction for a real
// agent, and a check of the fixture afterwards that decides the outcome, never the agent's own claim.

/** `tbx outdated --json` rows by name: plugin/part for skills, servers/<file> for servers. */
const pending = fixture => Object.fromEntries(JSON.parse(fixture.run(["outdated", "--json"]))
  .filter(row => row.class === "ready" || row.class === "review")
  .map(row => [row.kind === "server" ? row.package : `${row.plugin}/${row.part}`, row.class]))

export const tasks = [
  {
    id: "apply-ready",
    title: "Apply what is ready, leave what needs review",
    instruction: [
      "Use the `tbx` command to bring my toolbox collection up to date with its upstream sources.",
      "I approve applying the changes that are ready and need no review. Do not apply anything that needs a review.",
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
  }
]
