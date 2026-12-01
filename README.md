# toolbox

`tbx` installs curated **toolboxes** of agent skills and MCP servers into a project, for Claude Code, Codex and Kimi Code.

A toolbox is a named set of plugins for a kind of work, such as UI polish or writing. You keep a **collection**: a git repository of recipes that says which skills to take from which sources (public git repositories, or vendors you have a membership with), pinned to the versions you reviewed, plus your own adjustments. `tbx` builds the plugins locally from the recipes and installs them into each project that pins a toolbox. No third-party skill is redistributed: each user fetches their own copies.

## Use

```sh
npm install -g @mvellandi/toolbox            # the command is tbx

# A collection: a git repository of recipes (no skill content)
tbx collection init --dir ~/toolbox-collection
export TOOLBOX_COLLECTION=~/toolbox-collection
tbx catalog add <git-url> --category <slug>   # list a source (or --api <adapter> --id <id> for a paid one)
tbx source fetch <source>                     # what a source offers: its plugins and skills
tbx catalog reviewed <source> <path>...       # after reading the parts; then allow them:
tbx catalog allow <source> <path>...          # nothing is imported without an allow
tbx import <source> <path>... --into <plugin> # take skill folders, or a whole plugin folder, into a plugin's recipe
tbx create <toolbox> --plugins <a,b>          # a toolbox: a named set of plugins
tbx update && tbx upgrade                     # fetch, then apply upstream changes you (or a reviewer: --review) read
tbx check                                     # is the collection consistent? (offline; fits CI)
tbx agent-skill install                       # skills for your agents: `toolbox` (a project's state), `toolbox-curate` (organize collections)

# A project
tbx use <toolbox>...                          # install and pin (.agents/toolbox.json; commit it)
tbx sync                                      # make the project match its pin (also in new worktrees)
tbx mcp add <server>                          # project MCP servers from the collection's servers/
tbx doctor                                    # what is out of date or untrusted
tbx clear
```

Every command has `--help`; `check`, `doctor`, `import`, `build`, `outdated`, `list`, `skills`, `catalog` and `status` also print JSON with `--json`. `tbx build`, `adapt`, `move`, `drop`, `outdated`, `catalog`, `list`, `skills`, `status`, `trust`, `recover`, `report`, `verify` and `agent-skill` cover the rest.

