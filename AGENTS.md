# Working on tbx

Rules and lessons for agents working in this repository. The rewrite's plan and decisions live in the owner's private collection (`~/toolbox-private/private/plan.md`, and `private/reviews/261127-effect-rewrite/decision.md` there); read them before starting a phase.

## Commands

- `npm run check`: typecheck (TypeScript 7, unused code is an error; the draft view is a second project with the DOM types, `src/draft/view/tsconfig.json`), the JSON Schemas are current (`npm run schemas` writes `schemas/` from the Effect schemas), bundle (`dist/tbx.mjs`), size budget, the npm pack allowlist (`scripts/check-pack.mjs`), tests. Run it before every commit.
- When a change alters what tbx prints (messages, summaries, hints, interactive screens), also run `npm run ux:capture && npm run ux:compare` and report what changed at each checkpoint. It is free and offline. It needs the workspace dependencies once: `npm ci --prefix test/workspace`. A difference you intended is accepted by the owner (`npm run ux:baseline -- --replace`); don't replace the baseline yourself unless asked.
- `npm test` and `npm run check` use fixtures and fake providers. Run `npm run eval` (model reviewer evals) or `npm run ux:agent` (live agent journeys) only when the owner asks, because they call models. `npm run ux:agent:report` reads saved runs without model calls. See the [testing workspace README](test/workspace/README.md) for recordings, baseline comparisons, and agent tasks.

## Rules

- **Public repository.** No skill content from the owner's collection, no paid or third-party skill text, no personal paths or private project names, in code, tests, fixtures or commits. Test fixtures are synthetic (`test/support/helpers.ts`). Scan with `grep -rn -i --exclude-dir=node_modules --exclude-dir=.results "/Users/\|btc\|bigtech" src test agent-skills docs` before pushing.
- Commits use the GitHub noreply address (repository-local `user.email`), never a personal email.
- Black-box tests: run the bundle as a subprocess against throwaway projects and collections (`test/support/helpers.ts`; `storeFixture` builds the shared one, every run gets a throwaway HOME). Pure modules (such as `src/packages/`) are also tested in-process, importing the TypeScript directly (`test/packages.test.ts`).
- Messages name the command `tbx`.
- Pin dependencies exactly. Import `@effect/platform-node` by subpath (`/NodeRuntime`, `/NodeServices`): the barrel pulls Redis, `ws` and `undici` into the bundle.
- Offline commands never touch the network: git runs with `GIT_NO_LAZY_FETCH=1` (the source caches are blobless clones).

## Effect 4 (4.2.1)

The package ships its own docs: `node_modules/effect/AGENTS.md` and `node_modules/effect/ai-docs/src/` (CLI: `70_cli`, services: `01_effect/03_services`, child processes: `60_child-process`, schema: `01_effect/02_schema`). Trust them over memory; v4 differs from v3.

- Services: `class X extends Context.Service<X, {...}>()("toolbox/<area>/X") { static readonly layer = Layer.effect(X, ...) }`.
- Errors: `Schema.TaggedError`, with `override get [CliError.userMessage]()` for the text `Command.run` prints.
- Config names are capitalized: `Config.String("HOME")`, `Config.option(...)`, `Config.withDefault(...)`.
- CLI: `Command.make(name, { flags, store }, Effect.fn("name")(function*(input) {...}, withCollection))`: `withCollection` (`src/cli/shared.ts`) provides the collection, git and the credential store. The handler must declare the input parameter when the pipe function uses it.
- Problems: checks return `Problem`s (`src/packages/problem.ts`: severity, path, message; `fromSchemaError` turns a decoding failure into one per field) and commands print them with `render`, or as JSON.
- `Argument.variadic()`, `Flag.optional` (an `Option`), `Flag.withDefault`.
- Child processes: `ChildProcessSpawner` and `ChildProcess.make(cmd, args, { env, extendEnv, stdin, stderr })`; spawn is scoped.
- Decode JSON files with `Schema.decodeUnknownEffect(Schema.fromJsonString(schema))`. Structs ignore unknown fields.
- The draft view (`tbx draft --view`) is an Effect UI app (`effect/ui`, experimental; guides in `node_modules/effect/ai-docs/src/90_ui/`). Server reads are `Query.Service`s, writes are `Command.Service`s, all through `DraftApi`. Helpers that take `h` are typed from `EditorDef.fragment`, and extra children as `View.Children<Msg, never>`; a looser type turns the component's requirements into `unknown` and the mount stops compiling.

## Layout

- `src/cli/`: one file per command; `shared.ts` holds common flags and `withCollection`.
- `src/packages/`: the formats of skills and plugins as Effect schemas (`SKILL.md` frontmatter, Agent Plugins `plugin.json` and `mcp.json`, harness manifests), `inspect` (what a folder is: skill, Agent Plugin, harness plugin; with problems), `discover` (the packages of a source tree, from paths alone). Import, build, install and `check` all use it.
- `src/store/`: the collection read model, schemas, recipes and build keys, the catalog's schemas and writer (`catalog-schema.ts`; sources are catalog entries with a git or api locator, `sourcesOf`), frontmatter, `collection init`.
- `src/curation/`: toolbox contents, the catalog (`catalog.ts`) and the import gate (`gate.ts`: every import, build, upgrade and project server needs an `allow` at its input), outdated; access and availability (`availability.ts`: what this user can install, checked offline); recipe adjustments (pure functions; builds depend on their exact bytes), `build`, `settle` (rebuild what a recipe change touches, record outputs, bump versions) and the edit operations (`edit.ts`). The model reviewer is a port (`reviewer.ts`), configured per user.
- `src/acquisition/`: vendor adapters (`adapter.ts`, data in `adapters/`), the connector (`vendor.ts`), credential store (`secrets.ts`), token-to-host approvals, npm versions; git (offline by default; `clone`, `fetchBranches` and `fetchObjects` are the network calls, with a deadline and one retry), source cache, folders read from git into memory, digests.
- `src/installation/`: project files (pin, receipt), status, approvals of an imported collection's MCP servers (`server-review.ts`), the planner (`plan.ts`: reads everything, refuses before writing) and the journaled writer (`journal.ts`: synchronous file calls on purpose; `TBX_FAIL_AT`/`TBX_FAULT_AT` inject faults in tests).
- `src/draft/`: collaborative drafts (operations, storage, discovery, save) and the local draft server (`server.ts`). `view/` is the page, bundled for the browser by `scripts/view-bundle.mjs` and embedded in `dist/tbx.mjs` (`?browser` imports in `build.mjs`).
- `src/harness/`: MCP translation per harness, the Codex TOML blocks, harness detection and the verified versions (`harnesses.json`, facts in `docs/harnesses.md`).
- `agent-skills/`: the user-level skills `tbx agent-skill install` writes (`toolbox`, `toolbox-curate`), embedded in the bundle as text; tested with the package check.
- `demo/`: the demo collection `tbx verify` installs, also a test fixture.
- `test/`: everything that checks tbx. `*.test.ts` is `npm test`; `support/` holds the shared fixtures, helpers, fake services and the fixture world (`world.ts`); `eval/` holds the model reviewer's eval; `workspace/` holds the terminal workstation, journeys as code and agent journeys (own `package.json`); results go to `test/.results/` (not committed).
