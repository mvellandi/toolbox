# A skill for curating collections (design note)

Status: **decided**, 2026-11-29 (decisions at the end).

## The problem

An agent can run tbx: most commands print JSON (`--json`), each has `--help`, errors name the next command, and every edit is one command that writes to the collection holding the item. What an agent lacks is the knowledge around the commands:

1. **The model:** sources with an access (public, premium, private); recipes that build plugins from parts of sources; toolboxes that list plugins; several collections read together, the first one winning on a name; followed collections are read-only.
2. **Which command a task needs:** "split this plugin" is `move`, "rename a skill" is a recipe edit and then `adapt`, "this skill is not worth keeping" is `drop`.
3. **The rules:** check after a batch of edits, one commit per collection, never push without asking, never edit a followed collection, no paid skill text anywhere, nothing personal in a public collection.
4. **The owner's conventions:** what goes in which collection, how toolboxes are named and sized.

The one skill tbx installs today, `toolbox`, only reports a project's state.

## Proposal

Two layers, split by who owns the knowledge.

### A. `toolbox-curate`, shipped with tbx (items 1 to 3)

A second user-level skill, general (no owner content: the tbx repository is public), next to `toolbox`.

- **Description** (one sentence, under 300 characters): organize the user's tbx collections, meaning sources, recipes, plugins and toolboxes, with the `tbx` command. Use when the user asks to add, move, split, rename, drop or review skills, plugins or toolboxes, or to bring a collection up to date with upstream.
- **Body**, about 120 lines:
  1. **Start:** `tbx collection list` (which collections, which are followed), then the target collection's `AGENTS.md` if it has one (section B), then `tbx list --json` and `tbx check`.
  2. **The model** in ten lines (item 1).
  3. **Tasks to commands:** a table, one row per task: find (`catalog`, `skills`, `list`), import (`import`, `source add`), reorganize (`move`, `drop`, `create`, `add-plugin`, `remove-plugin`), rename or reword (recipe edit, `adapt`), upstream (`update`, `outdated`, `upgrade`), servers (`mcp`). Details stay in `tbx <command> --help`; the skill names the command and when to use it.
  4. **Rules** (item 3), plus: prefer `--json` for reading, the printed text for showing the user; when a command refuses, report its message instead of editing files around it; `--in <collection>` when a new item could go in more than one.
  5. **Finish:** `tbx check`, `git diff --stat` in each changed collection, a summary for the user, commits only when asked, pushes only when asked.
- **Not in it:** skill text from any collection, the owner's collection names, anything a command's help already says.

### B. An `AGENTS.md` in each collection (item 4)

Written by the collection's owner, in the collection's repository; an agent working there reads it on its own, and the skill points to it. For the owner:

- `toolbox-public/AGENTS.md` (public): public and premium sources only; premium entries are references and descriptions, never their skill text; naming and size conventions for toolboxes.
- `toolbox-private/AGENTS.md`: what is personal and stays here; the owner's own conventions.

tbx neither writes nor reads these files. (`tbx check` ignores files it does not know; to be confirmed with a test.)

## How it ships

- The skill texts move out of TypeScript strings into `agent-skills/<name>/SKILL.md` in the tbx repository, embedded in the bundle at build time (esbuild text loader), and added to the pack allowlist only through the bundle. They read as Markdown in review.
- `tbx agent-skill install` installs both skills; `tbx agent-skill remove [name]...` removes the named ones, or both. The same safety as today: only a link, or a folder whose `SKILL.md` has that name, is replaced or removed.
- Tests: both skills pass tbx's package check; descriptions within the budget; install and remove by name in a throwaway HOME; the public-repository scan covers `agent-skills/`.

## Decisions (owner, 2026-11-29)

1. `tbx agent-skill install` installs both skills; `install` and `remove` take names to choose.
2. The name is `toolbox-curate`.
3. The owner's two `AGENTS.md` files are written now, with the skill.
4. `tbx collection init` writes a starter `AGENTS.md` (examples to replace), so a new curator's agent has a place for conventions from the start.

Also: `tbx list --json` (toolboxes with their collection, plugins, access, size and what is unavailable; plugins in no toolbox), which the skill's first step uses.
