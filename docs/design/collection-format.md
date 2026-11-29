# Collection format (design note)

Status: **decided**, 2026-11-27. The owner accepted the recommendations on all five questions (see the end). Phase 3 builds on it.

## The idea in one paragraph

A **collection** is a git repository of recipes. It names sources, says which folders to take from each at which version, and how to adjust them (names, descriptions, summaries). It holds **no skill content**. `tbx build` turns the recipes into plugins in a local **cache**, fetching from the sources with the user's own access. Projects install from the cache. So a collection can be public even when it uses paid sources, and every user fetches their own copies.

## Where things live

| Place | Holds | Shared? |
|---|---|---|
| **Collection** (a git repository, anywhere) | `toolbox-collection.json`, `sources.json`, `toolboxes/`, `servers/`, `plugins/<name>/{plugin.json, recipe.json}` (or an authored plugin as a plain folder), `adapters/`, `CATALOG.md` | Yes: commit and push, public or private |
| **Cache** (`$XDG_CACHE_HOME/toolbox`, default `~/.cache/toolbox`) | `sources/<id>.git` (blobless clones), `sources/<id>.snapshots` (vendor snapshots), `builds/<plugin>/<key>/` (built plugins), `npm.json` | No. Rebuilt from the collection, except vendor snapshots (see "Paid sources") |
| **State** (`$XDG_STATE_HOME/toolbox`, default `~/.local/state/toolbox`) | Recovery journals, token-to-host approvals | No |
| **Config** (`$XDG_CONFIG_HOME/toolbox/config.json`) | Which collection is active; the model reviewer | No |
| **Secrets** | Vendor tokens: macOS Keychain, Linux Secret Service | No |
| **Project** | Pin `.agents/toolbox.json` (committed), receipt and installed copies (git-ignored) | The pin only |

**Finding the collection:** `--collection <dir>`, else `TOOLBOX_COLLECTION`, else `collection` in the config file. `--store` and `TOOLBOX_STORE` stay as aliases during the switch, and a legacy store is still read (phase 2 code) until it is migrated.

## Files

### `toolbox-collection.json`

```json
{ "format": 1, "id": "c-7f3a9e", "name": "My toolboxes" }
```

- `format`: the layout version. A CLI that does not know the format refuses to write and says which CLI version reads it.
- `id`: stable and random, made by `tbx collection init`. A project's receipt records it, so `tbx` can tell when a project was installed from another collection.

### `sources.json`

Unchanged from today, minus `protected`:

```json
{ "sources": {
  "example-skills": { "url": "https://github.com/example/skills", "license": "MIT" },
  "paid-vendor": { "api": "paid-vendor", "license": "proprietary" }
} }
```

`access` says who can fetch a source: `public` (the default), `premium` (paid, needs a token; the default with `api`) or `private` (personal, never published). An install leaves out the parts this user cannot have and says so (`docs/design/sharing-collections.md`, section A).

`protected` existed for the push guard. With no content in any repository it has no job left. `license` stays as a recorded fact, shown by `catalog` and `outdated`.

### `toolboxes/<name>.json`

Today's `definitions/<name>.json`, renamed so that the folder says what it holds. Content unchanged: `{ "name", "description", "plugins": [...] }`.

### `servers/<id>.json`

Unchanged. A new or changed command, URL or package counts as "needs review" in `upgrade`, like new code in a skill (decision, answer 5).

### `plugins/<name>/plugin.json`

The plugin's own manifest (Agent Plugins 1.0): `name`, `version`, `description`, `license`. `build` copies it into the built plugin. `upgrade` bumps `version` when a part changes, as today.

### `plugins/<name>/recipe.json`

Replaces today's `upstream.json` and `adapt.json`, which always travel together: `move` and `drop` carry both, and `adapt` reads both.

```json
{
  "about": "Why this plugin is put together this way (today's adapt.json about).",
  "parts": [
    {
      "source": "example-skills",
      "path": "skills/engineering/tdd",
      "to": "skills/test-first",
      "revision": "0123456789abcdef0123456789abcdef01234567",
      "input": "git:89abcdef0123456789abcdef0123456789abcdef",
      "output": "t0:0123456789abcdef",
      "importedAt": "2026-11-26"
    }
  ],
  "names": { "prototype": "test-first" },
  "descriptions": { "test-first": "Replacement description." },
  "summaries": { "test-first": "Red-green loop at agreed seams" }
}
```

- `to` replaces `local`. It is any path in the plugin, not only `skills/<name>`, so a whole folder such as `scripts/` can be taken too (needed for plugins like `mp`, whose skills use shared scripts at the plugin root). A different last segment is the rename (today recorded only as `local`).
- `revision`: the git commit, or for a vendor source the snapshot it was taken from (a local identifier; see "Paid sources").
- `input`: what was taken, as a digest: the git tree id of the folder at `revision` (`git:`), or the blob id for a single file such as `LICENSE`. A tree id depends only on the files, their names and modes, so every clone agrees on it, and so does every machine that stores the same vendor content in its snapshot repository. This is new; today only the output is recorded.
- `output`: the digest of the built folder. `t0:` is today's `hash` (the first 16 hex digits of the legacy tree hash), carried over unchanged so that migration can check its own work. New builds write `t1:`: SHA-256 over each file's mode (file, executable, link), path, length and contents, in path order.
- `descriptions` and `summaries`: today's `descriptions` and `shorts`.
- `names`: kept from today's `adapt.json`. It maps a skill mentioned in backticks or bold to the one that replaces it (for example a vendor's `prototype` to the imported `quick-prototype`), across the whole plugin. Renames of imported parts are not listed here: `build` derives them from `to`.
- Link rewrites between plugins are not stored. `build` derives them from the whole collection, as `import` and `move` do today.

