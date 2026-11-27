# Installing into projects (design note, draft for review)

Status: **draft**, 2026-11-27. Phase 4 builds on it, so it is reviewed before any code.

## The idea

`use`, `sync`, `clear` and `mcp add|remove` change a project, and `trust` changes user-level harness files. Today each command writes as it goes, and an error or a kill halfway leaves a mix of old and new. The rewrite splits every change into two steps:

1. **Plan:** read everything (the pin, the receipt, the built plugins from the cache, the project's harness files, user-level harness files), check every conflict, and produce one list of operations. Nothing is written in this step, so a refusal leaves the project as it was.
2. **Apply:** a journaled writer carries out the operations one by one, recording each before and after. If the run fails, it undoes what it wrote. If the process is killed, the next run finds the journal and finishes or undoes it.

This is the decision record's "one journaled writer for all project changes" and "one installation receipt".

## What gets written

The targets are the same as today's CLI writes (behaviour stays; text may change):

| Target | Owned how |
|---|---|
| `.agents/plugins/<p>/` (copy of the build), `.claude/skills/<p>/` (copy without `mcp.json`, plus `.claude-plugin/plugin.json`), `.agents/skills/<p>` (link to `../plugins/<p>`) | whole paths |
| `.agents/plugin-data/<p>/` for stdio servers | created folder |
| `.mcp.json` and `.claude/settings.local.json` (`enabledMcpjsonServers`) | keys (server names) |
| `.codex/config.toml` | a marked block per owner (plugins, project) |
| `.kimi-code/mcp.json` (when Kimi is installed) | keys |
| `.agents/toolbox.md` (the manifest) and the `AGENTS.md` section | a file; a marked section |
| `<git-common-dir>/info/exclude` and the `post-checkout` hook | marked blocks |
| `~/.claude.json`, `~/.codex/config.toml`, Kimi's `workspace-trust/` (`trust`) | one key, one table, one file |
| `.agents/toolbox.json` (the pin, committed) | the file |
| `.agents/toolbox.receipt.json` (new, git-ignored) | the file |

## The receipt

One file replaces `.agents/toolbox.lock.json` and `.agents/toolbox-mcp.lock.json` and their hand-over of created files between them (`carryCreated`/`handOver`). It records what this project has and what tbx owns in it, so that the next plan knows what it may replace or remove:

```json
{
  "format": 1,
  "collection": { "id": "c-7f3a9e", "root": "/path/to/collection" },
  "installedAt": "2026-11-27T12:00:00.000Z",
  "toolboxes": ["ui-polish", "writing"],
  "plugins": [{ "name": "writing", "version": "0.2.3", "build": "<build key>", "skills": ["..."], "servers": ["writing-x"] }],
  "servers": { "context": { "pending": ["API_KEY"] } },
  "owned": {
    "paths": [".agents/plugins/writing", ".claude/skills/writing", ".agents/skills/writing"],
    "createdFiles": [".mcp.json"],
    "createdDirs": [".agents/plugins"],
    "mcp": { "claude": ["writing-x"], "codex": ["writing-x"], "kimi": [] },
    "skipped": ["codex context: ..."]
  }
}
```

The receipt is written last, in the same journal, so it always describes what is on disk. `status --json` reads it, and the `toolbox` agent skill changes with it (decision 7).

**Existing projects:** tbx reads both legacy locks when there is no receipt, turns them into the plan's "currently owned" state, and the first `tbx sync` writes the receipt and removes the two locks. So each project moves over with one `sync`, as decided.

## Plan

The planner is a pure function: the pin, the receipt (or the legacy locks), the built plugins and the observed files in, a list of operations out. The observed files are read tolerantly: unknown keys and tables are kept. TOML is read with a real parser (`smol-toml` 1.9.1, BSD-3-Clause, 140 KB unpacked, pinned exactly; its share of the bundle is measured when it is added), only to check names and tables. Edits stay textual (the marked block, an appended table), so comments and layout survive.

It refuses before anything is written when:
- a path or server name it would write exists and the receipt does not own it (today's check, but now before anything is removed: a refusal keeps the previous install);
- two plugins of the selected toolboxes define the same skill or server name;
- a toolbox, plugin or server is unknown (a pin can only select: decision 5);
- agent processes run in the project, unless `--force` (today's `lsof` check);
- a plugin is not built and cannot be built offline. `sync` builds what is missing first, and `--offline` builds from the cache only, which is what the worktree hook uses.

When nothing would change, the plan is empty and nothing is written. That is how `sync` stays cheap, and why the worktree hook can run it on every checkout.

## Apply: the journal

One run per project at a time: the run holds `$XDG_STATE_HOME/toolbox/locks/<project id>` (created exclusively, with its process id). A lock whose process is gone is stale and is taken over.

The journal is `$XDG_STATE_HOME/toolbox/journals/<project id>/`: a `journal.json` and the backups. Before each operation, the writer records it, with:
- `before`: the file's digest, plus a backup copy when the file existed (or "absent");
- `after`: the digest it will write;
- the state: planned, then applied.

Each write goes to a temporary sibling and is renamed into place. Plugin trees are staged under `.agents/.tbx-staging/` and swapped in by renaming folders; the old tree moves into the staging folder until the run ends.

**Harness files edited during a run.** Right before writing a shared file (such as `.mcp.json` or `~/.claude.json`), the writer reads it again and applies the operation to what is there now (set or remove these keys, replace this block), never the content from the plan. So an edit a harness made in the meantime is kept.

**Failure inside a run:** the writer undoes the applied operations in reverse. It restores a file only when the file still has the digest the writer gave it. A file changed since is left as it is and reported, so a concurrent edit is never lost. Then the journal is removed.

**A killed run:** every tbx command that writes to the project looks for a journal first.
- **Unambiguous** (every touched file has its `before` or its `after` digest): the run is finished when all operations were applied and only the receipt is left, otherwise undone. The command says which, then goes on.
- **Ambiguous** (a file matches neither, because someone edited it after the crash): writes are refused until `tbx recover`, which shows each such file and offers `--undo` or `--keep`.

Read-only commands (`status`, `skills`) still work, and say that a recovery is pending.

## Tests (from the plan)

- A fault injected before and after every operation of a full `use`: after the failure, the project equals its state before the run, byte for byte; after a restart, recovery finishes or undoes it.
- A writer killed at each operation (a test-only `TBX_FAULT_AT=<n>` environment variable that exits the process there).
- A harness config edited between plan and apply, and between a crash and recovery.
- Real `git worktree add` with the hook, offline.
- A synthetic marker string in a test plugin must not appear in any outbound channel: reviewer packets, vendor requests, error output beyond paths.
- Behaviour parity: the legacy CLI's install tests, run against tbx (what gets installed where, and what is refused), with the old locks read and converted.

## Questions for the owner

1. **The receipt in the project** (`.agents/toolbox.receipt.json`, git-ignored, one per worktree), and the journal and locks in machine state? The decision record put receipts in "machine state". A receipt in the project follows the project when it moves, and each worktree has its own install. Recommended: in the project.
2. **When a run fails**, the writer undoes only what it wrote, and keeps any file someone changed in the meantime (reporting it). Recommended: yes. The alternative, restoring from backup regardless, could discard a harness's own edit.
3. **`smol-toml`** for reading TOML, with edits kept textual? Recommended: yes. Writing TOML back from a parsed tree would drop comments in users' `~/.codex/config.toml`.