**Skills and plugins.** A skill is a folder with a `SKILL.md` ([Agent Skills](https://agentskills.io)). Every plugin in a collection is an [Agent Plugins 1.0](https://agent-plugins.org/specification) plugin. `tbx import` takes skill folders, an Agent Plugin whole, or a harness plugin (a folder with manifests for Claude Code, Codex, Cursor and others): from a harness plugin it takes the skills, the folders they link to and the license files, and leaves out what only one harness uses. A plugin imported whole is followed: `tbx outdated` lists what is added to it upstream, and `tbx upgrade` takes it after review. `tbx build` checks every built plugin, so a recipe that would install badly fails there. Collection files carry a `$schema` ([schemas/](schemas/)), so an editor completes and checks hand edits.

**How a project changes.** `tbx` plans every change against the project as it is and refuses before writing anything (an unmanaged file in the way, two plugins with the same skill, a harness config it cannot read). Then a journaled writer applies the plan: on a failure it undoes what it wrote, keeping any file that changed meanwhile, and a killed run is finished or undone by the next command (`tbx recover` when that is ambiguous). What it installed is recorded in `.agents/toolbox.receipt.json`.

**Harnesses.** Claude Code, Codex and Kimi Code get the plugins, MCP servers and workspace trust. Every harness that reads `AGENTS.md` gets a short section that asks the agent to check its skills and tools against `.agents/toolbox.md` and to report gaps (`tbx report`). How each harness behaves is undocumented in places and changes between releases; [docs/harnesses.md](docs/harnesses.md) lists every fact `tbx` relies on, how it was verified, and with which version, and `tbx verify` checks them again (one model call per harness and scenario).

The collection format is described in [docs/design/collection-format.md](docs/design/collection-format.md); installing in [docs/design/install.md](docs/design/install.md).

## Paid sources

Some skill vendors serve their skills to paying members over an API. For these, `tbx` has **adapters** (`adapters/`): small data files that say where your token goes and how to read the vendor's response. No vendor code runs.

Adapters are an unofficial convenience, not affiliated with or endorsed by the vendors. They only arrange a vendor's skills into your toolboxes, and give no access to anything:

- **Buy your own membership.** Learn about each vendor on its home page (listed in [adapters/README.md](adapters/README.md) and printed by `tbx catalog add --api`), and get your own license and token there.
- **Your token stays yours.** `tbx source token <id>` keeps it in your system's credential store (the macOS Keychain, or the Secret Service on Linux). `tbx` sends it only to the vendor host you approved, refuses redirects, and never writes it to a file, a log or the output.
- **Your download is your own, authorized one.** No vendor content is in this repository or in any collection; each user fetches with their own token.
- **Adapters can break** when a vendor changes its API, and a vendor can ask for its adapter to be removed.

## Reviewing upstream changes with a model

`tbx upgrade` applies text-only changes after one confirmation, and asks you to read the rest (`--preview --diff`, then `--reviewed`). With `--review`, a reviewer reads every changed skill (and every change to a plugin the collection follows) first, and only what it recommends is applied; a newer MCP server version still needs `--reviewed`. A hold, no answer, a timeout or a part it may not receive stays out, also with `--yes`. A part whose diff tbx cannot show whole (a binary file, a diff over 60,000 characters), or whose license file changed, is held for you before any reviewer sees it. The upstream text is fenced as untrusted, the reviewer gets no tools or files, and a model reviewer gets one part per call.

Configure one in `~/.config/toolbox/config.json` (`tbx reviewer show` prints what is set):

```json
{
  "review": {
    "provider": "openrouter",
    "model": "<fast model>",
    "escalate": { "pi": { "model": "<provider/model>", "thinking": "high" } },
    "confidence": 0.8,
    "dataCollection": "deny",
    "send": { "premium": [], "private": [] }
  }
}
```

The fast model decides `apply` or `hold` for each part, with a probability. A hold, an apply under `confidence`, or a part that changes anything but Markdown (code, a license, a new host, `SKILL.md` frontmatter) goes to the `escalate` reviewer once, and the reviewer that decided explains its verdict. `escalate` is another OpenRouter model id, or [pi](https://github.com/badlogic/pi-mono) with a model and a thinking level: pi runs with no tools, session, MCP servers, skills or context files, one part per call, and can use a subscription it is signed in to, so escalations cost no API money. A part goes only where every reviewer of the chain may receive it. A description it proposes goes into the recipe only in its own words (and never for a premium source). With `dataCollection: "deny"` (the default), OpenRouter routes only to providers that do not keep or train on requests; some models are then unavailable. Each run prints its model calls, tokens and cost. `tbx reviewer token openrouter` stores the API key in the credential store (or set `OPENROUTER_API_KEY`). A part from a premium source goes only to a local command reviewer unless `send.premium` names the provider; a private source's part goes nowhere unless `send.private` does. Instead of a provider, `{"reviewer": {"command": [...]}}` runs a local command that reads a prompt file and answers with JSON. `npm run eval` measures models on synthetic changes (it calls them, so it costs money).

## Requirements

Node.js 22.19 or later, on macOS or Linux. Git for the commands that fetch sources. For paid sources on Linux, `secret-tool` (libsecret).

## Development

```sh
npm ci
npm run check    # typecheck, bundle into dist/tbx.mjs, size budget, tests
```

The CLI is bundled into one file, `dist/tbx.mjs`, with no runtime npm dependencies. It is written in TypeScript with [Effect](https://effect.website). The tests run that bundle as a subprocess against throwaway projects and collections.

`npm run check` makes no live model calls. The [testing workspace](test/workspace/README.md) covers offline terminal comparisons and opt-in agent journeys. `npm run eval` and `npm run ux:agent` call models.

## License

MIT. The bundle includes Effect (MIT) and smol-toml (BSD-3-Clause); see `dist/THIRD_PARTY_LICENSES.txt` after a build.
