# Skills and plugins: one package model (design note)

Status: **decided**, 2026-11-27: the owner took every recommendation. Built; see "As built" at the end for what the real sources changed.

## The question

How does tbx tell a skill from a plugin, in a source and in a collection? And can a plugin imported whole be kept current like any third-party source, including skills added to it later?

## What tbx does today

There is no single type. Six places each recognize skills and plugins their own way:

| Where | A skill is | A plugin is | Checks |
|---|---|---|---|
| `import` | a folder with `SKILL.md` at its root | a folder with `plugin.json` (since `7d63412`) | skill name pattern; links inside the folder; `plugin.json` is JSON |
| `source fetch`, `outdated` (catalog rows) | any path ending in `SKILL.md` | not recognized | none |
| vendor fetch | a response entry with a `SKILL.md` file | not recognized | names, relative paths |
| `build` | a part whose root has `SKILL.md` | the collection's own `plugin.json` | the frontmatter exists |
| `use` / `sync` (planner) | `skills/<dir>/SKILL.md` | a built plugin folder | `$schema`, plugin name, skill `name` equals its folder, a description, `mcp.json` shape |
| `list`, `skills`, `status` | `skills/<dir>/SKILL.md` | `plugin.json` (tolerant schema) | none |

So a skill that `import` accepts can still fail at `use`: a `SKILL.md` without a description is imported and built, and only the planner refuses it. `source fetch` lists every `SKILL.md` it finds and says nothing about how the source packages them.

## What the sources really ship

The sources in the cache, at their current commits:

| Source | Manifests | Skills |
|---|---|---|
| `mvellandi/skills` | `plugins/mp/plugin.json` (Agent Plugins 1.0) | 5 |
| compound-engineering | `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `.agy/`, `.devin-plugin/` manifests; marketplaces | 46 |
| illo | `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `.grok-plugin/`, `gemini-extension.json`; marketplaces | 1 |
| mattpocock-skills | `.claude-plugin/` manifest and marketplace | 39 |
| pstack (cursor/plugins) | one `.cursor-plugin/plugin.json` per plugin folder; marketplaces | 175 |
| emil-kowalski-skills, transitions-dev | none: plain skill folders | 20, 5 |

Only the owner's own repository uses the Agent Plugins spec. The rest are plain skill folders, or harness plugins: one folder with a manifest per harness, which share a `skills/` folder ([Agent Skills](https://agentskills.io) format) and add harness-only parts (`commands/`, `agents/`, `hooks/`).

## Proposal

### 1. One package model, as Effect schemas

A new module `src/packages/` holds the formats as `Schema`s and one pure function that inspects a folder in memory (the `Folder` type that git sources, vendor snapshots and disk folders already share):