**Only declarative adjustments.** Every edit in today's provenance is a description replacement or a link rewrite, and no imported skill has a local edit. So `build` can rebuild every skill exactly, and the recipe has no patches. A skill that needs real changes is forked: copied into one of the owner's own skill repositories (when its license allows), changed there, and imported from there.

### `adapters/<id>.json`

Vendor adapters as data. The ones the CLI ships live in the CLI repository's `adapters/`. A collection may add its own in the same format, and a collection's adapter wins for its id. Each file names the vendor, its home page, where to buy a membership, its terms, the request (host, path, where the token goes) and how to read the response. Phase 3 defines the format, with the notes for users (plan, phase 3).

### Authored plugins

A plugin folder without `recipe.json` is authored: it is read as it is, like a legacy store's plugin. Migration copies the legacy store's authored plugins (`mp`, `demo-tools`) this way, so the migrated collection works at once. Plugins the owner maintains then move to the owner's skills repository and are imported from it (decision 3).

### `CATALOG.md`

Unchanged, at the collection root.

## Build

`tbx build [<plugin>...]` makes each plugin in the cache:

1. For each part, get the upstream folder at `revision`: from the git cache (fetching when needed), or from the newest vendor snapshot.
2. Compare it with `input`. A different input means `drifted` for a vendor source, or a broken cache for a git source.
3. Copy the parts to their `to` paths; set `name` in each renamed skill's frontmatter; apply `descriptions`; rewrite links between plugins.
4. Add `plugin.json`. Compute the output digest and compare it with `output`.
5. Store the plugin under `builds/<plugin>/<key>/`. The key is a digest of everything the build reads: `plugin.json`, each part's source, path, `to` and revision, `names`, `descriptions`, and where sibling skills of the same sources live. So a changed recipe never finds a stale build, and reading a plugin needs no pointer: commands compute the key and read that folder, or say "not built, run `tbx build`". Summaries, `about` and recorded digests do not change the build and are not in the key.

Each part is reported as `exact` (input and output match), `drifted` (the input changed: re-review, as in `upgrade`) or `blocked` (no access, for example a missing token, or the revision is no longer anywhere). `sync` runs `build` for plugins the cache lacks. `outdated` and `upgrade` work as today, on recipes instead of plugin copies.

## Paid sources

Vendors serve only their latest content, so a snapshot commit is a local identifier, and no other machine can fetch that revision. The `input` digest is what makes a vendor part checkable anywhere. On a new machine, or after the cache is lost (no backup: owner, 2026-11-27), `build` fetches the current content with the user's token. If it matches `input` the part is `exact`; otherwise it is `drifted` and goes through review like any upgrade.

## Migration from today's store

`tbx collection migrate --from ~/toolboxes --to <dir>`:

- writes `toolbox-collection.json`, `sources.json` (without `protected`), `toolboxes/` (from `definitions/`), `servers/` and `CATALOG.md`;
- writes `plugin.json` and `recipe.json` for each plugin that has `upstream.json`. `input` digests come from the source cache; a part whose revision is missing from the cache is listed;
- builds every migrated plugin and compares each output with the old `hash`, listing `exact` and anything else;
- copies plugins without provenance (`mp`, `demo-tools`) as plain folders and lists them: they are authored, not imported. `mp` then moves to the public skills repository (`mvellandi/skills`) and is imported from it. `demo-tools` becomes the synthetic test fixture that `verify` uses.

The old store is not changed. It is archived after phase 5 (`mvellandi/toolboxes` stays private).

## Decisions (owner, 2026-11-27)

1. **One `recipe.json` per plugin** replaces `upstream.json` and `adapt.json`: they hold one fact set and always change together.
2. **`definitions/` is renamed `toolboxes/`**, so the folder says what it holds.
3. **Authored plugins such as `mp`** are imported from the owner's skills repository (`mvellandi/skills`) like any source, taking whole folders where needed (`scripts/`, `references/`). Editing `mp` means: change it there, commit, then `tbx upgrade` in the collection. A local-folder source tracked at its working tree can come later if the commit step feels slow.
4. **The collection is a new repository**, `mvellandi/toolbox-collection`, cloned to `~/toolbox-collection`. `~/toolboxes` stays as the archive.
5. **The collection is private until the release.** It holds no skill content and nothing secret, but private is the safe default; making it public is a later choice.

## Addendum (2026-11-27): importing a whole plugin

`tbx import <source> <plugin-folder> --into <name>` takes an Agent Plugin (a folder with `plugin.json`) whole, as one part per skill (`skills/<name>`) and one part per other entry at its root (`scripts/`, `references/`, `LICENSE`, `mcp.json`...), each placed at the same path. A part can be a single file. The new plugin's `plugin.json` is upstream's, with the collection's name; its version then moves as described above. A skill or folder added upstream later is not picked up by `upgrade`; import it into the plugin by its path. Only `skills/` parts take part in link rewriting between plugins.
