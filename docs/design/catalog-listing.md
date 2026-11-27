# Listing sources in the catalog (design note)

Status: **proposed**, 2026-11-27. Waits for the owner's review.

## The idea

Vendors of agents now publish skills in the shared format, a folder with a `SKILL.md` ([Agent Skills](https://agentskills.io)). Two examples:

- Google's `gemini-frontend-design`, in [google-gemini/demolab](https://github.com/google-gemini/demolab) (Apache-2.0).
- Anthropic's `frontend-design`, in [anthropics/skills](https://github.com/anthropics/skills/tree/main/skills/frontend-design) (Apache-2.0, in the skill's `LICENSE.txt`).

Both pass tbx's package check as they are. So any harness that reads `SKILL.md` can load them, and tbx can install them like any source.

Today a source enters the catalog only through a full review: every part read, risks, notes. That is worth it before an import, and too much for "this exists, look at it when a project needs it". This note proposes a cheaper first step that a later review deepens: **progressive enhancement** of the catalog.

## Three depths

An entry says how far it was read:

| Depth | What it holds | Who writes it |
|---|---|---|
| **listed** | Facts tbx reads at a commit, with no skill body read: the license, the maintainer, the packaging (plugin manifests, marketplaces), each skill's name, description, size and other files, the package check's result. Also one line from the owner: why it is listed. | `tbx catalog add` |
| **read** | Today's review: what each part does, portability, risks, notes, overlaps. | An agent, with the owner |
| **tried** | Today's `trial`, `strengths` and `limitations`, dated. | After use |

Format: a new line `- **depth:** listed | read | tried`. An entry without it counts as `read`, so the current entries stay as they are.

Rules:

- **Nothing is imported from a listed entry.** `tbx source add` refuses it until the entry is read, as it refuses `skip` today. The rule that only reviewed parts are imported stays.
- **A listed entry is not a verdict.** It holds no risks (`risks: not assessed`) and no comparison. Overlaps may name it as a candidate ("also: ...") without judging it.
- **Categories by job** (rule 1 of the source procedure): both examples go under "UI design", not under a vendor heading.

### Made for a vendor's model

A vendor's skill may be written for its own model or harness, for example one that makes images or drives a browser. The shared format makes it loadable everywhere, but not equally good everywhere. A new optional field records what the source says about this:

- **made for:** `<harness or model family>`, with where that is stated.

`listed` records only what the source states (manifests, frontmatter `metadata`, README). Whether the skill depends on that model's tools is a question for `read`.

## `tbx catalog add`

```sh
tbx catalog add <git-url> [--path <folder>] --category "<heading>" [--note "<why listed>"]
```

It does the following:

1. Fetches the repository into the source cache (a blobless clone, the one `source add` would use later).
2. Runs `discover`, then the package check on each skill under `--path`, or on the whole repository.
3. Appends a listed entry at the end of the category in `CATALOG.md`, and prints it.
4. Changes nothing else. You review the change with `git diff`.

It refuses an id that exists, and a paid vendor: a vendor without git needs an adapter and a token, so you list it by hand. A skill that is built into an app and not published anywhere cannot be listed this way. When it matters, write a `kind: tool` entry by hand.

Example: what it would write for Google's skill. The facts below were read on 2026-11-27, without reading the skill bodies.

```markdown
### Gemini DemoLab (Google)

- **id:** `gemini-demolab`
- **url:** https://github.com/google-gemini/demolab
- **kind:** skills
- **license:** Apache-2.0 (`LICENSE`; also in each skill's frontmatter)
- **maintainer:** Google (official)
- **depth:** listed
- **reviewed:** 2026-11-27 at commit `6a5e364`
- **made for:** Gemini (skill metadata `author: Google Gemini`); manifests for Claude Code, Codex and Cursor
- **summary:** A library of creative, frontend and experimental skills from the Gemini team (its plugin description). Why listed: a vendor's frontend design skill, a candidate next to the UI plugins.
- **parts:**
  - `skills/gemini-frontend-design`: "Design and build polished websites and web apps tailored to the brief. Use when creating or redesigning web interfaces, covering layout, color, typography, custom imagery, and motion." 245 lines, SKILL.md only; package check passes.
  - `skills/deep-research`: "Conduct deep, multi-agent research on complex topics by spawning parallel subagents that independently search, analyze, and synthesize information. Use for broad surveys, multi-angle investigations, or exhaustive comparisons. Do not use for simple factual lookups." 21 lines, SKILL.md only; package check passes.
- **packaging:** a harness plugin at the root (`.claude-plugin`, `.codex-plugin`, `.cursor-plugin`, and a `plugin.json` without the Agent Plugins `$schema`); marketplaces `.agents/plugins/`, `.claude-plugin/`.
- **risks:** not assessed (listed).
```

Anthropic's skill would be listed with `--path skills/frontend-design`. Its entry is scoped to that folder (the url ends in `/tree/main/skills/frontend-design`, which `outdated` already supports). The repository holds many skills, each with its own license file, so listing one skill does not vouch for the others.

## Keeping listed entries current

Today `update` fetches only the sources in `sources.json`, so `outdated` reports changes only for entries of sources in use. For listed entries, two choices:

- **A. `update` also fetches every catalog entry with a git url** (recommended). It is cheap: blobless fetches of commits and trees, with no file contents. `outdated` then reports a listed entry as one quiet line: "N skills added, M changed since listed". This is the moment to list again or to read.
- **B. Only on request:** `tbx catalog add --refresh <id>`.

## Decisions for the owner

1. The three depths, with `depth` and `made for` lines, and no import from a listed entry. **Recommended.**
2. `tbx catalog add` as above. **Recommended.**
3. Keeping listed entries current: **A** (recommended) or **B**.
4. The two examples above as the first listed entries, written by the new command. **Recommended.** Reading either one waits for a project that needs it, as other reviews do.
