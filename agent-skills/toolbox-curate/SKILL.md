---
name: toolbox-curate
description: Organize the user's tbx collections (sources, recipes, plugins and toolboxes) with the `tbx` command. Use when the user asks to add, move, split, rename, drop or review skills, plugins or toolboxes, to build or trim a toolbox together with them in a draft, or to bring a collection up to date with upstream.
---

# Curating tbx collections

`tbx` is a command on `PATH`. It installs toolboxes of agent skills into projects, from collections the user keeps in git. This skill is for changing those collections. Change them with `tbx` commands, not by editing files around them, except where a step below says to edit a file.

## Start

1. `tbx collection list`: the collections tbx reads, in order. A line starting with `followed:` is someone else's collection, read-only.
2. Read the `AGENTS.md` at the root of the collection you will change, if it has one. It holds the owner's conventions (what goes where, naming, sizes) and wins over this skill on those.
3. `tbx list --json` (toolboxes, their plugins, access and size, plugins in no toolbox) and `tbx check`. Report problems that `check` finds before you change anything.

## The model

- A **collection** is a git repository with `toolbox-collection.json`, `toolboxes/`, `plugins/`, `servers/` and `catalog/`.
- The **catalog** (`catalog/<id>/entry.json`, `review.md`, `upstream.json`) lists sources and judges them per **part** (a skill folder, each part of a plugin, `server` for an MCP server). A part is `listed`, `read` (a review record) or `tried`, and its decision is `pending`, `allow` or `deny`. Nothing is imported, built or installed as a project server without an `allow` at exactly its input, in the catalog of the collection that holds it.
- A **source** is a catalog entry with a git locator (an upstream repository) or an `api` locator (a paid vendor reached through an adapter); recipes name it by its id. Its **access** is `public` (anyone can fetch it), `premium` (needs the user's own token) or `private` (the owner's alone).
- A **plugin** is built from a **recipe** (`plugins/<name>/recipe.json`): parts taken from sources at a pinned revision, plus declarative adjustments (`descriptions`, `summaries`, `names`). Nothing upstream is edited in place; a skill that needs real changes is forked into the user's own repository and imported from there.
- A **toolbox** (`toolboxes/<name>.json`) is a named list of plugins with a description. Projects install toolboxes, not plugins.
- **Several collections** are read together. A name means the first collection's item; `check` reports a name used twice. Every edit goes to the collection that holds the item; a new item goes to the first collection the user edits, or to `--in <collection>`.

## Tasks to commands

| Task | Command |
|---|---|
| What exists | `tbx list --json`; `tbx skills --toolbox <t> --json` (skills with summaries); `tbx catalog <words> --json` (cataloged sources and their parts, including what was not imported; `--depth`, `--decision`, `--taken` and more filter) |
| List a new source | `tbx catalog add <git-url> --category <slug> [--path <folder>] [--note <why>]` (fetches, records facts; approves nothing). A paid source: `tbx catalog add --api <adapter> --id <id> --category <slug>`, then `tbx source token <id>`, `tbx source fetch <id>` and `tbx catalog refresh <id>` |
| Review parts | read them, write `catalog/<id>/review.md` in your own words (never quote a premium source), then `tbx catalog reviewed <id> <path>...`; the user decides: `tbx catalog allow <id> <path>...` or `tbx catalog deny` |
| Add skills from a cataloged source | `tbx import <source> <path>... --into <plugin>` (`--as` renames the one skill); refused unless every part taken is allowed |
| Split or regroup a plugin | `tbx move <plugin> <skill>... --into <plugin>` (creates the target when new; same collection only) |
| Remove skills | `tbx drop <plugin> <skill>...` |
| Rename a skill | change the last segment of the part's `to` in the recipe, then `tbx adapt <plugin>` |
| Reword a skill's description or summary | set it under `descriptions` or `summaries` in the recipe, then `tbx adapt <plugin>` |
| New toolbox | `tbx create <toolbox> --plugins a,b --description "..."` |
| Change a toolbox | `tbx add-plugin` / `tbx remove-plugin <toolbox> <plugin>`; its description is edited in `toolboxes/<name>.json` |
| Upstream changes | `tbx update` (fetch, report), `tbx outdated --json`, then `tbx upgrade --preview`; apply with `tbx upgrade --yes` after the user approved (it commits; `--no-commit` leaves the changes). With `--review` the configured reviewer (`tbx reviewer show`) reads every changed part and only what it recommends is applied; show the user its verdicts before `--yes`. An applied upgrade moves the part's approval without a review ("Approved without reading" in `tbx outdated`); a part new upstream waits for `tbx catalog allow` |
| MCP servers | `tbx mcp list`, `tbx mcp add` |