- `SkillFrontmatter`: the Agent Skills spec. `name` is 1 to 64 characters (lowercase letters, digits and single hyphens) and equals the folder name. `description` is 1 to 1,024 characters. `license`, `compatibility`, `metadata` and `allowed-tools` are optional. Harness fields such as `disable-model-invocation` are kept and named in a note, never rejected. The frontmatter parser stays the current one, which reads the YAML subset that skills use; the schema validates what it returns.
- `PluginManifest`: the Agent Plugins 1.0 manifest, in full (`$schema`, `name`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords`, `extensions`). Strict when tbx writes one, tolerant when it reads one.
- `McpConfig`: the plugin's `mcp.json`.
- `HarnessManifest`: only what tbx reads from a harness manifest (`name`, `version`, `description`, `license`, `author`), for each known location: `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`, `gemini-extension.json` and others as they appear.

`inspect(folder)` returns one of:

- `Skill`: `SKILL.md` at the root, with its decoded frontmatter.
- `AgentPlugin`: `plugin.json` at the root, with its skills (each a `Skill`), `mcp.json` and other entries.
- `HarnessPlugin`: one or more harness manifests, with the skills in `skills/`; its other entries are sorted into portable (shared folders that a skill links to, license and notice files) and harness-only (`commands/`, `agents/`, `hooks/`, manifests).
- `Folder`: none of these.

Each comes with a list of problems: `{ severity: "error" | "warning", path, message }`. An error stops an import or an install; a warning is reported.

`discover(paths)` lists the packages in a source tree: plugin roots first, then skills outside every plugin root. Marketplace files are listed as such, not followed.

Every place in the table above uses these. `source fetch` then prints a source by package:

```
compound-engineering at 1a2b3c4: 1 harness plugin (Claude Code, Codex, Cursor, ...), 46 skills
  plugin compound-engineering (.claude-plugin, .codex-plugin, ...)
    skills/ce-noslop        (imported: writing/skills/ce-noslop)
    ...
  harness-only, not portable: commands/ (12), agents/ (8), hooks/
```

`build` decodes each built plugin as an `AgentPlugin` before caching it, so a recipe that would install badly fails at build, not at `use`.

What the collection makes stays the same: every collection plugin is an Agent Plugin. Skills from any source are packed into one, and harness-only parts are left out (rule 3 of the source procedure).

### 2. Following a plugin imported whole

A recipe that came from a whole plugin records it:

```json
{
  "follows": { "source": "skills", "path": "plugins/mp", "revision": "<commit whose manifest was last taken>" },
  "parts": [ ... ]
}
```

`import` writes `follows` when it takes a plugin folder: an Agent Plugin, or a harness plugin's portable parts. Then:

- **`outdated`** inspects that folder at the newest commit and compares it with the parts:
  - a skill or entry added upstream is a new item, class **needs review**;
  - one removed upstream is class **kept** (`tbx drop` removes it);
  - a changed upstream `description` in the manifest is a **needs review** item for the collection's `plugin.json`.
- **`upgrade`** applies these like any change that needs review: after you read them (`--reviewed`), or after the reviewer recommends them (`--review`). An added part gets its revision, input and output like an imported one.

Every source gets the same treatment, the owner's own included (owner, 2026-11-27). For `mp` this means: add a skill in `mvellandi/skills`, push, then `tbx upgrade mp --reviewed`.

A recipe without `follows` works as today: its parts move, and new upstream skills show only in the catalog row of `outdated`.

`follows` is not in the build key: it changes no file in a build. The `mp` recipe got it once, by hand.

### 3. Taking a harness plugin

`tbx import <source> <harness-plugin-folder> --into <name>` takes:

- each skill in `skills/`;
- each root folder that a skill links to (`../../references/...`), since the skills need it;
- license and notice files.

It leaves the rest out and lists it. The new `plugin.json` gets the name, version, description, license and author of the first harness manifest found, in the order Claude Code, Codex, Cursor, then others; `--into` names it.

## Other Effect and developer-experience improvements

These are separate from the package model. Each one is small.

1. **Problems as data, rendered once.** Every command uses the same `Problem` type and one renderer, in place of the six `describe` and `refuse` helpers. `import`, `build` and `doctor` get `--json`.
2. **JSON Schemas for the collection files.** These would be generated from the Effect schemas: `recipe.json`, `toolboxes/*.json`, `servers/*.json`, `sources.json` and `toolbox-collection.json`. `collection init`, `migrate` and the commands that write them set `$schema`, so an editor completes and checks a hand edit, before `tbx adapt` runs.
3. **`tbx check`.** It validates the whole collection offline and changes nothing:
   - every file decodes;
   - toolboxes name existing plugins;
   - skill names are unique;
   - description budgets are kept;
   - every plugin builds.
   It fits CI in the collection repository, and an agent can run it after a hand edit.
4. **One wrapper for collection commands.** Commands repeat `(effect, { store }) => provide(effect, store)` and the `Effect.gen(function*() { return yield* Store })` workaround. A `collectionCommand(name, flags, handler)` would provide the store, git and secrets layers and render errors.
5. **Fast tests for pure modules.** The package model, recipe and settle logic would be tested in-process from TypeScript. Today every test runs the bundle in a child process. The end-to-end tests of the commands stay.
6. **Traces on request.** `TBX_TRACE=1` prints the spans that `Effect.fn` already names (git commands, fetches, builds) with their times. It helps when a fetch is slow. Optional.

## Decisions for the owner

1. The package model, with its four kinds, and its use in every place in the table. **Recommended.**
2. `follows` on recipes of plugins imported whole: additions are reviewed like every other source's, the owner's own included. **Recommended.**
3. Harness plugins: skills, the folders they link to, and license files. **Recommended.** The alternative is skills only.
4. Which of the six improvements to do. **Recommended:** 1 to 5 now, and 6 when a slow fetch needs it.

Order of work after approval: the package model (with fast tests, item 5), then `follows`, then harness plugins, then items 1 to 4.

## As built (2026-11-27)

Checking `discover` against the sources in the cache changed three things:

- **A `plugin.json` without the Agent Plugins `$schema` is a harness manifest.** Compound Engineering ships one at its root for other harnesses. A plugin is an Agent Plugin only when its `plugin.json` names `https://agent-plugins.org/` in `$schema`; a built collection plugin must always be one.
- **A manifest can list its skills.** Matt Pocock's Claude Code manifest lists `./skills/engineering/<name>` folders in `skills`, and leaves some out. A harness plugin's skills are those its manifests list, or else every skill folder below `skills/`, at any depth. A skill nested deeper than `skills/<name>` is placed at `skills/<name>`. `import` warns that its links to root folders may need one `../` less.
- **Test fixtures look like plugins.** `discover` lists plugin folders without skills only as a count.

`follows` records the revision whose manifest was last taken, so that a changed description is reported once. `update` and `upgrade` download the files of followed folders at both revisions, so that `outdated` can compare them offline.
