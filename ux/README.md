# Terminal review workstation

From the repository root, install the root dependencies with `npm ci`, install the workstation dependencies with `npm ci --prefix ux`, and run `npm run ux`. Open the loopback address it prints. The recorder needs Python 3 on macOS or Linux. The OpenTUI prototype uses Node 26.4 or newer with experimental FFI. This runtime requirement applies to the workstation.

Choose a recording and terminal width. Pause to inspect an intermediate screen, drag Position to seek, or use Final screen to see what the operator takes away. Theme changes the emulator palette. Application-specified colors stay as recorded.

The suite runs the bundled CLI against a disposable collection, local Git upstream and stub npm registry. It records an upgrade preview, a fetch with one unavailable source, and an OpenTUI experiment that inspects real pending updates and cancels. The experiment is review-only. Its Down and q keystrokes are scripted. The PTY does not answer terminal capability queries, so the recordings show OpenTUI's fallback behavior.

Run `npm run ux:capture` to regenerate the six asciicast v3 files in `ux/.generated/`. Keep a copy of a cast before regenerating if you need a baseline. Each file preserves output timing, control sequences, scripted input and exit status. Playback reconstructs a screen from the start when seeking. A short fixture keeps this inexpensive.

## Review notes

- The failed fetch spends about two seconds retrying. Printing the source name before each fetch makes the wait identifiable. Git's trailing “and the repository exists” is a poor diagnostic in the final summary and deserves a separate error-reporting fix.
- Printing the cancellation result after the OpenTUI renderer closes keeps it visible when the terminal restores the previous screen.
- On wterm 0.6.1, the built-in core printed pieces of OpenTUI's capability queries on the restored screen. Replaying the same cast with the packaged Ghostty core removed them. The playback controller and scenario fixtures can stay here without maintaining a fork.
- The prototype's default white text was hard to read on a light terminal. An explicit application background keeps the review text legible in both emulator themes.
- A paused cast can show exactly which row was selected. A future comparison view could align two casts at that selection or at the first warning, even when startup times differ.
