---
name: toolbox-curate
description: Organize the user's tbx collections (sources, recipes, plugins and toolboxes) with the `tbx` command. Use when the user asks to add, move, split, rename, drop or review skills, plugins or toolboxes, or to bring a collection up to date with upstream.
---

# Curating tbx collections

`tbx` is a command on `PATH`. It installs toolboxes of agent skills into projects, from collections the user keeps in git. This skill is for changing those collections. Change them with `tbx` commands, not by editing files around them, except where a step below says to edit a file.

## Start

1. `tbx collection list`: the collections tbx reads, in order. A line starting with `followed:` is someone else's collection, read-only.
2. Read the `AGENTS.md` at the root of the collection you will change, if it has one. It holds the owner's conventions (what goes where, naming, sizes) and wins over this skill on those.
3. `tbx list --json` (toolboxes, their plugins, access and size, plugins in no toolbox) and `tbx check`. Report problems that `check` finds before you change anything.

## The model

- A **collection** is a git repository with `toolbox-collection.json`, `sources.json`, `toolboxes/`, `plugins/`, `servers/` and `CATALOG.md`.
- A **source** is an upstream repository, or a paid vendor reached through an adapter. Its **access** is `public` (anyone can fetch it), `premium` (needs the user's own token) or `private` (the owner's alone).
- A **plugin** is built from a **recipe** (`plugins/<name>/recipe.json`): parts taken from sources at a pinned revision, plus declarative adjustments (`descriptions`, `summaries`, `names`). Nothing upstream is edited in place; a skill that needs real changes is forked into the user's own repository and imported from there.
- A **toolbox** (`toolboxes/<name>.json`) is a named list of plugins with a description. Projects install toolboxes, not plugins.
- **Several collections** are read together. A name means the first collection's item; `check` reports a name used twice. Every edit goes to the collection that holds the item; a new item goes to the first collection the user edits, or to `--in <collection>`.

## Tasks to commands

| Task | Command |
|---|---|
| What exists | `tbx list --json`; `tbx skills --toolbox <t> --json` (skills with summaries); `tbx catalog <words> --json` (reviewed sources, including what was not imported) |
| Add skills from a known source | `tbx import <source> <path>... --into <plugin>` (`--as` renames the one skill) |
| Add a new source | `tbx import <git-url> <path>...` (adds the source and a catalog stub to fill in), or `tbx source add <id> --url ...` (`--api <adapter>` for a paid one) |
| Split or regroup a plugin | `tbx move <plugin> <skill>... --into <plugin>` (creates the target when new; same collection only) |
| Remove skills | `tbx drop <plugin> <skill>...` |
| Rename a skill | change the last segment of the part's `to` in the recipe, then `tbx adapt <plugin>` |
| Reword a skill's description or summary | set it under `descriptions` or `summaries` in the recipe, then `tbx adapt <plugin>` |
| New toolbox | `tbx create <toolbox> --plugins a,b --description "..."` |
| Change a toolbox | `tbx add-plugin` / `tbx remove-plugin <toolbox> <plugin>`; its description is edited in `toolboxes/<name>.json` |
| Upstream changes | `tbx update` (fetch, report), `tbx outdated --json`, then `tbx upgrade --preview`; apply with `tbx upgrade --yes` after the user approved (it commits; `--no-commit` leaves the changes) |
| MCP servers | `tbx mcp list`, `tbx mcp add` |

Each command's details are in `tbx <command> --help`. Read it before a command you have not run in this session.

## Rules

- **Read with `--json`, show the user the printed text.** When a command refuses, report its message and the next step it names; do not work around it by editing files.
- **Never change a followed collection** or anything under `~/.cache`. To change someone else's collection, the user copies it (`tbx import <url>` with no collection, or a fork).
- **Access.** A premium source's skill text is the vendor's: never copy it into a file, a commit or a message. A public collection holds public and premium sources only; private sources and anything personal go in a private collection.
- **Toolbox size.** `tbx list` shows the description characters of each toolbox and flags one too big to combine with another. Prefer smaller toolboxes that combine.
- **Plugins in no toolbox** are reported by `tbx list`: add each to a toolbox or drop it.
- **Ask first** before dropping skills the user did not name, removing a source, or upgrading what needs review.

## Finish

1. `tbx check`; fix what it reports, or tell the user what is left.
2. `git status` and `git diff --stat` in each changed collection.
3. Tell the user what changed, per collection, and which projects need `tbx sync` (commands print it).
4. Commit only when the user asks, one commit per collection. Push only when the user asks.

## Sessions

A session keeps the skills it started with. After a toolbox changes, a project gets it with `tbx sync`, and a new session there sees it.
