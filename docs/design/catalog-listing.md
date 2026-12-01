# The catalog: listing, review and the import gate (design note)

Status: **built**, 2026-11-30: every step is on `main`, and both collections are migrated (`CATALOG.md` and `sources.json` are gone). What the build settled differently from the text below is under "As built". Two outside reviews of 2026-11-30 agreed on its direction; where they differed, the choice is in "Decisions for the owner". A third review of this note found gaps a builder would have had to guess at (what a part is for a whole plugin and for a server, the gate as an invariant, the revision an import takes, the cutover); they are closed below.

The owner starts catalog management from scratch: no part of today's `CATALOG.md`, its parsers or the pending-stub flow is kept. The 17 existing entries are converted once (see "Migration").

## Why

Today the catalog is a Markdown ledger, `CATALOG.md`, in each collection. Commands read a few of its fields with patterns. That has failed in five ways:

1. **Imports bypass review.** `tbx import <id>` goes straight to `importInto` (`src/cli/recipes.ts`, "A known source id"); `importParts` never reads the catalog (`src/curation/edit.ts`). `tbx import <url> <paths>` checks only that the id's line exists, writes a `verdict: pending` stub when it does not, and imports either way (`src/cli/recipes.ts`, the `!label.known` branch). So a `skip` verdict can be bypassed today. Only `source add` (`src/cli/source.ts`) and the project-server check (`src/installation/plan.ts`, `loadServer`) read the verdict, and only to refuse `skip`.
2. **Three parsers.** `catalogEntries` and `catalogFacts` (`src/curation/catalog.ts`) and `loadServer` each read the Markdown their own way. `check` collects ids in a `Set`, so a duplicate id goes unreported.
3. **No typed queries.** `tbx catalog` filters by substring over entry text. Depth, license, check results and what changed upstream cannot be asked for.
4. **Freshness has holes.** `update` fetches and `outdated` compares only the ids in `sources.json`: 8 of the 16 public entries (MCP servers, tools, discovery-only collections) are never checked. When a diff fails, `catalogFreshness` treats it as an empty change list and reports "unchanged" (`src/curation/outdated.ts`, `changedPaths` with `getOrElse`).
5. **No unit smaller than a source.** A review, a verdict and a freshness check cover a whole repository. An entry such as `anthropic-skills` (19 skills, cataloged for discovery, none read closely) cannot say "this one part was read and approved, the others were only listed". Facts that tbx could compute (sizes, check results) sit in hand-written prose and cannot be refreshed without overwriting the owner's text.

## Goals

- Typed, deterministic queries: by category, depth, decision, license, maintainer, check result, upstream change, and what the collection took.
- Review depth per part: **listed** (facts tbx reads at a commit, no skill body read), **read** (an agent and the owner reviewed it), **tried** (dated trial).
- Freshness for everything cataloged, with honest `unknown` when tbx cannot tell.
- Discovery separate from import: nothing enters a recipe or a project server without an approval of exactly what is taken. One gate for every path that does that.
- Agent-friendly authoring: reviews are written by agents during a procedure, read in diffs.
- Public hygiene: no third-party skill text and no paid content in committed files.

Non-goals: a database, a query language, embeddings, background watchers, automatic categories or scores, a committed generated `CATALOG.md`.

## The model

**Entry**: one per upstream source or tool, with a stable `id`. It has a locator (where tbx fetches it), owner-written facts (categories, maintainer, license conclusion, why it is listed) and parts.

**Part**: the unit of review, approval and freshness. It is exactly what one recipe part takes, so the gate compares like with like:

- a skill folder (`skills/x`);
- for a plugin imported whole, each of its skills and each other entry it takes (`importParts` in `src/curation/edit.ts` writes one recipe part per skill and one per other folder or file, each with its own input, and `upgrade` moves them one at a time). `tbx catalog allow <id> <plugin-folder>` is shorthand that expands to those parts; the plugin folder itself is never a part;
- for an `mcp-server` entry, one part named `server`, whose input is `server:<digest>`: the digest of the collection's `servers/<id>.json` definition that `tbx mcp approve` already uses (`serverDigest` in `src/installation/server-review.ts`). The npm pin is inside that definition, so a pin bump changes the input;
- for a `tool` entry and any entry without fetchable content (`manual` or `remote` locator), one part named `.`, with no input. It can be reviewed and tried; it is never imported, so the gate never sees it.

