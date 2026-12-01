# Testing workspace

The [testing workspace design](../../docs/design/testing-workspace.md) covers terminal playback, offline baseline comparisons, and live agent journeys. `npm run check` runs the standard tests. The model-backed suites, `npm run eval` and `npm run ux:agent`, run on demand.

```
test/
  support/       shared by the black-box tests and the workspace: fixtures, helpers, fake services,
                 and world.ts, the synthetic world every journey and trial runs in
  *.test.ts      npm test (part of npm run check)
  eval/          layer 1: component evals (npm run eval)
  workspace/     layers 2 to 4, with their own dependencies (this folder)
    workstation/ the browser app and its server (npm run ux:serve)
    journeys/    scenarios, the recorder, replay, compare and baseline (npm run ux:capture, ux:compare, ux:baseline)
    agents/      tasks, the runner, the tbx wrapper and the judge (npm run ux:agent)
    prototypes/  the OpenTUI review prototype: a product experiment the journeys drive, not test code
    paths.ts     where results go
  .results/      not committed: eval/, journeys/{baseline,candidate}/, agents/, workstation/ (the built page)
```

From the repository root, install the root dependencies with `npm ci`, install the workspace dependencies with `npm ci --prefix test/workspace`, and run `npm run ux`. Open the loopback address it prints. The recorder needs Python 3 on macOS or Linux. The OpenTUI prototype uses Node 26.4 or newer with experimental FFI. This runtime requirement applies to the workstation.

Playback replays one recording. Choose a recording and terminal width, from the current capture or the baseline. Pause to inspect an intermediate screen, drag Position to seek, or use Final screen to see what the operator takes away. Theme changes the emulator palette. Application-specified colors stay as recorded.

The suite runs the bundled CLI against a disposable collection, local Git upstream and stub npm registry (`test/support/world.ts`; Git dates are fixed, so commit hashes are the same on every capture). `journeys/scenarios.js` describes what it records: an upgrade preview, a fetch with one unavailable source, and an OpenTUI experiment that inspects real pending updates and cancels. The experiment is review-only. Each scenario says what it runs, what the scripted operator does (wait for text, pause, press a key or type) and the checkpoints recordings are compared at. The PTY does not answer terminal capability queries, so the recordings show OpenTUI's fallback behavior.

Run `npm run ux:capture` to regenerate the six asciicast v3 files in `test/.results/journeys/candidate/`; `npm run ux:serve` serves them without capturing again. Each file preserves output timing, control sequences, scripted input and exit status. `recordings.json` beside them records when and from which commit they were captured. Playback reconstructs a screen from the start when seeking. A short fixture keeps this inexpensive.

## Baseline and comparison

1. Capture the version you trust and keep it: `npm run ux:capture`, then `npm run ux:baseline`. The casts are copied to `test/.results/journeys/baseline/`. A kept baseline is replaced only with `npm run ux:baseline -- --replace`.
2. Change the code, then `npm run ux` captures the candidate and serves both. Capturing never writes to the baseline.
3. Run `npm run ux:compare` for a report in text (or `-- --json`): every checkpoint of every recording, whether each side reaches it, when, and the lines that differ. It exits with 1 when the candidate misses a checkpoint the baseline reaches or a line differs, so an agent can run it after a change.
4. To look at the screens, open Compare with baseline in the workstation and choose a recording and a checkpoint. A link to the view, such as `/#compare/review-60.cast/select-server`, opens it directly.

