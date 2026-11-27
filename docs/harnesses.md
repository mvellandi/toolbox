# Harness and manager facts

`tbx` depends on how each harness and manager behaves. Most of this behavior is undocumented or only partly documented, and any update can change it. This file lists every such fact, how it was verified, with which version, and what notices when it breaks.

Verified versions are in [`src/harness/harnesses.json`](../src/harness/harnesses.json), bundled into the CLI; `tbx verify --record` saves a user's own in `$XDG_STATE_HOME/toolbox/harnesses.json`. `tbx doctor` warns when an installed version is newer than the verified one.

Two kinds of guards notice a broken fact:

- **doctor:** a static check that `tbx doctor` runs (files, trust records, versions).
- **self-check:** the section in the project's `AGENTS.md`, which points to `.agents/toolbox.md`. The agent compares the expected skills and MCP servers with what it actually has, and reports gaps with `tbx report`. This catches every runtime fact below, in any harness that reads `AGENTS.md`, but it does not say which fact broke.

Verification methods: **live** = a test session in T3 or a headless run; **probe** = a local server that logged what the harness sent; **source** = read the harness's published code; **docs** = vendor documentation only.

## Claude Code (verified 2.1.332)

| # | Fact | Verified | Guard |
|---|---|---|---|
| C1 | Claude reads `AGENTS.md` at the start of a session. | live (T3, 2026-11-25) | self-check |
| C2 | A plugin copied to `.claude/skills/<plugin>/` with `.claude-plugin/plugin.json` loads as a project plugin; skills appear as `<plugin>:<skill>`. | live | doctor (generated files), self-check |
| C3 | Project plugins load only in a trusted folder. Trust is `projects["<path>"].hasTrustDialogAccepted` in `~/.claude.json`, for the exact folder. A trusted parent folder does not cover a subfolder. | live (multi-repo rounds A–C) | doctor (Claude trust), self-check |
| C4 | A git worktree uses the trust of its main checkout. | docs | doctor (Claude trust) |
| C5 | Servers in the project `.mcp.json` that are listed in `enabledMcpjsonServers` (`.claude/settings.local.json`) start without approval, also in an untrusted folder. | live | self-check |
| C6 | `${NAME}` is expanded in `.mcp.json` and in user-scope server headers. | probe | self-check |
| C7 | A running Claude process can rewrite `~/.claude.json` from memory, which can drop trust that `tbx` recorded. | observed | doctor (Claude trust) |
| C9 | Claude Code lists skill descriptions within a shared budget (reported as about 2% of the context window, about 16,000 characters, with a cap per description); skills past it appear by name only, and agents then pass them over. With a toolbox at about 21,000 characters of descriptions, some of its skills and all account-level skills lost their descriptions; at about 8,500 none did. `SLASH_COMMAND_TOOL_CHAR_BUDGET` sets the budget (verified: at 3000, all toolbox skills lost their descriptions). | live (`claude -p`, 2026-11-25) | doctor (description length per toolbox), `tbx verify --project`, `tbx verify` (note) |
| C8 | A skill with `disable-model-invocation: true` is not in the agent's skill list (only the user starts it); its files can still be read. The `AGENTS.md` self-check lists such skills as "not checked". | live (`claude -p`, 2026-11-25) | none |

## Codex (verified 0.172.0)