Every entry therefore has at least one part. A part is identified by `<entry id>:<path>`. Paths are relative to the repository root, as recipe `path`s are, and must lie inside the entry's `scope`. The entry id is the `source` id that recipes name. A part's content at a revision is its **input**, the notation recipes already use (`git:<tree or blob id>`, or a vendor snapshot digest).

**Depth** is computed, never written:

| Depth | Holds when |
|---|---|
| `listed` | The part is in the entry's observed facts (`upstream.json`) and has no review. |
| `read` | The part has a review record: date, commit and the input that was read. |
| `tried` | It is `read`, and a trial record names this part. |

An entry shows counts per depth ("1 read, 18 listed").

**Decision** is separate from depth. Per part: `pending` (the default), `allow` or `deny`. An `allow` names the input it approves. A `deny` on the entry blocks all its parts.

Whether a part is in use is never written in the catalog. It is derived from recipes (`plugins/*/recipe.json` parts) and `servers/<id>.json`, as `tbx catalog` does today.

## Files

```text
catalog/
  categories.json            # category slugs, titles, one paragraph each
  overlaps/<job>.json        # one comparison across parts of several entries
  <id>/entry.json            # owner and agent: identity, locator, judgments per part (strict schema)
  <id>/review.md             # agent and owner: review prose; code never parses it
  <id>/upstream.json         # tbx only: facts observed at a commit, rewritten whole
```

Each `.json` file has a `$schema` and an Effect schema in `src/store/catalog-schema.ts`, next to the store's other file schemas (published by `npm run schemas`); the reader is on `Store`, the gate and the commands are in `src/curation/`, where the catalog already lives. Structs are strict here, unlike the store's other files: an unknown field is an error, so a typo cannot hide a judgment. In Effect 4 that is the parse option `onExcessProperty: "error"` at decode time (`node_modules/effect/dist/Schema.d.ts`); the JSON Schema generator takes the same option.

`entry.json` is written by the commands below or by hand (an agent during a review, or the migration); `tbx check` validates it either way. `upstream.json` is never written by hand.

### `entry.json`

```json
{
  "$schema": "https://…/catalog-entry.schema.json",
  "id": "illo",
  "title": "Illo",
  "kind": "skills",
  "locator": { "git": "https://github.com/tmchow/illo-skill", "ref": "main" },
  "access": "public",
  "maintainer": "Trevin Chow",
  "license": "MIT",
  "categories": ["graphic-design"],
  "listed": { "date": "2026-11-25", "note": "Editorial illustrations with a recurring mascot; no other image skill in the catalog." },
  "madeFor": [],
  "parts": {
    "skills/illo": {
      "summary": "Makes editorial illustrations around a recurring mascot, in 17 print styles, through an image model.",
      "portability": "portable",
      "flags": ["scripts", "network", "paid-api", "writes-outside-project"],
      "review": { "date": "2026-11-25", "commit": "75c352e…", "input": "git:…" },
      "decision": { "state": "allow", "input": "git:…", "commit": "75c352e…", "date": "2026-11-25", "basis": "review" }
    }
  },
  "trials": [
    { "date": "2026-11-25", "parts": ["skills/illo"], "commit": "75c352e…", "harness": "claude-code" }
  ]
}
```

Fields:

- `kind`: `skills`, `plugin`, `collection` (unrelated parts; never imported whole), `mcp-server`, `tool` (installed by hand, never by tbx).
- `locator`: one of `{git, ref?, scope?}`, `{npm}`, `{api}` (a vendor adapter), `{remote}` (a hosted MCP URL), `{manual}` (a web page; no freshness). `scope` restricts the entry to a folder.
- `access`: `public`, `premium` or `private`, as in `sources.json` today.
- `install`: for `mcp-server` only; `project` as today.
- `madeFor`: what the source states about a harness or model family, each with `evidence` (a path or field). Whether the skill really depends on it is a question for `read`.
- `parts.<path>`: present once a part has anything owner- or agent-written. `summary` is in our own words. `portability`: `portable`, `harness-specific` or `not-portable`. `flags` is a small closed set (`scripts`, `network`, `paid-api`, `writes-outside-project`, `credentials`, `unpinned-dependency`) so risky parts can be queried; the explanation goes in `review.md`. `decision`: `state`, the `input` and the `commit` it approves (an import takes that commit when the head differs; see "The import gate"), `date`, and `basis`: `review` (approved after reading that input) or `upgrade` (the owner confirmed an upstream change in `tbx upgrade`; nobody read the new input). `publisher`: in a copied collection, the publisher's decision, kept as a note (see "Several collections").
- `decision` at the top level: `deny` blocks every part; absent otherwise.
- `trials`: dated; what was observed goes in `review.md`.

### `review.md`

Own-words prose: what the source is, one `## <part path>` section per part read (what it does, portability, risks, dependencies), `## Trials` with dated observations, strengths and limitations. Agents draft it during review; the owner edits it. tbx shows it with `tbx catalog <id> --full` and never extracts facts from it. A part with a section but no `review` record in `entry.json` is still `listed`, and `check` warns.

### `upstream.json`