The comparison pairs the baseline and candidate casts with the same file name, so both have the same scenario and width. Each terminal is paused at the first screen that shows the checkpoint, wherever that falls in time. For Select server update, the result is the first complete screen after the recorded Down key where the selected row (OpenTUI's `▶` marker) contains `@example/tool` and a line shows its new version, `1.1.0`. The key alone is not enough: at the key, the screen still shows the previous selection, and the redraw follows later. Screens in the middle of a synchronized update are skipped, as a terminal would not show them yet. Above the terminals, a table shows the lines the checkpoint reads from both screens (for Select server update: what the operator selected, why it needs review and how to continue or cancel), and marks lines that differ. Each terminal names its role, cast file, width, capture time, commit and capture conditions. When a recording never reaches the checkpoint, a notice names it and the reason, and that terminal shows its final screen.

Two capture settings exercise the comparison: `UX_STARTUP_DELAY=1.5` starts each command 1.5 seconds late, and `UX_KEYS=q` replaces the scripted operator's keys, here to cancel without selecting. Both are recorded as capture conditions.

What a comparison shows: the two screens at the matching moment and the time each took to get there. What it does not show: a checkpoint is recognized by fixture text (and, for a selection, OpenTUI's marker), so a candidate that changes that text reads as never reaching the checkpoint, and its final screen is the place to look. The times include the injected or real startup delay and the PTY's scheduling; a few milliseconds between key and redraw is not a measured rendering latency. The PTY still does not answer capability queries, so both sides show OpenTUI's fallback behavior.

## Agent journeys

`npm run ux:agent` gives a real agent (Claude Code in print mode, `--model sonnet` by default) a task from `agents/tasks.js` in a fresh fixture, then checks the collection to decide the outcome and lets a second model judge tbx's responses against the rubric in `docs/design/testing-workspace.md`. It calls models, so run it deliberately: a run costs a few cents (about $0.04 for the agent with Sonnet on the first task, plus the judge). `--runs 3` repeats it; agents vary, so read several runs before trusting a finding. `--no-judge` skips the judge, and `--judge-model` picks its model.

The agent starts cold: no skills, settings or MCP servers of yours, an empty project folder, and only a shell. A `tbx` wrapper on its PATH runs the bundle against the fixture and logs every call. Claude Code also lets it run its own read-only commands such as `ls` and `head`, which can read files outside the fixture; other commands are refused and counted.

Use `--task` to select a task from [the task definitions](agents/tasks.js). For example, `npm run ux:agent -- --task review-server --runs 3` tests whether an agent can inspect a pending npm server update. `--skill` gives the agent tbx's agent skills for that run.

Runs started together form a set. `npm run ux:agent:report` reads the newest set (or `-- <set>`; `-- --sets` lists them). It reports the pass rate, agent costs, recurring findings, and changes from a baseline kept with `npm run ux:agent -- --keep <set>`. Reports read saved results without calling models.

Each run is kept in `test/.results/agents/<run>/`: `summary.json` (outcome, metrics, final answer, findings), `calls.jsonl` (every tbx call with its output) and `transcript.jsonl` (the agent's stream). The workstation's Agent journeys view shows a run as the agent lived it: its text, each command with the output it saw, the tbx calls inside it, and the judge's findings on those calls.

## Review notes

- The failed fetch spends about two seconds retrying. Printing the source name before each fetch makes the wait identifiable. The summary used to end with Git's closing advice (“and the repository exists”) instead of the cause; it now names it (“does not appear to be a git repository”), and `ux:compare` showed that as the only change.
- Printing the cancellation result after the OpenTUI renderer closes keeps it visible when the terminal restores the previous screen.
- On wterm 0.6.1, the built-in core printed pieces of OpenTUI's capability queries on the restored screen. Replaying the same cast with the packaged Ghostty core removed them. The playback controller and scenario fixtures can stay here without maintaining a fork.
- The prototype's default white text was hard to read on a light terminal. An explicit application background keeps the review text legible in both emulator themes.
- The `update` checkpoint reads the outcome and the next step on separate lines since `6966594`: "Apply what is ready: `tbx upgrade`." replaced "apply: `tbx upgrade`" at the end of the outcome line.
- At 60 columns tbx's summary lines break mid-word ("pinned serv / ers"): the CLI does not wrap to the terminal width.
- A paused cast can show exactly which row was selected. The comparison view now aligns two casts at that selection even when startup times differ; aligning at the first warning is a further action to add when a scenario needs it.
