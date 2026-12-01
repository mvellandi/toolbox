// Journeys as code: what each recording runs, what the scripted operator does, and the checkpoints
// two recordings are compared at. Format: docs/design/testing-workspace.md, "Journeys as code".
// Scenarios run in this order against one fixture; a setup changes the fixture for the scenarios after it too.

export const widths = [100, 60]

export const scenarios = [
  {
    id: "upgrade",
    title: "Upgrade preview",
    label: "tbx upgrade --preview",
    run: { tbx: ["upgrade", "--preview"] },
    checkpoints: [{
      id: "preview-summary",
      name: "Preview summary",
      description: "the first complete screen where the preview's closing line is visible",
      visible: ["Preview only"],
      reads: { "Ready to apply": "p2/skills/helper", "Held for review": "servers/tool.json", "Outcome": "Preview only" }
    }]
  },
  {
    id: "review",
    title: "OpenTUI review prototype",
    label: "Inspect updates · OpenTUI prototype",
    run: { node: ["test/workspace/prototypes/review.mjs", "{pending}"], ffi: true },
    steps: [
      { waitFor: "Cancel", delay: 0.8, key: "down" },
      { delay: 1.4, key: "q" }
    ],
    checkpoints: [{
      id: "select-server",
      name: "Select server update",
      description: "the first complete screen after Down where @example/tool is selected and its version change is visible",
      after: "down",
      selected: { marker: "▶", text: "@example/tool" }, // OpenTUI's selection indicator
      visible: ["1.1.0"], // the fixture's newer server version, whatever the wording around it
      reads: { "Selected": "selected", "Why it needs review": "1.1.0", "Continue or cancel": "Cancel" }
    }]
  },
  {
    id: "update",
    title: "Update with a failed source",
    label: "tbx update",
    setup: "missing-source",
    run: { tbx: ["update"] },
    checkpoints: [{
      id: "failed-source",
      name: "Failed source reported",
      description: "the first complete screen where the summary names the source that could not be fetched and the next step",
      visible: ["not fetched", "Upgradable"],
      reads: { "Fetched": "Fetched", "Failure": "not fetched", "Outcome": "Upgradable", "Next step": "Apply what is ready" }
    }]
  }
]

export const scenario = id => scenarios.find(item => item.id === id)
