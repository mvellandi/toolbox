# Working on tbx

Rules and lessons for agents working in this repository. The rewrite's plan and decisions live in the owner's private store (`~/toolboxes/plan.md`, section 6, and `~/toolboxes/docs/reviews/261127-effect-rewrite/decision.md`); read them before starting a phase.

## Commands

- `npm run check`: typecheck (TypeScript 7, unused code is an error), the JSON Schemas are current (`npm run schemas` writes `schemas/` from the Effect schemas), bundle (`dist/tbx.mjs`), size budget, the npm pack allowlist (`scripts/check-pack.mjs`), tests. Run it before every commit.
- `LEGACY_TOOLBOX=$HOME/toolboxes/bin/toolbox.mjs node --test test/*.test.ts`: the same tests plus the comparisons with the legacy CLI, which is the oracle during the port. CI skips those (the legacy CLI is private); run them locally for every command you port.
- On the owner's machine, also compare with the real store, read-only commands only: run `node ~/toolboxes/bin/toolbox.mjs <cmd>` and `./dist/tbx.mjs <cmd>`, replace `` `toolbox `` with `` `tbx `` in the legacy output, and diff. In zsh, capture exit codes without `PIPESTATUS` (write output to a file first).

## Rules

- **Public repository.** No skill content from the owner's store, no paid or third-party skill text, no personal paths or private project names, in code, tests, fixtures or commits. Test fixtures are synthetic (`test/helpers.ts`). Scan with `grep -rn -i "/Users/\|btc\|bigtech" src test` before pushing.
- Commits use the GitHub noreply address (repository-local `user.email`), never a personal email.
- Black-box tests: run the bundle as a subprocess against throwaway projects and stores (`test/helpers.ts`). A ported command gets a parity test against the legacy CLI. Pure modules (such as `src/packages/`) are also tested in-process, importing the TypeScript directly (`test/packages.test.ts`).
- Messages name the command `tbx`. Output may differ from the legacy CLI only where a decision allows it (error framing, `tbx` in hints) or where the legacy behaviour was a defect; record each such difference in the commit message.
- Pin dependencies exactly. Import `@effect/platform-node` by subpath (`/NodeRuntime`, `/NodeServices`): the barrel pulls Redis, `ws` and `undici` into the bundle.
- Offline commands never touch the network: git runs with `GIT_NO_LAZY_FETCH=1` (the source caches are blobless clones).

## Effect 4 (4.1.6)

The package ships its own docs: `node_modules/effect/AGENTS.md` and `node_modules/effect/ai-docs/src/` (CLI: `70_cli`, services: `01_effect/03_services`, child processes: `60_child-process`, schema: `01_effect/02_schema`). Trust them over memory; v4 differs from v3.

- Services: `class X extends Context.Service<X, {...}>()("toolbox/<area>/X") { static readonly layer = Layer.effect(X, ...) }`.
- Errors: `Schema.TaggedError`, with `override get [CliError.userMessage]()` for the text `Command.run` prints.
- Config names are capitalized: `Config.String("HOME")`, `Config.option(...)`, `Config.withDefault(...)`.
- CLI: `Command.make(name, { flags, store }, Effect.fn("name")(function*(input) {...}, withCollection))`: `withCollection` (`src/cli/shared.ts`) provides the collection, git and the credential store. The handler must declare the input parameter when the pipe function uses it.
- Problems: checks return `Problem`s (`src/packages/problem.ts`: severity, path, message; `fromSchemaError` turns a decoding failure into one per field) and commands print them with `render`, or as JSON.
- `Argument.variadic()`, `Flag.optional` (an `Option`), `Flag.withDefault`.
- Child processes: `ChildProcessSpawner` and `ChildProcess.make(cmd, args, { env, extendEnv, stdin, stderr })`; spawn is scoped.
- Decode JSON files with `Schema.decodeUnknownEffect(Schema.fromJsonString(schema))`. Structs ignore unknown fields.

## Layout

- `src/cli/`: one file per command; `shared.ts` holds common flags and `withCollection`.
- `src/packages/`: the formats of skills and plugins as Effect schemas (`SKILL.md` frontmatter, Agent Plugins `plugin.json` and `mcp.json`, harness manifests), `inspect` (what a folder is: skill, Agent Plugin, harness plugin; with problems), `discover` (the packages of a source tree, from paths alone). Import, build, install and `check` all use it.
- `src/store/`: the collection read model (both layouts: a collection, or a legacy store), schemas, recipes and build keys, frontmatter, `collection init` and `migrate`.
- `src/curation/`: toolbox contents, catalog, outdated; recipe adjustments (pure functions, ported exactly from the legacy CLI), `build`, `settle` (rebuild what a recipe change touches, record outputs, bump versions) and the edit operations (`edit.ts`). Commands that change a collection refuse a legacy store. The model reviewer is a port (`reviewer.ts`), configured per user.
- `src/acquisition/`: vendor adapters (`adapter.ts`, data in `adapters/`), the connector (`vendor.ts`), credential store (`secrets.ts`), token-to-host approvals, npm versions; git (offline by default; `clone`, `fetchBranches` and `fetchObjects` are the network calls, with a deadline and one retry), source cache, folders read from git into memory, digests.
- `src/installation/`: project files (pin, legacy locks, receipt), status, the planner (`plan.ts`: reads everything, refuses before writing) and the journaled writer (`journal.ts`: synchronous file calls on purpose; `TBX_FAIL_AT`/`TBX_FAULT_AT` inject faults in tests).
- `src/harness/`: MCP translation per harness, the Codex TOML blocks, harness detection and the verified versions (`harnesses.json`, facts in `docs/harnesses.md`).
- `demo/`: the demo collection `tbx verify` installs, also a test fixture.
