# Terminal review workstation

From the repository root, install the root dependencies with `npm ci`, install the workstation dependencies with `npm ci --prefix ux`, and run `npm run ux`. Open the loopback address it prints. The recorder needs Python 3 on macOS or Linux. The OpenTUI prototype uses Node 26.4 or newer with experimental FFI. This runtime requirement applies to the workstation.

Playback replays one recording. Choose a recording and terminal width, from the current capture or the baseline. Pause to inspect an intermediate screen, drag Position to seek, or use Final screen to see what the operator takes away. Theme changes the emulator palette. Application-specified colors stay as recorded.

The suite runs the bundled CLI against a disposable collection, local Git upstream and stub npm registry. It records an upgrade preview, a fetch with one unavailable source, and an OpenTUI experiment that inspects real pending updates and cancels. The experiment is review-only. Its Down and q keystrokes are scripted. The PTY does not answer terminal capability queries, so the recordings show OpenTUI's fallback behavior.

Run `npm run ux:capture` to regenerate the six asciicast v3 files in `ux/.generated/`; `npm run ux:serve` serves them without capturing again. Each file preserves output timing, control sequences, scripted input and exit status. `recordings.json` beside them records when and from which commit they were captured. Playback reconstructs a screen from the start when seeking. A short fixture keeps this inexpensive.

## Baseline and comparison

1. Capture the version you trust and keep it: `npm run ux:capture`, then `npm run ux:baseline`. The casts are copied to `ux/.baseline/`. A kept baseline is replaced only with `npm run ux:baseline -- --replace`.
2. Change the code, then `npm run ux` captures the candidate into `ux/.generated/` and serves both. Capturing never writes to the baseline.
3. Open Compare with baseline, choose a recording and a named action. A link to the view, such as `/#compare/review-60.cast/select-server`, opens it directly.

The comparison pairs the baseline and candidate casts with the same file name, so both have the same scenario and width. Each terminal is paused at the first screen that shows the action's result, wherever that falls in time. For Select server update, the result is the first complete screen after the recorded Down key where the selected row (OpenTUI's `▶` marker) contains `@example/tool` and a line shows its new version, `1.1.0`. The key alone is not enough: at the key, the screen still shows the previous selection, and the redraw follows later. Screens in the middle of a synchronized update are skipped, as a terminal would not show them yet. Above the terminals, a table reads what the operator selected, why it needs review and how to continue or cancel from both screens, and marks lines that differ. Each terminal names its role, cast file, width, capture time, commit and capture conditions. When a recording never reaches the action, a notice names it and the reason, and that terminal shows its final screen.

Named actions live in `ux/actions.js`, keyed by scenario. Two capture settings exercise the comparison: `UX_STARTUP_DELAY=1.5` starts each command 1.5 seconds late, and `UX_REVIEW_KEYS=q` makes the scripted operator cancel without selecting (the default is `down q`). Both are recorded as capture conditions.

What a comparison shows: the two screens at the matching moment and the time each took to get there. What it does not show: the action is recognized by fixture text and OpenTUI's selection marker, so a candidate that changes the marker or drops the version from the screen reads as never reaching the action, and its final screen is the place to look. The times include the injected or real startup delay and the PTY's scheduling; a few milliseconds between key and redraw is not a measured rendering latency. The PTY still does not answer capability queries, so both sides show OpenTUI's fallback behavior.

## Review notes

- The failed fetch spends about two seconds retrying. Printing the source name before each fetch makes the wait identifiable. Git's trailing “and the repository exists” is a poor diagnostic in the final summary and deserves a separate error-reporting fix.
- Printing the cancellation result after the OpenTUI renderer closes keeps it visible when the terminal restores the previous screen.
- On wterm 0.6.1, the built-in core printed pieces of OpenTUI's capability queries on the restored screen. Replaying the same cast with the packaged Ghostty core removed them. The playback controller and scenario fixtures can stay here without maintaining a fork.
- The prototype's default white text was hard to read on a light terminal. An explicit application background keeps the review text legible in both emulator themes.
- A paused cast can show exactly which row was selected. The comparison view now aligns two casts at that selection even when startup times differ; aligning at the first warning is a further action to add when a scenario needs it.
