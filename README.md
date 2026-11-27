# toolbox

`tbx` installs curated **toolboxes** of agent skills and MCP servers into a project, for Claude Code, Codex and Kimi Code.

A toolbox is a named set of plugins for a kind of work, such as UI polish or writing. You keep a **collection**: a git repository of recipes that says which skills to take from which sources (public git repositories, or vendors you have a membership with), pinned to the versions you reviewed, plus your own adjustments. `tbx` builds the plugins locally from the recipes and installs them into each project that pins a toolbox. No third-party skill is redistributed: each user fetches their own copies.

## Use

```sh
npm install -g @mvellandi/toolbox            # the command is tbx

# A collection: a git repository of recipes (no skill content)
tbx collection init --dir ~/toolbox-collection
export TOOLBOX_COLLECTION=~/toolbox-collection
tbx source add <id> --url <git-url>           # or --api <adapter> for a paid source
tbx import <source> <path>... --into <plugin> # take skill folders, or a whole plugin folder, into a plugin's recipe
tbx create <toolbox> --plugins <a,b>          # a toolbox: a named set of plugins
tbx update && tbx upgrade                     # fetch, then apply upstream changes you reviewed

# A project
tbx use <toolbox>...                          # install and pin (.agents/toolbox.json; commit it)
tbx sync                                      # make the project match its pin (also in new worktrees)
tbx mcp add <server>                          # project MCP servers from the collection's servers/
tbx doctor                                    # what is out of date or untrusted
tbx clear
```

Every command has `--help`. `tbx build`, `adapt`, `move`, `drop`, `outdated`, `catalog`, `list`, `skills`, `status`, `trust`, `recover`, `report`, `verify` and `agent-skill` cover the rest.

**How a project changes.** `tbx` plans every change against the project as it is and refuses before writing anything (an unmanaged file in the way, two plugins with the same skill, a harness config it cannot read). Then a journaled writer applies the plan: on a failure it undoes what it wrote, keeping any file that changed meanwhile, and a killed run is finished or undone by the next command (`tbx recover` when that is ambiguous). What it installed is recorded in `.agents/toolbox.receipt.json`.

**Harnesses.** Claude Code, Codex and Kimi Code get the plugins, MCP servers and workspace trust. Every harness that reads `AGENTS.md` gets a short section that asks the agent to check its skills and tools against `.agents/toolbox.md` and to report gaps (`tbx report`). How each harness behaves is undocumented in places and changes between releases; [docs/harnesses.md](docs/harnesses.md) lists every fact `tbx` relies on, how it was verified, and with which version, and `tbx verify` checks them again (one model call per harness and scenario).

The collection format is described in [docs/design/collection-format.md](docs/design/collection-format.md); installing in [docs/design/install.md](docs/design/install.md).

## Paid sources

Some skill vendors serve their skills to paying members over an API. For these, `tbx` has **adapters** (`adapters/`): small data files that say where your token goes and how to read the vendor's response. No vendor code runs.

Adapters are an unofficial convenience, not affiliated with or endorsed by the vendors. They only arrange a vendor's skills into your toolboxes, and give no access to anything:

- **Buy your own membership.** Learn about each vendor on its home page (listed in [adapters/README.md](adapters/README.md) and printed by `tbx source add --api`), and get your own license and token there.
- **Your token stays yours.** `tbx source token <id>` keeps it in your system's credential store (the macOS Keychain, or the Secret Service on Linux). `tbx` sends it only to the vendor host you approved, refuses redirects, and never writes it to a file, a log or the output.
- **Your download is your own, authorized one.** No vendor content is in this repository or in any collection; each user fetches with their own token.
- **Adapters can break** when a vendor changes its API, and a vendor can ask for its adapter to be removed.

## Requirements

Node.js 22.19 or later, on macOS or Linux. Git for the commands that fetch sources. For paid sources on Linux, `secret-tool` (libsecret).

## Development

```sh
npm ci
npm run check    # typecheck, bundle into dist/tbx.mjs, size budget, tests
```

The CLI is bundled into one file, `dist/tbx.mjs`, with no runtime npm dependencies. It is a rewrite, in TypeScript with [Effect](https://effect.website), of a private tool that was in daily use. The tests run that bundle as a subprocess against throwaway projects. With `LEGACY_TOOLBOX` set to the legacy CLI, they also compare its output with the legacy tool's.

## License

MIT. The bundle includes Effect (MIT) and smol-toml (BSD-3-Clause); see `dist/THIRD_PARTY_LICENSES.txt` after a build.