| # | Fact | Verified | Guard |
|---|---|---|---|
| X1 | Codex reads `AGENTS.md`. | live | self-check |
| X2 | Codex finds `SKILL.md` files nested in `.agents/skills/<plugin>/`, also when `<plugin>` is a link. Skills work without trust. | live | self-check |
| X3 | Project `.codex/config.toml` loads only in a trusted project: `[projects."<path>"] trust_level = "trusted"` in `~/.codex/config.toml`, for the exact folder. | live | doctor (Codex trust), self-check |
| X4 | Project and user `[mcp_servers.<name>]` tables of the same name are merged into one entry, which can be invalid. `tbx` does not write a server that exists at user level. | live | doctor (info "not written") |
| X5 | Supported keys: `env_vars` (stdio only), `bearer_token_env_var`, `http_headers`, `env_http_headers`. No SSE transport. Unknown keys are ignored without an error. | probe, `codex mcp get --json` | self-check |
| X6 | The `workspace-write` sandbox does not allow writes to `.agents/` (other project paths are writable). `tbx report` then logs to `.toolbox-reports.jsonl`. | live | `tbx verify` (B) |
| X7 | Codex shows MCP server names with underscores (`demo_tools_info`). | live | `tbx verify` (A) |
| X9 | Codex ignores `disable-model-invocation` and lists such skills like any other. Codex's own switch is `policy: allow_implicit_invocation: false` in `<skill>/agents/openai.yaml` (not verified here). | live (`codex exec`, 2026-11-25) | none |
| X8 | `codex exec` (headless) drops an MCP server that takes about 1 s per request to answer, usually: one run of three on 2026-11-27 kept it (Codex 0.172.0), so it is timing-dependent. Claude Code `-p` and Kimi 2.8.0 and 2.8.1 keep it. Remote servers such as Context7 still load. Not checked in T3's long-running Codex sessions. | `tbx verify` (slow server) | `tbx verify` (`slowMcp`) |

## Kimi Code (verified 2.8.0, T3 bundle; source read at 2.5.2 and 2.7.3)

| # | Fact | Verified | Guard |
|---|---|---|---|
| K1 | Kimi reads `AGENTS.md`, and skills from `.agents/skills/` and `.kimi-code/skills/` at the git root; it follows links and finds nested skills. | live | self-check |
| K2 | MCP config layers: `~/.kimi-code/mcp.json`, then the project `.mcp.json` at the git root (Claude's file; `${NAME}` not expanded, `type` ignored), then `.kimi-code/mcp.json` in the working folder. A later entry of the same name wins; `"enabled": false` disables a server. | source, probe | self-check |
| K3 | Both project MCP files load only in a trusted folder. Trust is a file `~/.kimi-code/workspace-trust/wd_<slug>_<sha256(root)[0:12]>` with `{ root, trustedAt }`, keyed by the exact start folder. `KIMI_CODE_TRUST_WORKSPACE=1` trusts every folder. | source, live | doctor (Kimi trust), self-check |
| K4 | Env values are literal; only `bearerTokenEnvVar` reads a variable (for HTTP and SSE). | source, probe | self-check |
| K5 | Whether a stdio server inherits variables from Kimi's environment. | not verified | self-check |
| K6 | Kimi Code 2.7.3 dropped MCP servers that connect slowly (any remote server such as Context7). Fixed in 2.8.0 (T3 bundle since 2026-11-25 14:03): Context7 and a slow test server load. | live, minimal repro; `tbx verify` (slow server) | `tbx verify` (`slowMcp`), self-check |
| K7 | `kimi -p` runs shell commands without asking and rejects `--auto` and `--yolo`. | live | `tbx verify` |
| K9 | Like Claude, Kimi leaves a skill with `disable-model-invocation: true` out of the agent's skill list. | live (`kimi -p`, 2.8.0) | none |
| K8 | The self-check depends on the model: in `kimi -p`, the default model (Kimi for Coding) skipped it, K3 followed it. K3's list of its own MCP servers varied between runs. | live | `tbx verify` (retry) |

## T3 Code (verified 0.1.12)

| # | Fact | Verified | Guard |
|---|---|---|---|
| T1 | Agents start in the project folder. Claude gets `--add-dir=<folder>`; Codex runs `codex app-server`; Kimi runs its own bundled CLI (`~/.t3/tools/kimi-code/<version>`) over ACP with no flags. | live | self-check |
| T2 | T3 never shows a harness's trust prompt. | live | doctor (trust checks) |
| T3 | Agents get only an allowlist of variables from the login shell (`PATH`, `JAVA_HOME`, `PNPM_HOME`, locale and a few others). Other variables go in per-provider environment settings (Settings → Providers), where a sensitive value is stored as a T3 secret. | source, live | self-check (`tbx report` names the variables) |
| T4 | Multi-repo project: the project folder need not be a git repository; T3 finds the repositories in it. | live | doctor (hooks per repository) |
| T5 | Worktree thread of a multi-repo project: T3 creates `~/.t3/worktrees/<project>/<thread>/` with links to the project folder's other files and a `git worktree add` per repository, which runs the `post-checkout` hook before the agent starts. | live | self-check |
| T6 | A project script with "Run on worktree create" runs at the same time as the agent start (too late for trust), and not for worktrees that an agent requests below full access. | live, release notes | none (not used) |

## All harnesses

| # | Fact | Verified | Guard |
|---|---|---|---|
| A1 | A relative link in a skill resolves from the skill's folder, also through the `.agents/skills/<plugin>` link. A link into another installed plugin (`../../../<plugin>/skills/<skill>/SKILL.md`, written by `tbx build`) works in Claude, Codex and Kimi. | live (a trial project, 2026-11-25) | none |
| A3 | User-level skills: Claude Code reads `~/.claude/skills/<skill>`, Codex and Kimi read `~/.agents/skills/<skill>`, also when it is a link (checked with a copy and with a link; `tbx agent-skill install` writes a copy to both). Checked with the `toolbox` skill: Claude ran it and printed the state block; Codex and Kimi listed it. | live (Claude 2.1.332, Codex 0.172.0, Kimi 2.8.0; 2026-11-26) | none |
| A2 | A toolbox change reaches a session only when the harness starts a process for it. A resumed or continued session and a forked one load the project's current skills and MCP servers: Claude Code (`claude -p --resume`, `--fork-session`), Codex (`codex exec resume`, `codex exec fork`), Kimi (`kimi -c`, `kimi fork` then `-S`; ids keep their `session_` prefix). A running Claude Code process kept the skills and MCP servers it started with when the toolbox changed between two messages (the toolbox's project plugin in `.claude/skills/<plugin>/`); a new user-level skill in `~/.claude/skills/` did reach a running T3 Claude session within its turn. A running Codex or Kimi session was not tested (no headless multi-turn mode); T3 threads keep their harness process between messages, so treat them like the running case. | live (Claude 2.1.332, Codex 0.172.0, Kimi 2.8.0; 2026-11-26) | none |

