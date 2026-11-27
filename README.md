# toolbox

`tbx` installs curated **toolboxes** of agent skills and MCP servers into a project, for Claude Code, Codex and Kimi Code.

A toolbox is a named set of plugins for a kind of work, such as UI polish or writing. You keep a **collection**: a git repository of recipes that says which skills to take from which sources (public git repositories, or vendors you have a membership with), pinned to the versions you reviewed, plus your own adjustments. `tbx` builds the plugins locally from the recipes and installs them into each project that pins a toolbox. No third-party skill is redistributed: each user fetches their own copies.

## Status

Early. This is a rewrite, in TypeScript with [Effect](https://effect.website), of a private tool that has been in daily use. What works today:

```sh
tbx collection init --dir <dir>               # a new, empty collection
tbx source add <id> --url <git-url>           # a source (or --api <adapter> for a paid one)
tbx import <source> <path>... --into <plugin> # take skill folders into a plugin's recipe
tbx adapt | move | drop ...                   # adjust and rearrange recipes
tbx create <toolbox> --plugins <a,b>          # toolboxes: named sets of plugins
tbx build                                     # build plugins from their recipes, locally
tbx list | skills | catalog | outdated        # read a collection
tbx status                                    # what is installed in a project
```

Installing into projects follows next, with every change journaled so that an interrupted install can be recovered.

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

The CLI is bundled into one file, `dist/tbx.mjs`, with no runtime npm dependencies. The tests run that bundle as a subprocess against throwaway projects. With `LEGACY_TOOLBOX` set to the legacy CLI, they also compare its output with the legacy tool's.

## License

MIT. The bundle includes Effect (MIT); see `dist/THIRD_PARTY_LICENSES.txt` after a build.