Written only by `tbx catalog add` and `tbx catalog refresh`, from the source cache (a git clone, or a vendor adapter's snapshot), never by hand. It is optional: an entry with a `manual` or `remote` locator has none, and a vendor (`api`) entry has none until `update` fetched a snapshot with a token and `refresh` ran. Without it, the parts are those named in `entry.json`, and their depth is computed the same way. `refresh` writes the file only when something other than `observed.date` and `observed.tbx` changed, so an unchanged source makes no diff.

```json
{
  "$schema": "https://…/catalog-upstream.schema.json",
  "observed": { "commit": "6a5e364…", "date": "2026-11-27", "tbx": "<version>" },
  "license": { "spdx": "Apache-2.0", "files": ["LICENSE"] },
  "packaging": { "manifests": [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"], "marketplaces": [".claude-plugin/marketplace.json"] },
  "parts": {
    "skills/gemini-frontend-design": { "kind": "skill", "name": "gemini-frontend-design", "input": "git:…", "files": 1, "lines": 245, "check": [] },
    "skills/deep-research": { "kind": "skill", "name": "deep-research", "input": "git:…", "files": 1, "lines": 21, "check": [] }
  },
  "claims": [{ "about": "madeFor", "value": "Gemini", "evidence": "skills/gemini-frontend-design/SKILL.md metadata.author" }]
}
```

It holds names, paths, inputs, sizes and **check codes** (the package check's problem codes, not their messages). It holds **no descriptions and no message text**: those are third-party words, and a premium source's must never reach a public collection. `tbx catalog --full` shows upstream descriptions from the local cache when the source is fetched.

### `categories.json` and `overlaps/<job>.json`

Categories are slugs (`ui-design`, `animation`) with a title and a paragraph, as the `## ` headings and their intro text are today. An entry may name several.

An overlap compares parts across entries once, instead of a link kept on both sides:

```json
{
  "$schema": "https://…/catalog-overlap.schema.json",
  "title": "Motion polish",
  "parts": ["emil-kowalski-skills:skills/improve-animations", "transitions-dev:skills/transitions-polish"],
  "others": ["the harness's built-in /code-review"],
  "note": "Two timing scales; Emil's rules win in the motion plugin."
}
```

`others` names things outside the catalog. References are checked by `tbx check`. An overlap refers only to entries of its own collection, so a public collection never reveals private parts.

## The import gate

One pure function in `src/curation/` (name it `authorizeImport`), called before anything is written, by every path that puts a part into a recipe or a project:

- `tbx import <id> <paths>` and `tbx import <url> <paths>`;
- importing a plugin folder whole, and recipes that follow an upstream plugin (`follows`) when a new skill appears there;
- `tbx upgrade`, for every part it would move to a new input;
- `tbx mcp add` and the planner's project servers (`loadServer`).

Contract:

- **In:** the collection that will hold the recipe or server, the entry id, and the expanded list of `{path, input}` actually taken: the recipe parts the operation would write (one per skill and per other entry of a plugin), or the server's `server:<digest>`.
- **Allowed when:** the entry exists **in that same collection**; it has no top-level `deny`; every requested part has `decision.state = allow` whose `input` equals the requested input (or the upgrade rule below applies).
- **Otherwise:** `import` and `mcp add` refuse the whole operation and name every path that failed and why ("not in the catalog: run `tbx catalog add`", "listed, not reviewed", "denied", "approved at another input"). Nothing is written. `upgrade` holds only the items that fail (a new skill in a followed plugin waits for `catalog allow`) and applies the rest, as it holds items that need review today.
- **Not its job:** whether a project may *run* an approved collection's MCP server. That stays `tbx mcp approve`, per user.

**The revision an import takes.** Today `importParts` reads every path at the cached head. With the gate, it takes the approved revision instead: if a part's input at the head equals its approved input, the head; otherwise the `decision.commit`, read from the cache (the clone keeps history; a missing object is fetched unless `--offline`). The recipe then records that commit, and `outdated` shows the part behind upstream like any other. So `tbx update` between a review and an import never blocks the import, and never sneaks in unread content.

**The invariant, not only the commands.** Recipes and `servers/<id>.json` are files that agents edit by hand, and a decision can change after an import. So the gate's rule is also checked over the whole collection:

- `tbx check` reports an **error** for every recipe part and every `servers/<id>.json` whose input has no `allow` at that input in the collection's catalog;
- `tbx build` (and `settle`, which every editing command runs) refuses a plugin with such a part, naming it; the planner refuses such a project server, as it refuses a skipped one today;
- `tbx catalog deny` on a part that a recipe takes refuses, and names the `tbx drop` (or `tbx mcp remove`) to run first. A denied part is therefore never in use.

There is no import before review: `tbx import` no longer writes stubs, and a source that is not in the catalog cannot be imported. A URL import of an unknown source refuses with the steps to take (`catalog add`, review, `catalog allow`).

The gate records the owner's intent; it cannot prove who read what. An agent that runs `catalog reviewed` and `catalog allow` back to back passes it. That is accepted: the records are in the collection's git history, and the procedure in `docs/sources.md` says who reviews.

`sources.json` is folded into the catalog in step 7 (the entry's locator and access replace it). Until then, `tbx catalog add` also writes the entry's line in `sources.json` (url or api, branch, access), so `import <id>` resolves the source as today, and `source add` refuses an id that has no catalog entry.

### Upgrades

The monthly pass must stay cheap: `tbx upgrade` applies "ready" changes (text only) after one confirmation, and changes that need review with `--reviewed` or the reviewer's recommendation. Requiring a fresh `read` review for every text change would end that.

So an upgrade the owner confirms **moves the approval**: the part's `decision.input` and `commit` become the new ones, with `basis: upgrade` and the date. Its `review` record stays at the input that was read. The same holds for a server whose pin `upgrade` bumps: its `server:<digest>` approval moves with `basis: upgrade`.

`basis: upgrade` means "the owner confirmed a class of change", not "someone read it". Text-only changes to a `SKILL.md` are exactly where instructions change, so the drift must be loud, not a footnote:

- `tbx upgrade` names every part whose approval it moves past an unread input;
- `tbx outdated` always lists them in their own group, "Approved without reading", with the number of upgrades since the review;
- `tbx catalog --decision allow --basis upgrade` lists them for a review pass.

A part that is new upstream (a new skill in a followed plugin, a new part of a collection) is never approved by an upgrade: it needs `catalog allow`.

## Commands

| Command | Writes | Does |
|---|---|---|
| `tbx catalog add <git-url> [--path <folder>] --category <slug> [--note <why>]` | new `catalog/<id>/`, and the line in `sources.json` until step 7 | Fetches (the network step), runs `discover` and the package check, writes `entry.json` (owner fields from the flags) and `upstream.json`. Refuses an existing id, a scope that overlaps an existing entry's scope in the same repository, and vendors without git. A vendor entry, a tool or a hosted server is written by hand; `refresh` adds facts where there are any. |
| `tbx catalog refresh <id>` | `upstream.json` | Rewrites the facts from the cache (clone or snapshot) at its current head. Offline; needs `update` first. |
| `tbx catalog reviewed <id> <path>... [--at <commit>]` | `entry.json` | Records a review of those parts at the cached head (or `--at`), with their inputs. The prose is in `review.md`. A plugin folder expands to its parts. |
| `tbx catalog allow <id> <path>...` / `deny` | `entry.json` | Records a decision at the reviewed input and commit. `allow` refuses a part that is not `read` at that input. `deny` refuses a part in use (see "The invariant"). `allow --publisher` accepts a copied collection's `allow`s for the parts named, or all with `--all`. |
| `tbx catalog tried <id> <path>... --harness <id>` | `entry.json` | Adds a trial record. |
| `tbx catalog [words] [filters] [--full] [--json]` | nothing | The query; see below. |

Every writing command prints what it changed and leaves the commit to the owner, like the editing commands today.

### Queries

```text
tbx catalog [words...] [--category <slug>] [--depth listed|read|tried] [--min-depth read]
  [--decision pending|allow|deny] [--basis review|upgrade] [--kind <kind>] [--license <spdx>] [--maintainer <text>] [--flag <flag>]
  [--check pass|fail] [--changed-since listed|review] [--taken|--not-taken]
  [--collection <name>] [--parts] [--full] [--json]
```

Filters on entry fields (category, license, maintainer, kind, collection, a top-level `deny`) apply to entries. Filters on part fields (depth, decision, basis, flag, check, changed-since, taken) keep the entries with at least one matching part. Since every entry has a part (`.` for tools and hosted servers), no entry drops out for lacking one. Rows are entries, each with its parts; `--parts` prints one row per matching part instead. Words match titles, ids, paths, summaries, notes and `review.md`. `--json` prints `{"schema": 1, "rows": [...]}`, sorted by collection, id and path. Each part row has `collection`, `id`, `path`, `categories`, `depth`, `decision`, `license`, `maintainer`, `flags`, `check`, `freshness` (against the listing and against the review) and `taken` (plugin and local name, or server id). Overlaps are listed by `tbx catalog --overlaps [words]`.

## Freshness

- `tbx update` (network) fetches every entry's locator once per repository or package: git locators as blobless fetches, npm packages' versions, vendor adapters with a token. `remote` and `manual` locators have no change signal and show `untracked`. `update` changes the caches only, never the collection.
- `tbx outdated` (offline) compares each cached head with the entry's `upstream.json` (parts added, removed or changed since listed; license files changed) and with each review's input (review drift), and reports approval drift after upgrades. A part is changed when its input differs; a commit elsewhere in the repository changes nothing. A part removed upstream that a recipe still takes is legitimate (it is kept, as today): `outdated` shows "removed upstream, kept", and `check` does not flag it.
- When the cache lacks the objects, or a diff fails, the answer is `unknown` or `not-fetched`, never `current`. Git keeps running with `GIT_NO_LAZY_FETCH=1`.

## Several collections

- An id lives in one of the owner's collections. The same id in two collections the user edits is a `check` error, matching the rule that a source lives in one collection, never both.
- A followed collection's entries are shown qualified by its name (`<collection>:illo`) and are the publisher's judgment. They never satisfy the gate of another collection: the gate reads only the collection that holds the recipe or the server definition. So a project server defined in a followed collection is checked against that collection's catalog, the publisher's approval, as the planner does today (`store.memberOf("server", id)` in `src/installation/plan.ts`), and the user's `tbx mcp approve` comes on top.
- A collection copied with `tbx import <collection-url>` keeps its catalog. Its decisions become `pending` with the publisher's decision kept as `publisher` on the part, so the new owner decides once per part (`tbx catalog allow` accepts them in bulk with `--publisher`). See open question 2.

## Public hygiene

- `entry.json` and `review.md` hold our own words; summaries are not copied descriptions.
- `upstream.json` holds no description and no check message.
- A premium entry may be listed in a public collection (names and paths, as today), never with content.
- Tests use synthetic fixtures (`test/support/helpers.ts`); a test asserts that `catalog add` on a fixture whose description holds a marker string writes no file that contains it.

## What goes away

`CATALOG.md` and its parsers (`src/curation/catalog.ts`, the Markdown reading in `plan.ts` and `source.ts`); the pending stub (`catalogStub`, `withStub` in `src/curation/import-url.ts`); `verdict`; the "a collection with a catalog reviews…" condition (every collection has a catalog: `collection init` creates `catalog/categories.json`); `sources.json` in step 7. The demo collection (`demo/`) gets catalog entries for its sources, with approvals, so `tbx verify` passes the gate.

## Migration

Convert all 17 entries (16 public, 1 private) once, with an agent and the new commands; no converter ships in tbx.

1. Categories from today's `## ` headings and intro paragraphs.
2. Per entry: `entry.json` from the Markdown fields; `review.md` from the prose (summary, parts, risks, notes, trial, strengths, limitations), rewritten where it quotes upstream text; `upstream.json` with `catalog refresh`.
3. Reviews: `catalog reviewed --at <the reviewed commit>` for parts the old entry read. Parts marked "not reviewed closely" stay `listed` (all of `anthropic-skills`).
4. Approvals: from the recipes and `servers/`. Every recipe part gets `allow` at the recipe's `input` and `revision`; every project server gets `allow` at its `server:<digest>`. If a recipe's input differs from the reviewed input, record the review at the old input and the approval with `basis: upgrade`: the drift then shows in `outdated`, which is true. No command writes an `upgrade` approval directly, so the migration writes these into `entry.json` by hand, and `tbx check` validates the result (the invariant must hold with no errors before the new bundle is used).
5. Denials: today's `verdict: skip` becomes a top-level `deny` (one entry today, `figma-mcp`).
6. `tried`: only Illo has a real trial record. Dated strengths without a trial do not make a part `tried`.
7. Overlaps from the `## Overlaps` bullets, one file each.
8. Rewrite the collection's `docs/sources.md` (entry form, review procedure, reviews) and the `toolbox-curate` skill (`agent-skills/`) for the new commands.

Estimate from the reviews: under a day of agent work, and two to four hours of owner decisions. Re-review only where evidence is weak or a recorded commit no longer resolves.

## Build order

**Cutover.** The owner runs tbx daily from the bundle. Once the gate is in it, every project server, every build and `tbx verify` refuse until the collections have catalogs. So steps 1 to 3 are built **on a branch**, together with the catalog of `demo/` and the catalog fixtures of `storeFixture` (`test/support/helpers.ts`), so the test suite stays green on the branch. The owner's bundle is not replaced until both collections are migrated and `tbx check` passes on them; then the branch lands, and steps 4 to 7 follow on `main`.

1. **Read model and writer.** Schemas (`src/store/catalog-schema.ts`), the reader on `Store` (typed entries, parts, overlaps, categories), and one writer for `entry.json` (canonical key order, so diffs stay small), which `upgrade` and the commands share. `check` problems: duplicate ids; unknown fields; unknown entry, category or overlap references; a part path outside its entry's scope; a `basis: review` decision whose input differs from its review's input (`basis: upgrade` is exempt); `review.md` sections for parts with no review record; and **the invariant** (every recipe part and project server has an `allow` at its input). A part that upstream removed but a recipe keeps is not a problem.
2. **The gate.** `authorizeImport`, its use on every path in "The import gate", the approved-revision import, and `build`, `settle` and the planner refusing parts without an `allow`. Black-box tests (bundle as subprocess, throwaway collections): `import <id>` and `import <url>` refuse `deny`, `pending`, `listed`, an allow at another input, an entry of another collection, and an unknown source, and each refusal leaves the collection's files byte-identical; an import after the head moved takes the approved commit; a whole plugin is approved per part, and stays approved after one of its skills is upgraded; `mcp add` and the planner refuse a server without `allow`; a hand-edited recipe part without `allow` fails `check` and `build`; `catalog deny` on a taken part refuses; an upgrade moves an approval only after confirmation, holds a new skill of a followed plugin and applies the rest.
3. **Writing commands:** `catalog add` (with the `sources.json` line), `refresh`, `reviewed`, `allow`, `deny`, `tried`. Then migrate both collections.
4. **Queries:** `tbx catalog` filters and the JSON envelope.
5. **Freshness:** `update` fetches every locator; `outdated` reports listing, review and approval drift; diff failures become `unknown` (with a test).
6. **Docs:** `docs/sources.md`, `toolbox-curate`, the `AGENTS.md` layout lines for `src/store/` and `src/curation/`.
7. **`sources.json` folded into the catalog:** builds, availability and the source cache resolve a recipe part's `source` through the entry's locator.

## As built

- **Check results are counts.** The package check has no problem codes, so `upstream.json` records `"check": {"errors": n, "warnings": n}` per part. Messages stay out (they can quote upstream text). `--check pass|fail` reads the error count.
- **No `claims` yet** in `upstream.json` (what a source states about a harness); `madeFor` is written by hand.
- **`catalog refresh` downloads file contents it lacks** (the caches are blobless, and sizes and the package check need the files), unless `--offline`. It writes `upstream.json` only when a fact changed.
- **`install: project` is recorded, not enforced:** the `allow` on the `server` part replaces the old condition.
- **`tbx import` has no `--in`:** a new source is listed with `tbx catalog add --in <collection>`, and an import goes to the collection that holds the source.
- **The demo collection** has no sources and no project servers, so it gets `catalog/categories.json` only. `tbx verify` approves its own throwaway slow server in its copy of the demo.
- **Queries:** every flag of "Queries". `--json` part rows have `freshness: {listed, review?}`, each `current`, `changed`, `removed`, `unknown`, `not-fetched` or `untracked` (a locator with no change signal, or a part `upstream.json` does not record). Text rows name only changes ("changed upstream since review").
- **Freshness** is computed offline from the cache with one `git ls-tree` per entry (`src/curation/freshness.ts`). `outdated` adds the review drift to each catalog row ("N read parts changed since the review"). A server's review is compared with the current definition's digest. `update` fetches what it fetched before (sources, server pins, vendor installers): an `npm` locator records no version to compare, so a tool on npm stays `untracked`, and a server's version is already covered by its pin.
- **Approval drift:** `outdated` shows each part approved on `basis: upgrade` with the date and commit of the approval and of the last review, not a count of upgrades.
- **Copied collections:** `tbx import <collection-url>` rewrites every decision of the copy's `entry.json` files to `pending` with the publisher's kept, and says how to accept them (`tbx catalog allow <id> --publisher --all`).
- **`sources.json` is gone (step 7).** `Store.sources` is derived from the catalog (`sourcesOf`): every entry with a git or `api` locator, except one denied as a whole, with the entry's `ref` as the branch and its `access` and `license`. Builds, availability, the cache and `update` are unchanged behind it. `tbx source add` is removed: `tbx catalog add <git-url>` lists a git source, `tbx catalog add --api <adapter> --id <id>` a paid one (it prints the vendor's notes). `tbx check` warns about a leftover `sources.json`; `import` of an entry denied as a whole says so.
- **Found while migrating:** a repository whose root is a plugin listed no parts (fixed in `observe`), and blob downloads from GitHub failed (`fetchObjects` now skips negotiation, as git's own lazy fetch does).
- **Tests:** `test/catalog.test.ts` (query, checks, gate, freshness), the gate cases in `test/import.test.ts`, `test/recipes.test.ts` (a new skill of a followed plugin is held), `test/upgrade.test.ts` (approvals move) and `test/vendor.test.ts` (a paid source reviewed without its text reaching the collection). Fixtures that are not about the catalog approve their upstream whole with `approveAll` (`test/support/fixtures.ts`), a test convenience.

## Code touchpoints

Read today's catalog or sources and will change: `src/curation/catalog.ts`, `src/cli/catalog.ts`, `src/curation/outdated.ts` (`catalogFreshness`, `outdatedRows`), `src/cli/outdated.ts`, `src/cli/source.ts`, `src/cli/recipes.ts` (import), `src/curation/edit.ts` (`importParts`), `src/curation/import-url.ts` (stubs), `src/installation/plan.ts` (`loadServer`), `src/curation/check.ts`, `src/cli/upgrade.ts` (`update`, `upgrade`), `src/store/store.ts` (`catalog`, `sources`), `src/store/schema.ts` (`Source`), `src/store/init.ts`, `src/store/errors.ts` (`CatalogMissing`), tests `catalog`, `outdated`, `import`, `install`, `security` and `test/support/helpers.ts` (`storeFixture`), `demo/`, `agent-skills/toolbox-curate/SKILL.md`. Reuse: `discover` and `inspect` (`src/packages/`), the source cache and `listFiles` (`src/acquisition/`), recipe `input` ids.

## Decisions for the owner

1. **Storage:** per entry `entry.json` + `review.md` + tool-owned `upstream.json`; categories and per-job overlaps as their own files; no generated Markdown. **Recommended.** (One review preferred YAML for prose next to each part; tbx has no YAML dependency and its schemas publish as JSON, and prose reads best in Markdown.)
2. **Unit and states:** the part is the unit, and it is exactly what one recipe part takes (a whole plugin is approved per part; a server is `server:<digest>`; tools are `.`); depth (listed, read, tried) computed; decision (pending, allow, deny) recorded per part with the input and commit it approves. **Recommended.**
3. **No import before review:** stubs go; an unknown source cannot be imported. **Recommended.**
4. **One gate** for import by id or URL, whole plugins, followed plugins, upgrades, `mcp add` and project servers; the entry must be in the collection that holds the recipe; an import takes the approved commit when the head moved. **Recommended.**
5. **The gate is an invariant:** `check` errors and `build` and the planner refuse when a recipe part or server has no `allow` at its input; a part in use cannot be denied before it is dropped. **Recommended.**
6. **Upgrades move approvals** after the owner's confirmation (`basis: upgrade`), keep the review at its input, and list "Approved without reading" on every `outdated`; new parts always need `allow`. **Recommended.**
7. **Cutover on a branch:** steps 1 to 3 with `demo/` and test fixtures; the bundle is replaced only after both collections are migrated and pass `check`. **Recommended.**
8. **No third-party text committed:** no descriptions or check messages in `upstream.json`; summaries in our own words. **Recommended.**
9. **Freshness:** `update` fetches every locator and writes only caches; `outdated` is offline and says `unknown` when it cannot tell. **Recommended.**
10. **Collections:** duplicate ids across the owner's collections are errors; followed entries are shown qualified and never satisfy another collection's gate; a copied collection's decisions start `pending`. **Recommended.**
11. **Migration:** convert all 17 entries, re-review only weak evidence; `anthropic-skills` becomes all `listed`. **Recommended.**
12. **`sources.json` folded into the catalog** as the last step. **Recommended.**
13. **First listing after migration:** `gemini-demolab` with `catalog add`. The earlier proposal's scoped Anthropic `frontend-design` entry is dropped; it is a part of `anthropic-skills`. **Recommended.**

## Open questions

1. **Casual users of tbx.** With no import before review, someone outside the owner's procedure must run `catalog add`, `reviewed` and `allow` before an import. tbx has no npm release yet, so this note does not add a shortcut. If one is wanted later, it should be explicit and recorded (an `allow` with `basis: unreviewed`, warned by `check`), never a silent stub.
2. **Copied collections.** Is bulk acceptance (`catalog allow --publisher`) enough, or should a copied collection's approvals stand until the new owner revokes them? The recommendation above is the safer default.
3. **Category slugs vs today's headings.** Some headings (`Collections`, `MCP servers`) are kinds, not jobs. The migration moves those entries to job categories and leaves the kind in `kind`.