## Standards

| # | Fact | Verified | Guard |
|---|---|---|---|
| S1 | Agent Plugins 1.0: `plugin.json`, `skills/<skill>/SKILL.md`, `mcp.json` with `stdio`, `streamable-http`, `sse`. | spec | `tbx` validation |
| S2 | No adopted standard for client MCP config exists; SEP-2633 (`mcpServers`, `${env:NAME}`) is a draft. A collection's server files use its shape. | docs (2026-11-25) | none |

## Re-verify

When `doctor` reports a newer version, or a self-check report points at a harness:

1. Read the vendor's release notes for changes to config files, trust, MCP or skills.
2. Run `tbx verify`. It makes two throwaway projects with the `demo` toolbox and runs each installed harness headless (one model call per scenario, one retry on failure, with the models in `verifyModel` of the harness record):
   - A, trusted: the harness must list `word-count` and `demo-tools-info`. It also gets `slow-test`, a local server answering each request after 1 s; whether the harness keeps it is compared with `slowMcp` in the harness record, and a change is reported (for example a fix or a regression) without failing the run.
   - B, untrusted: on an ordinary question, the agent must run the `AGENTS.md` self-check and report the gap predicted by C3, X3 and K3.
   The raw answers are in `~/.cache/toolbox/verify/last-run.log`. When all checks pass, `tbx verify --record` saves the tested versions in your state folder.
3. T3 (T1–T6) is checked by hand, in T3, with a throwaway project.
4. In real projects, `tbx verify --project <dir>` asks each harness once (read-only) whether it has the pinned skills and MCP servers and shows the skills with their descriptions. It sees what `doctor` cannot: user-level, plugin and account skills that share Claude's description budget.
5. Update the facts above when something changed.
