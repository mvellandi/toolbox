# Testing workspace

Status: proposed 2026-12-01; layers 2 to 4 are built as described here, as a first version to review.

tbx is used by people at a terminal and by agents through a shell. Manually reviewing every path through the CLI, for both kinds of user, does not scale. The testing workspace lets an agent do most of the reviewing, and lets the owner look at any one result when they want to. It lives in `test/`, next to the checks `npm run check` runs, but is never part of them or of the npm package.

## Four layers

| Layer | Question it answers | Who runs it | Cost |
|---|---|---|---|
| 1. Component evals (`test/eval/`, `npm run eval`) | Does one model-backed part decide like the owner? | Owner, deliberately | Model calls |
| 2. Screens (`test/workspace/workstation/`) | What exactly did the terminal show, and when? | Owner, in the browser | Free |
| 3. Journeys as code (`test/workspace/journeys/`) | Does a scripted operator still reach each checkpoint, and does the screen there still say the same thing? | Agent or owner, `npm run ux:compare` | Free |
| 4. Agent journeys (`test/workspace/agents/`) | Can a real agent, given only a task, get it done with tbx, and what did the CLI cost it on the way? | Owner, deliberately, `npm run ux:agent` | Model calls |

All four share the same ideas:

- **A synthetic fixture world.** It contains a disposable collection, a local Git upstream, a stub npm registry and a throwaway HOME (`test/support/world.ts`). Nothing real is read or changed, and nothing private ends up in the public repository.
- **Checkpoints, not times.** Two runs are compared at a named point, defined by what is on the screen (or in the call log), never by elapsed time.
- **Baseline and candidate.** Keep a run you trust, change the code, run again, and compare.
- **Two kinds of report.** Each has a text or JSON report for agents and a view for the owner.

## Layout

Like a web framework's `test/` folder (Phoenix's `test/` with `test/support/`), everything that checks tbx lives under `test/`, and each kind of check has its own folder. `test/workspace/README.md` shows the tree.

- `test/support/` is shared: the fixture builders and fake services the black-box tests use, and the fixture world (`world.ts`) the workspace runs in. Nothing in it depends on the workspace.
- `test/*.test.ts` is `npm test`. `test/eval/` is layer 1.
- `test/workspace/` holds layers 2 to 4: `workstation/`, `journeys/`, `agents/`, and `prototypes/` for product experiments the journeys drive. It has its own `package.json`, so wterm and OpenTUI stay out of the root install and CI. `tsc` checks its TypeScript with the rest of `test/`.
- `test/.results/` holds every result, never committed: `eval/`, `journeys/baseline/` and `journeys/candidate/`, `agents/`, and the workstation's built page. `test/workspace/paths.ts` names them.

`demo/` stays at the root: it ships in the npm package for `tbx verify` and is also a fixture. `scripts/` holds release checks (bundle size, package contents), not tests.

## Journeys as code: the scenario format

`test/workspace/journeys/scenarios.js` exports one list. A scenario is:

```js
{
  id: "review",                         // cast files are <id>-<cols>.cast
  title: "OpenTUI review prototype",
  label: "Inspect updates · OpenTUI prototype",  // shown above the terminal
  run: { node: ["test/workspace/prototypes/review.mjs", "{pending}"], ffi: true },  // or { tbx: ["upgrade", "--preview"] }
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

Results go to `test/.results/agents/<run>/` (not committed). The workstation's Agent journeys view shows a run as a sequence of calls, each with its output, the agent's text between them, and the judge's findings attached to the call they name.

The first trial uses Claude Code (`claude -p`), with no user settings, MCP servers or session saved, and one simple task, run three times. The agent starts cold: it knows the tool's name and nothing else, so the trial measures how well the CLI explains itself. A later variant gives it tbx's own agent skill, to measure the skill as well.

## Trial report, a trial baseline, more tasks

Status: approved and built 2026-12-01.

**Why.** Judging whether a fix helped meant reading six transcripts and counting findings by hand ("3 of 3"). Agents vary between runs, so one run proves little, and the cost numbers the runner records were never compared.

**Run sets.** Runs started by one `ux:agent` command form a set (`apply-ready-20261201-132855`, its runs `-1` to `-3`). `index.json` records the set and the condition (`cold` or `skill`).

**`npm run ux:agent:report -- [<set>] [--json] [--sets]`** (no model calls) defaults to the newest set. It prints:

- the pass rate, and the median and range of tbx calls, characters read, refused commands, turns and dollars;
- the recurring findings, grouped by the command they name and the rubric line, with the number of runs and one observation as the example (a major one when there is one). A finding recurs when it appears in at least two runs. The command comes from the call's `argv`, without names or flag values (`tbx upgrade --diff --preview`). `--json` also lists the findings seen once;
- against the kept baseline set for the same task, model and condition: each median next to the baseline's, findings per run by command, and the recurring groups that appeared or went away. The judge files the same issue under different rubric lines from run to run, so the per-command counts are the steadier signal, and the appeared/went-away lists are leads.

`npm run ux:agent -- --keep <set>` keeps a set as the baseline (`test/.results/agents/baseline.json`). The report never fails a command: an outcome is a fact, but findings are a review.

**Tasks** (`test/workspace/agents/tasks.js`), each with a deterministic check of the fixture:

- `apply-ready`: apply what is ready, leave what needs review.
- `apply-reviewed-server`: "I've read the server update and approve it; apply only that." Check: the server is updated and nothing else is.
- `failed-source` (fixture setup `missing-source`): update, and say what went wrong. Check: the ready change is applied, and the answer names the source that failed by its id or URL, on a line about fetching. This is the one check that reads the answer, since telling the user is the task.

**The skill condition.** `--skill` gives the agent tbx's own `agent-skills/` as a plugin for that session only (`claude --plugin-dir` and the Skill tool), so nothing is written to the real HOME. The run records which skills the agent used.

## Third trial (2026-12-01, after `018533a`)

The report's own first output. `apply-ready`, three runs, compared with the first trial as the kept baseline: all passed. The median went from 8 to 7 calls and from 6 to 5 turns, at the same cost (about $0.037). Major findings: 4 in the first trial, 1 in the second, 2 here, both the server diff (finding 5). Findings on `outdated` fell from 2.3 to 0.3 per run.

New recurring findings:

10. The "Needs review: … Read it … `--reviewed p1 tool`" hint now appears in `update`, `outdated`, the preview and after `--yes`, so an agent reads it four times (agent tokens, 3 of 3). It belongs where the decision is: once per output at most, and it could be left out where the same hint was just printed in the same session. tbx cannot know the session, so the likely fix is to keep it in `update`, `outdated` and the preview, and shorten it after `--yes`.
11. After `--yes`, "The catalog records these as approved without reading … (nothing to do now)" is still noise for the task (3 of 3), and agents still relay it.

New tasks, one run each:

- `apply-reviewed-server` passed in 5 calls. Major finding: finding 5 again (the server's "diff" is only a link). Also: "Nothing to apply." above the hint reads as a contradiction in a preview.
- `failed-source` passed the fixture check, and the agent did report the failure, but it named the repository path rather than the source id. The first version of the check required the id, so this run is recorded as failed; the check now accepts the URL too. Major findings: (12) in "cannot fetch missing: …" the id is buried in the sentence (here it even reads as an English word), and (13) `upgrade` says nothing about a source it could not fetch, so its result looks complete.
- `apply-ready --skill` passed. The agent used `toolbox-curate`, read 5,400 characters of tbx output instead of about 8,300, and cost $0.072 instead of $0.037: the skill's own text costs more tokens than it saves on this task. No major findings. The skill led the agent to run `tbx check` and relay warnings unrelated to the task.

Fixed after the third trial (wording only; findings 5, 10 to 13):

- 12: a source that cannot be fetched reads ``not fetched: source `missing`: <reason>``, and says what depends on it: "No plugin uses it.", or "Used by p1, p2: compared with the copy fetched earlier, so newer upstream changes are missing."
- 13: `upgrade` prints the same line at the top for a source its recipes use, and repeats it under the outcome ("Not fetched: `up` (see the top): changes upstream since the last fetch are not included."), also after "Up to date." and "Nothing to apply". In the trial's fixture the failed source is used by no plugin, so `upgrade` was right not to fetch it; `update` now says so.
- 10: where `upgrade` has just listed the changes (the preview, "Nothing to apply"), the hint no longer repeats the paths: "Read what needs review (listed above): …". After `--yes` it is one line: "Not applied, needs review: p1/skills/tdd, servers/tool.json (`tbx upgrade --preview --diff`)."
- 11: `upgrade` no longer prints "approved without reading". The commit body records it, and `outdated` lists it for the review pass, as the catalog design requires. The model-recommended list stays (docs/design/model-review.md).
- "Nothing to apply." became "Nothing to apply without review." when something waits for review.
- 5, the reason: a newer server reads "new package code, which tbx does not show", and `--diff` says why it always needs review and that tbx does not download packages. A real diff is a design choice, proposed below.

## Server updates: a diff to read (proposed)

Status: **proposed**, 2026-12-01, for the owner's review. Nothing here is built.

Finding 5 recurs in every trial: a server update needs review, and the only thing to read is a link. npm can diff two published versions itself: `npm diff --diff=<pkg>@<pinned> --diff=<pkg>@<latest>` downloads both tarballs and prints a unified diff; `--diff-name-only` prints the changed files.

- `upgrade --diff` (already a network command) shows, per server: the changed files (`--diff-name-only`), then the `package.json` diff, then the rest of the diff up to a cap (say 400 lines, with "N more lines: `npm diff …`" to read the whole). A bundled or minified package makes the full diff useless, so the file list and `package.json` come first.
- Flags in the listing, from `package.json` of the new version: install scripts added or changed (`preinstall`, `install`, `postinstall`), dependencies added, `bin` changed. These are the changes that matter most for code that runs with the server's access.
- `update` stays as it is (it records versions only); `outdated` stays offline. The diff is read when asked for, not cached.
- `upgrade --review` could then send servers to the model reviewer too (the packet's diff), with the same cap and the same rule that nothing left out is recommended. That is a second step.
- Cost: two tarball downloads per server per `--diff`; npm's own cache keeps repeats cheap. The fixture's fake package would need a local registry or a stub `npm` on PATH for the tests (the fixture already stubs `npm view`).

Open question for the owner: show the whole capped diff in `--diff`, or only the file list, `package.json` and the flags, with the command for the rest?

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

Findings 1 to 3 were fixed in `6966594`: the summary names the command for what is ready and how to read and apply what needs review; `outdated` puts catalog notes after it, under "For the catalog review pass (upgrades do not need it)"; `upgrade` names unread approvals by the plugin path and says there is nothing to do now.

## Second trial (2026-12-01, after `6966594`)

Same task and model, three runs: all passed, in 7 to 9 calls, reading 7,800 to 9,100 characters, about $0.04 per run. Major findings went from 4 (in two runs) to 1, which is finding 5. No agent relayed "Approved without reading" any more. All three still mentioned the catalog, but as optional and "upgrades don't depend on it". New findings in at least two of three runs, all minor:

6. `--reviewed [<plugin-or-server>...]` is a placeholder; agents guessed the name form (`p1`, `servers/tool.json`, `@example/tool`). Print the command with the actual names.
7. `upgrade --preview` ends without the command that applies what it marked (`--yes` once the user approved).
8. After applying, `upgrade --yes` repeats the Ready and Needs review lists before the outcome, and says nothing about what is still held.
9. `outdated` after an upgrade still prints the full catalog section; "nothing to do now" in `upgrade` and "read them, then `tbx catalog reviewed`" in `outdated` read as a contradiction.

Fixed after the second trial: what needs review is listed by path, with the command that applies it by name (`tbx upgrade --reviewed p1 tool`); `upgrade --preview` ends with the command that applies what it marked; `upgrade --yes` leads with what it applied, then names what is still held (for review, or by the catalog); every apply hint says that `tbx upgrade` asks first and takes `--yes` once the user approved. For 9, `outdated` keeps its catalog section, since docs/design/catalog-listing.md has it list unread approvals on every run, but the section now says the review pass does the reading, in line with `upgrade`'s "nothing to do now".
