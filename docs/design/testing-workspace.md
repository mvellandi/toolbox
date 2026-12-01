# Testing workspace

Status: proposed 2026-12-01; layers 2 to 4 are built as described here, as a first version to review.

tbx is used by people at a terminal and by agents through a shell. Manually reviewing every path through the CLI, for both kinds of user, does not scale. The testing workspace lets an agent do most of the reviewing, and lets the owner look at any one result when they want to. It lives in `ux/` and is never part of the npm package or `npm run check`.

## Four layers

| Layer | Question it answers | Who runs it | Cost |
|---|---|---|---|
| 1. Component evals (`test/eval/`, `npm run eval`) | Does one model-backed part decide like the owner? | Owner, deliberately | Model calls |
| 2. Screens (`ux/`, the workstation) | What exactly did the terminal show, and when? | Owner, in the browser | Free |
| 3. Journeys as code (`ux/scenarios.js`) | Does a scripted operator still reach each checkpoint, and does the screen there still say the same thing? | Agent or owner, `npm run ux:compare` | Free |
| 4. Agent journeys (`ux/agent/`) | Can a real agent, given only a task, get it done with tbx, and what did the CLI cost it on the way? | Owner, deliberately, `npm run ux:agent` | Model calls |

All four share the same ideas:

- **A synthetic fixture world.** It contains a disposable collection, a local Git upstream, a stub npm registry and a throwaway HOME (`ux/fixture.ts`). Nothing real is read or changed, and nothing private ends up in the public repository.
- **Checkpoints, not times.** Two runs are compared at a named point, defined by what is on the screen (or in the call log), never by elapsed time.
- **Baseline and candidate.** Keep a run you trust, change the code, run again, and compare.
- **Two kinds of report.** Each has a text or JSON report for agents and a view for the owner.

## Journeys as code: the scenario format

`ux/scenarios.js` exports one list. A scenario is:

```js
{
  id: "review",                         // cast files are <id>-<cols>.cast
  title: "OpenTUI review prototype",
  label: "Inspect updates · OpenTUI prototype",  // shown above the terminal
  run: { node: ["ux/review.mjs", "{pending}"], ffi: true },  // or { tbx: ["upgrade", "--preview"] }
  setup: "missing-source",              // optional, a named fixture change made before the run
  steps: [                              // the scripted operator, in order
    { waitFor: "Cancel", delay: 0.8, key: "down" },
    { delay: 1.4, key: "q" }
  ],
  checkpoints: [{
    id: "select-server",
    name: "Select server update",
    description: "the first complete screen after Down where @example/tool is selected and its version change is visible",
    after: "down",                      // optional: only screens after this key
    selected: { marker: "▶", text: "@example/tool" },  // optional: the selected row must contain text
    visible: ["1.1.0"],                 // every string must be on screen
    reads: { "Selected": "selected", "Why it needs review": "1.1.0", "Continue or cancel": "Cancel" }
  }]
}
```

A step waits until the output since the previous step contains `waitFor`, then waits `delay` seconds, then sends `key` (a key name) or `text` (literal input). A checkpoint is reached at the first complete screen (no synchronized update in progress) that comes after its key and satisfies `selected` and `visible`. `reads` names the lines a reviewer compares. A string reads the first line that contains it, and `"selected"` reads the selected row without its marker.

`npm run ux:compare` replays every baseline and candidate pair headlessly, in the same Ghostty core the workstation uses. For each checkpoint it prints whether each side reaches it, when, and the lines that differ. `--json` prints the same as data. It exits with 1 when a checkpoint the baseline reaches is missing from the candidate, or when a line it reads differs.

## Agent journeys: the call log

A trial gives a real agent one task in an empty project folder. The agent's only tool is a shell, allowed to run `tbx`. Claude Code also lets it run its own read-only commands (`ls`, `head`, `grep`); everything else is refused, and the refusals are logged. A `tbx` wrapper on its PATH runs the real bundle against the fixture world and appends one JSON line per call to `calls.jsonl`:

```json
{ "seq": 1, "at": 3.2, "argv": ["status"], "cwd": "<project>", "exit": 0, "ms": 410, "stdout": "...", "stderr": "" }
```

The run also keeps the agent's own transcript (`transcript.jsonl`, the harness's stream output). It records the outcome as well, decided by a deterministic check of the fixture afterwards (for example, "the project pins toolbox `writing`"), never by the agent's own claim.

A second model then reads the task, the call log, the agent's final answer and the outcome. It writes findings against the tbx response rubric (plan, section 1d): the outcome first, only the context the decision needs, a next action when one is needed, and for agents as few tokens as possible while keeping identifiers, errors and commands. Each finding names the call it is about:

```json
{ "seq": 2, "rubric": "next action", "severity": "major|minor", "observation": "...", "suggestion": "..." }
```

Results go to `ux/.agent/<run>/` (not committed). The workstation's Agent journeys view shows a run as a sequence of calls, each with its output, the agent's text between them, and the judge's findings attached to the call they name.

The first trial uses Claude Code (`claude -p`), with no user settings, MCP servers or session saved, and one simple task, run three times. The agent starts cold: it knows the tool's name and nothing else, so the trial measures how well the CLI explains itself. A later variant gives it tbx's own agent skill, to measure the skill as well.

## Frameworks

Mature frameworks exist, and the formats above are kept close to them so moving later is cheap:

- **Harbor** (the Terminal-Bench harness) defines a task as an instruction, a container environment and a test script. It has ready agents for Claude Code, Codex and others, and runs them in parallel in containers. This is the closest match to layer 4.
- **Inspect** (UK AISI) has sandboxes, scorers including model-graded ones, a transcript viewer, and a Claude Code agent (`inspect_swe`). It is the most widely used general eval framework.
- **promptfoo** suits prompt and model comparisons like layer 1. Its simulated user speaks a chat protocol, not a shell.

Not adopted yet. tbx is Node, its fixtures are local and offline, and one trial does not justify Python, containers and a second toolchain. Revisit when layer 4 has more than about five tasks, or runs several harnesses, or needs many runs in parallel. A layer-4 task here is already an instruction, a fixture setup and an outcome check, which is Harbor's task shape.

## First trial (2026-12-01)

Task `apply-ready`, Claude Code with Sonnet, three runs (plus one with Haiku): every run passed, in 7 or 8 tbx calls, reading 7,000 to 13,000 characters of tbx output, at about $0.04 per run. Findings the judge made in at least two of the three Sonnet runs:

1. After `upgrade --yes` applies a ready change, "Approved without reading … `up:skills/helper`" contradicts "ready, needs no review", uses an id seen nowhere else, and gives no command. Agents relayed it as something the user must act on (3 of 3).
2. The `catalog` line in `outdated` and `update` (and the repeated Catalog footer) is not part of the upgrade decision; agents passed its `tbx catalog refresh` and `reviewed` commands on to the user (3 of 3).
3. "Apply: `tbx upgrade`" does not say it applies only what is ready, nor how to read what needs review (`--diff`) or apply one plugin (3 of 3).
4. The top-level help is long and does not point to the update and upgrade flow; agents read it, often twice or cut short (3 of 3).
5. A server update "needs review" without saying why, and its diff is only a link to npm (2 of 3).

The first runs also showed a fixture gap, since fixed: the collection was not a Git repository, so `upgrade` could not commit.
