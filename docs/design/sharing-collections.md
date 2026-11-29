# Sharing collections

Status: decided, 2026-11-29. The owner's decisions plus two outside reviews, which are kept in the owner's private collection.

## The model

A collection holds recipes for building plugins. A toolbox selects plugins for a project.

| Level | What it is |
| --- | --- |
| Packages | Skills, MCP servers and Agent Plugins, as the specs define them. |
| Sources | Where packages live: skill repositories, plugin marketplaces, paid vendors. |
| The collection | The user's index: the sources, the recipes (picks and adjustments), the toolboxes, the servers and review notes. It holds no skill content. |

**Terms:**
- A **plugin** is what the collection builds. An upstream Agent Plugin is a package in a source.
- In a project, the **pin** (`.agents/toolbox.json`) names the toolboxes, and the **receipt** records what this machine installed.
- Builds fetch skill content from upstream on the user's machine. tbx installs what the user has access to.

**The npm comparison** holds for packages and sources, with two limits, which `--help` states:
- tbx has no registry service.
- A copied collection doesn't follow its origin. There is no `npm update` for collections.

## Decisions (owner, 2026-11-28 and 2026-11-29)

1. **One collection per user.** Collections are independent: no layering, no meta collection.
2. **Access belongs to sources:** `public`, `premium` (paid, needs a token) or `private` (personal: never published).
3. **The polite install:** install what is available, say what was left out and how to get it, and point to `tbx list`.
4. **Sharing is an export.** The owner keeps one complete, private collection. A public copy is generated from it, reviewed and pushed by the owner.
5. **`tbx import <url | name>` is the one entry point,** for collections and sources alike. It creates a collection when there is none.
6. **Known collection names.** A fresh tbx knows one name, `tbx`, the owner's public collection, and mentions it wherever the user has no collection yet.
7. **Three repositories, each with its own concerns,** developed independently:
   - `mvellandi/toolbox`: the CLI;
   - `mvellandi/toolbox-private`: the owner's complete collection;
   - `mvellandi/toolbox-public`: the exported public collection.

   Each holds its own notes and plans, and the owner keeps the public ones respectful.
8. **Security is designed in from the first version,** for the owner and for others (section E).

## A. Access and availability

**`access` in `sources.json`:**

| Value | Meaning |
| --- | --- |
| `public` | Anyone can fetch it. The default. |
| `premium` | Paid; needs a token. This is the default for a source with an `api` (vendor adapter). |
| `private` | Not published. Always set by hand, never guessed. Git logins make a private repository look public, and a wrong guess would publish its URL. |

`tbx check` warns when a source's `license` is `proprietary` and its `access` is `public`.

**Derived access:** a plugin's access is the set of its parts' access, with authored plugins counted as `public`. A toolbox's access is the union of its plugins' access.

**Availability is a local fact, checked offline:**

- **premium:** available when the source's token is stored.
- **private:** available when the source cache has the recipe's commit.
- **A failed fetch is an error, not "unavailable".** An outage, a digest mismatch and a rejected token are each reported as what they are.

**The install:**

- Builds what is available and leaves out the rest, with a message:
  > Installed ui-new. 4 premium skills from aiforui were left out (no token). Get access at https://aiforui.dev, then `tbx source token aiforui` and `tbx sync`. See everything in the collection with `tbx list`.

  The link is the adapter's `vendor.home`.
- **Private parts left out are reported the same way.** Export removes private material, so only the owner and the owner's machines ever see these messages.
- **A plugin that would break** without a missing part is skipped whole, with a message. For example, a remaining skill links to a skill that was left out.
- **A toolbox with nothing available** is reported as skipped.
- **The receipt records what was left out,** so `status` reports it without the network.
- **`tbx sync --complete`** (and `install --complete`) fails before writing anything if something would be left out. It is meant for teams and CI.
- **When a token is added later,** `sync` installs the newly available parts. The build key includes the parts left out.

**`tbx list`** shows toolboxes and plugins with their access, marks what is unavailable, and filters with `--access`.

## B. `tbx import <url | name> [paths...] [--into <plugin>]`

### B1. Resolving the argument