Each command's details are in `tbx <command> --help`. Read it before a command you have not run in this session.

## Rules

- **Read with `--json`, show the user the printed text.** When a command refuses, report its message and the next step it names; do not work around it by editing files.
- **Never change a followed collection** or anything under `~/.cache`. To change someone else's collection, the user copies it (`tbx import <url>` with no collection, or a fork).
- **Access.** A premium source's skill text is the vendor's: never copy it into a file, a commit or a message. A public collection holds public and premium sources only; private sources and anything personal go in a private collection.
- **Toolbox size.** `tbx list` shows the description characters of each toolbox and flags one too big to combine with another. Prefer smaller toolboxes that combine.
- **Plugins in no toolbox** are reported by `tbx list`: add each to a toolbox or drop it.
- **Ask first** before dropping skills the user did not name, removing a source, or upgrading what needs review.
- **Approvals are the user's.** You may record that you read a part (`tbx catalog reviewed`); run `tbx catalog allow` or `deny` only when the user decided.

## Drafting a toolbox with the user

To build or trim a toolbox together with the user ("make a small review kit from design"), use a **draft** instead of editing `toolboxes/`: a private local selection you both revise, which the user saves.

1. **Show the user the view.** Run `tbx draft --view` in the background (it keeps running) and read the `Draft view` link it prints. If your host has a browser the user sees, open the link there; otherwise run `tbx draft --view --open` instead, which opens the user's default browser. The link works once: the page exchanges it for the user's own access. Never click, type or save on that page yourself: what happens there is the user's.
2. **Open a draft.** `tbx draft '<json>' --json`, one request per call, every request with `"v":1`:
   `{"v":1,"op":"open","request":"<new id>","collection":"<collection id>","intent":"copy","base":"<toolbox>","target":"<new name>","goal":"<the user's goal, in their words>"}`. The collection id is `id` in its `toolbox-collection.json`. `intent` is `new`, `copy` (a new toolbox from `base`) or `edit` (change `base` itself). Keep the returned `draft` id and `revision`.
3. **Find and compare.** `find` (`query`, optional `"scope":"candidate"` for cataloged skills not yet imported) returns up to ten matches with ids. `compare` (`ids`) places them beside the draft on the page and changes nothing. `candidate` (`expected`, `candidate`) tells why an unimported skill can or cannot be used.
4. **Suggest, don't decide.** For any choice the user has not stated, `propose` with `expected` (current revision), a new `request` id, `changes` (`[{"op":"remove","id":"s..."}]` or `add`) and a one-sentence `reason`. The user accepts or dismisses it on the page. **A choice the user makes in chat** ("drop 2 and 4") is also a proposal, with their words as the `reason`: ask them to accept it on the page, which records it as their own choice that later sessions cannot override. `edit` (same fields) applies a change directly but leaves it unprotected: keep it for small steps the user asked you to just do.
5. **When the user points.** "Number 3" means the third row of the results you are both looking at: `point` with a new `request` id, that result's `view` token, its `ids` in the order shown, and `"at":3` (several rows: `"at":[2,4]`). Pass the returned `focus.token` as `focus` in the `propose` or `edit` that acts on it, with changes that name no `id` (`[{"op":"remove"}]` acts on every row pointed to). A change to the list then refuses it rather than hitting the wrong skill. A refused reference (`stale-view`, `stale-focus`) means the list moved: ask again rather than guess.
6. **Stay current.** Every change needs `expected`. On `stale`, `resume` (`draft`) and look at what changed before retrying; never resend a change the user's own edit replaced. `protected` and `dismissed` mean the user already decided: do not ask again unless the facts changed.
7. **Before saving.** `impact` (`draft`, `expected`) lists what the toolbox will contain; `preview` names the exact file it writes. Ask the user to save from the page. Saving, undo, redo, accept, dismiss and discard are the user's, on the page; the command refuses them for you (`forbidden`).
8. **Another session.** Drafts outlive sessions. `{"v":1,"op":"list"}`, then `resume` returns the goal, selection, the user's choices, open proposals, blockers and `names` for every skill id it mentions.

After a saved toolbox ages, `{"v":1,"op":"maintenance","toolbox":"<name>"}` previews what upstream changes would do to it without changing anything.

## Finish

1. `tbx check`; fix what it reports, or tell the user what is left.
2. `git status` and `git diff --stat` in each changed collection.
3. Tell the user what changed, per collection, and which projects need `tbx sync` (commands print it).
4. Commit only when the user asks, one commit per collection. Push only when the user asks.

## Sessions

A session keeps the skills it started with. After a toolbox changes, a project gets it with `tbx sync`, and a new session there sees it.