1. **An argument with `/` or `:`** is a URL.
2. **Otherwise, a known source id** (today's `tbx import <source-id> ...` keeps working).
3. **Otherwise, a collection name.**
   - The shipped names: today only `{ "tbx": "https://github.com/mvellandi/toolbox-public" }`.
   - Users may add names under `collections` in their config. A config name never overrides a shipped one.
   - `source add` warns when a new source id matches a collection name.

Before writing anything, tbx prints what the argument resolved to: the kind, the URL and the commit, and "from your config" when that applies.

**The hint.** Wherever no collection is found, tbx says:
> No collection yet. A curated one is available: `tbx import tbx`. Or start empty with `tbx collection init`.

It appears in the error of every command that needs a collection, in `doctor`, and at the end of `--help`. There is no install-time message: npm hides `postinstall` output, and install scripts are a security smell.

### B2. What the import does

A tbx collection has `toolbox-collection.json` at its root. A malformed one is a collection error: tbx does not fall back to treating the repository as a source.

| It holds | No collection yet | A collection exists |
| --- | --- | --- |
| A tbx collection | **Copy it** (B3). | **Refused for now:** "You already have a collection. Merging comes later." |
| A source | Create an empty collection, then as on the right. | Add the source if it is new, then import (B4). |

### B3. Copying a collection

- The copy is fixed at the commit tbx printed. It gets:
  - a new `id`;
  - a fresh git repository with one commit ("From <url> at <commit>");
  - `from: { url, commit }` as a record.
- **Paths and symbolic links are validated** before anything is written.
- **Adapters are not copied.** The copy uses tbx's own adapters (section E).
- **Every MCP server in the copy starts as "needs review"** and is enabled only after the user approves it (section E).
- Its catalog notes are the publisher's opinions, and the copy keeps them as they are.
- Then tbx runs `tbx check` and prints the next steps:
  - `tbx source token <id>` for each premium source;
  - `tbx list`;
  - `tbx install <toolbox>` in a project.

**Deferred: merging into an existing collection.** When it comes:
- It plans against a fixed commit and applies all at once.
- Names are compared per kind. Plugins and toolboxes may share a name.
- Identical items are reused.
- A source with the same URL is reused only when its access and adapter also match.
- The only resolution is skipping: `--skip-conflicts`, plus `--dry-run`.
- An incoming toolbox that needs a skipped plugin is skipped too, all the way down its dependencies.
- "Same content" compares normalized recipes, ignoring `importedAt` and `output`.
- Rename, replace and interactive prompts come later still.

### B4. Importing a source

What is inferred:

| Needed | From |
| --- | --- |
| source id | The repository name; on a clash, the owner and the name. |
| branch, commit | The default branch and its newest commit. |
| license | The `LICENSE` file (common licenses recognized by their text), else a plugin manifest's `license`, with where it was found. Otherwise unknown, and nothing is recorded. |
| access | Not inferred: `public` unless the user says otherwise. |
| contents | Skills, plugins and MCP servers, from their files (`src/packages/inspect.ts`). |
| target plugin | `--into`. Without it, an imported plugin keeps its name, and loose skills go into a plugin named after the source. |

- **With no paths,** tbx lists what the repository holds and writes nothing.
- **In a collection with a catalog,** importing selected paths adds a catalog stub:
  - it has `verdict: pending`, the URL, the license evidence, what was found, and the commit;
  - the source and its plugins show as "pending review" in `list` and `check`;
  - the owner can build and try them locally;
  - export refuses while any entry is pending;
  - approving an MCP server is separate from the catalog verdict.

### Built (step 4)

`src/curation/import-url.ts`, `src/store/names.ts`, the `import` command in `src/cli/recipes.ts`.

- **The repository is looked at first.** It is cloned blobless into the source cache as `.import-<hash>.git`; for a new source, that clone becomes the source's cache.
- **Your own names** go in the config as `"collections": { "<name>": "<git url>" }`.
- **Where a copy goes:** the location tbx would look for a collection (`--store`, `TOOLBOX_COLLECTION`, the config, `~/toolbox-collection`). It must be new or empty.
- **The copy's commit** uses the user's git identity. Without one, the files stay uncommitted, and tbx says so.
- **Recognized licenses:** MIT, Apache-2.0, BSD-3-Clause, BSD-2-Clause, ISC, MPL-2.0, GPL-3.0, AGPL-3.0, Unlicense and CC-BY-4.0, from a root `LICENSE`, `LICENCE` or `COPYING` file, else the `license` of a plugin manifest.
- **The pending stub** goes under a `## Pending review` heading at the end of `CATALOG.md`. `check` warns about it.

## C. `tbx collection export --public <dir>`

Writes a public mirror of the collection into a clean staging directory. The mirror is generated, and nobody edits it by hand.

**Copied (an allowlist):**

- `toolbox-collection.json` (with its own `id`, and `exportedFrom` recording the private collection's id);
- `sources.json`, `toolboxes/`, `plugins/`, `servers/`, `CATALOG.md`, `README.md`;
- the paths listed under `publish` in `toolbox-collection.json`, which is where the public notes and plans go.

Everything else stays home, including whatever lands at the root later.

**Removed from the copy:**

- private sources and their recipe parts;
- the adjustments for those parts;
- plugins left empty, and their entries in toolboxes;
- toolboxes left empty;
- catalog entries for private sources.

Then tbx checks that every remaining reference resolves.

**Authored plugins and standalone servers** have no source to derive access from, so they are exported only when `publish` names them.

**Refusals:**

- while any catalog entry is pending;
- while a source has no `access`, when the first export is run against a collection that predates this field.

**Printed for the owner's review:**

- the catalog entries of premium sources, and the recipe descriptions and summaries of premium skills, which paraphrase paid material;
- every deletion relative to the previous export, so that a source made private visibly leaves.

It does not commit or push. Earlier public git history stays public.

Built (step 3): `src/curation/export.ts`. Every source needs an explicit `access` before the first export. The leak scan reports names written as code: a private source id exactly (`` `skills` ``), a plugin or toolbox left out also as a path (`` `mp/...` ``).

## D. The owner's setup

- **`mvellandi/toolbox-private`:** today's `mvellandi/toolbox-collection`, renamed. It stays complete and private.
  - The `skills` source gets `access: private`.
  - Private notes and plans (`plan.md`, `NOTES.md`, `docs/reviews/`) move to `private/`. With an allowlisted export, that folder is just for order, not for safety.
  - Public notes are listed under `publish`.
  - The local folder can stay `~/toolbox-collection`.
- **`mvellandi/toolbox-public`:** the export, reviewed and pushed by the owner. It is the target of the name `tbx`.
- **Before the first push:** read the premium entries and descriptions that the export lists, and read the public notes for tone.
- **Note:** `mvellandi/skills`, the source of `mp`, is a public GitHub repository. `private` keeps it out of the export, but the repository can still be found.

## E. Security

Collections and sources are untrusted input. These are the rules:

| Rule | Protects | Status |
| --- | --- | --- |
| Collections are data: references, recipes, notes. Importing runs no code. | everyone importing | holds today |
| Tokens are kept in the system credential store, never in files. | token owners | holds today |
| A token goes only to a host the user approved for that source. | token owners | holds today |
| Adapters come from tbx releases. A collection's own `adapters/<id>.json` is honored only in a collection the user created (not an imported copy), and import never copies one. New vendors arrive as reviewed pull requests to tbx. | token owners | built: an imported collection is one whose `toolbox-collection.json` records `from`; `check` warns about its `adapters/`, and about a collection adapter that replaces one of tbx's |
| An MCP server in an imported collection is "needs review" until the user approves its command, arguments, URL and requested environment variables. The same holds when any of these change upstream. | everyone importing | built: `tbx mcp approve <id \| plugin/server>` records the definition's fingerprint per collection (`$XDG_STATE_HOME/toolbox/servers.json`); a held server is reported at install, in `status` and in the receipt, and `--complete` refuses |
| Import prints the resolved kind, URL and commit before writing, and validates paths and links. | everyone importing | new |
| Config names never override the shipped `tbx` name. | everyone importing | new |
| Export uses an allowlist, refuses while reviews are pending, and lists premium text for review. | the publisher | new |
| `private` is never guessed. | the publisher | new |
| Offline commands never touch the network. Availability is checked locally. | everyone | holds today |
| `--complete` fails instead of installing partly. | teams, CI | built |

## Order of work

1. **A:** `access`, availability, the polite install, `--complete`, `list`.
2. **E:** the adapter restriction and MCP server approval. These come before any import.
3. **C:** export.
4. **B:** name resolution and the hint, then importing a source (B4), then copying a collection (B3).
5. **D:** the owner's setup and first publish.
6. **Later:** merging into an existing collection.

Each step gets black-box tests with synthetic fixtures.
