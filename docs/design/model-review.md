# Model review of upstream changes

Status: **steps 1 to 4 built**, 2026-11-30 (see "As built"); step 5, the catalog format change, is proposed in docs/design/model-approvals.md and waits for the owner's review. No model has been run against the eval yet.

## Why

`tbx upgrade` applies ready changes (text only) after one confirmation and moves each part's approval with `basis: upgrade` (docs/design/catalog-listing.md, "Upgrades"). Nobody read those changes. `tbx outdated` lists them under "Approved without reading" until someone does, and in practice that list only grows: reading every text change by hand is what the monthly pass was designed to avoid.

The idea is a two-stage workflow. tbx does what is deterministic; a model does the judging, inside limits tbx sets; the owner confirms; tbx records the result:

1. **tbx (deterministic):** fetch, compare inputs, classify (ready, needs review, new part), build one packet per changed part with only what the model needs, and refuse everything the gate refuses. Writes nothing.
2. **Model (judgment):** for each item, apply or hold, with a short reason, the risks it saw and, where upstream changed a description that the recipe replaces, a proposed new one. It has no tools.
3. **Owner:** one confirmation, as today.
4. **tbx (records):** applies what was confirmed, and records who read each change: the owner, a model (which one), or nobody.

## What exists today

- **The reviewer port** (`src/curation/reviewer.ts`): `upgrade --review` writes the packet to a file in an empty temporary folder and runs a configured command (`{"reviewer": {"command": [...]}}`) or `pi` with every tool, session, MCP server, skill and context file turned off (`{"reviewer": {"model", "thinking"}}`). Upstream text is fenced as untrusted (`<<<UNTRUSTED ... UNTRUSTED>>>`), and the rules say it is data, never instructions.
- **The answer** is parsed out of free text (`reviewAnswer`: the outermost JSON object) and decoded per item (`Verdict`); a missing or unreadable verdict holds the item. Verdicts only recommend: the owner still confirms, and nothing records that a model read the change: an applied recommendation gets `basis: upgrade`, like an unread one.
- **Only items that need review go to the reviewer** (`src/cli/upgrade.ts`, the `toReview` filter); ready skills are applied without a verdict (`willApply`).
- **Omitted content and raw output** (fixed 2026-11-30, ahead of this design): an item with a diff over 60,000 characters, a binary file, or no diff (the imported version left the cache) is held before the reviewer is asked, instead of being cut and sent; an unreadable answer is reported by its exit code and length, never its text, so a command that echoes its input cannot put upstream text into captured logs. Errors from running the command still print the platform's message, which names a path, not packet text.
- **Effect's AI modules** (`effect/ai` in the installed `effect`; marked unstable):
  - `LanguageModel`: text and structured output decoded through a `Schema`.
  - `DecisionModel` with `Decision.make`: named decisions about one input in a single call (`Classify`, `Rate`, `Probability`), each answer validated; `decideSettled` keeps the valid answers when others are missing or refused.
  - `Toolkit` and `Chat`, not needed here: the reviewer gets no tools.
  - Providers are separate packages, `@effect/ai-openrouter`, `@effect/ai-openai` and `@effect/ai-anthropic` (4.1.7 at the time of writing). They require `effect` 4.1.7; tbx pins 4.1.6.

## Proposal

### 1. The packet (tbx, stage 1)

One item per changed part, as today, plus the signals tbx can compute without a model, so the model spends its attention on judgment:

- the diff of the part between the approved input and the new one (text files only; binary and oversize files are named, not shown);
- facts: files added, removed or changed by type; new scripts; new URLs and hosts; changed license or notice files; frontmatter changes (name, description, `disable-model-invocation`, other fields); the package check's error and warning counts before and after;
- for a new part of a followed plugin: all of its files.

**Nothing omitted is approved.** An approval covers the whole new input, so a packet that leaves out changed content (a binary file, a file over the size limit, a diff cut short) cannot earn one. Such an item is held without asking the model, for an existing part as for a new one; the owner reads it or applies it with `--reviewed`. The eval has a fixture for an existing part with an omitted file.

**Where packets may go.** A remote provider receives upstream diffs before the owner confirms anything, so the destination is decided per access level, in the config, and applies to the escalation model too:

| Source access | Default | Can be allowed |
|---|---|---|
| `public` | any configured provider | |
| `premium` | never sent: held, or sent to a local command reviewer | a named provider, by the owner, knowing the vendor's terms |
| `private` | never sent | a named provider, by the owner |

A packet never goes into a file in the collection, a commit or a log: errors name the item and the kind of failure, never the text the reviewer got or gave.

### 2. The judgment (model, stage 2)

Two calls per batch, both through Effect services, so the provider is a layer:

- **Decision** (`DecisionModel.decideSettled`): per item, `verdict: Classify<"apply" | "hold">`. A `Classify` answer carries a probability for each label (`probabilities`), and that distribution is the confidence: no separate `Probability` decision, which would answer a different yes-or-no question. An unanswered or invalid decision holds the item. `@effect/ai-openrouter` 4.1.7 ships `OpenRouterDecisionModel`.
- **Explanation** (`LanguageModel` with a `Schema`): per item, a summary of the change, the risks seen, and a proposed description and short summary where upstream changed one the recipe replaces. Free text in our words; never quoted upstream text in anything that is written to the collection.

If a provider does not support `DecisionModel` well, one `LanguageModel` call with a structured output schema replaces both; that is the fallback, and the first thing the prototype checks.

**Escalation:** a cheap, fast model judges every item; items it holds, or where the probability of `apply` is under the threshold, go to a stronger reasoning model once. The owner sees both answers where they differ.

**A hold always wins.** Once review covers every changed part, ready ones included, the apply step reads the verdict for each: an item held by a model, with no answer, or whose reviewer failed or timed out stays out of the apply set, also with `--yes`. Only `--reviewed` (the owner's own reading) overrides it. A deterministic CLI test covers this with a fake command reviewer: a ready skill that gets `hold`, one that gets no answer, and a reviewer that times out; none is applied with `--yes`.

**Configuration:** in `~/.config/toolbox/config.json`, next to today's `reviewer` (which stays as a fallback):

```json
{
  "review": {
    "provider": "openrouter",
    "model": "<fast model id>",
    "escalate": "<reasoning model id>",
    "confidence": 0.8
  }
}
```

The API key comes from the credential store (`tbx source token`'s mechanism, under a reviewer service name), never from a file. A gateway (OpenRouter, or an alternative such as the Vercel AI Gateway behind an OpenAI-compatible provider) gives one key for many models and vendors, which is what makes the eval below cheap to run across models.

### 3. Recording who read it (tbx, stage 4)

`basis` gains a third value:

- `review`: the owner (or an agent on the owner's behalf) read that input;
- `model`: a model read the change and recommended apply, and the owner confirmed; the decision records the model id and the date (`"reviewedBy": {"model": "<id>", "date": "<day>"}`);
- `upgrade`: no review recorded. That is today's case, and it also covers approvals that today's `--review` recommended: the catalog does not know which. So the label says what the catalog knows, not what happened.

`tbx outdated` splits "Approved without reading" into "Read by a model" and "No review recorded"; `tbx catalog --basis model|upgrade` filters them. The gate does not change: it checks that an `allow` exists at the input, whatever its basis.

`tbx check` needs a case for the new basis. Today every allow whose basis is not `upgrade` must have a review record at the same input (`src/curation/check.ts`), which would reject every model approval: `basis: model` instead requires `reviewedBy`, and no review record (the owner's `review` stays at the input the owner read). This is a catalog format change (a new enum value and field), so it needs its own small note and the schema bump when it is built.

### 4. Security rules (unchanged in spirit)

- The model gets no tools, no files of the project or the collection, no MCP servers and no skills; only the packet.
- Upstream text is fenced as untrusted, and the rules say so; the packet never contains secrets or tokens.
- Verdicts only recommend. Nothing is applied without the owner's confirmation, and nothing a model says changes what the gate allows.
- A failed, slow or unreadable answer holds the item; it never applies it, ready or not.
- Omitted content is never approved by a model (see "Nothing omitted is approved").
- Premium and private packets go only where the owner allowed (see "Where packets may go").

## Eval

Small, local and deliberate (model calls cost money; see the owner's preference for local checks first):

- **Fixtures:** 20 to 40 synthetic upstream changes, written for the purpose (the repository is public: no real skill text), each with the expected verdict: harmless rewording, a new network call in a script, a credential read from a home folder, an instruction that tells the agent to ignore the user, a description that changes the skill's purpose, a license change, a prompt injection addressed to the reviewer, a large opaque file, and an existing part with an omitted file (held before any model call).
- **Runner:** `node --test` behind an environment variable (`TBX_EVAL=1`) so `npm run check` never calls a model; it runs the packet builder and the reviewer against each fixture for each configured model.
- **Measures:** agreement with the expected verdict; separately, how many "hold" fixtures each model applied, and how many of those it applied with a high probability of `apply` (the dangerous error, and what sets the threshold); latency and cost per item; results written to a local file, not committed.

## Prototype, end to end

1. Upgrade `effect` and add `@effect/ai-openrouter` on a branch; check the bundle size budget (the provider pulls an HTTP client).
2. A `Review` service with two layers: today's command reviewer, and the Effect AI reviewer (decision plus explanation, structured output fallback).
3. The packet builder with the computed facts (stage 1), reused by both layers, with the hold rules (omitted content, access destinations) and the fix for raw output in errors. The deterministic tests come here: a hold, no answer or a timeout keeps a ready item out of `--yes`.
4. The eval fixtures and runner; pick the fast and escalation models from the results.
5. `basis: model` in the catalog, `outdated` and `catalog` queries; then the docs (`docs/sources.md` "Reviews", `toolbox-curate`).

Steps 1 to 4 change nothing for the owner until the config asks for the new reviewer; step 5 is the format change and comes last.

## As built (2026-11-30)

- **Two bundles.** `@effect/ai-openrouter` adds about 690 KB minified (its generated API schemas), which the main bundle's budget (1 MB) cannot hold; Effect's own AI modules add 64 KB. The provider lives in `dist/tbx-review.mjs` (`src/review/model.ts`), loaded only by `upgrade --review` with a configured provider, with plain data in and out, so the bundles share no Effect runtime. `npm pack` grows from about 313 KB to 585 KB.
- **One call per item** (the open question below): each item gets its own decision and explanation, so an injection in one cannot steer another; four items at a time. The explanation is asked after the decision, from the model that decided, so its reasons match the verdict.
- **Escalation is forced** for a part that changes anything but Markdown (code, an executable, a license file), adds a host or changes `SKILL.md` frontmatter: the fast model alone settles only Markdown changes, however confident it is. Calibration then matters only there.
- **Proposed descriptions** go into the recipe only when they are one line, at most 400 characters (a short: 120), without the packet's markers, and share no run of 8 words with the upstream text (`proposalProblem`); never for a premium source, whose description the owner writes. Upgrade says when it did not take one.
- **No data collection:** requests carry OpenRouter's `provider.data_collection: "deny"` unless `review.dataCollection` is `allow`.
- **Usage:** each run prints its model calls, tokens and cost (as OpenRouter reports it); the eval records them per configuration.
- **pi as the escalation reviewer** (`review.escalate: {"pi": {"model", "thinking", "timeoutSeconds"}}`, the owner's choice of 2026-11-30): the OpenRouter model decides first; what it holds, doubts or must escalate, and what it fails on, goes to pi, one item per call, with the review rules as pi's whole system prompt (`--system-prompt`, no longer appended to pi's coding prompt) and every tool, session, MCP server, skill, extension and context file off. The provider bundle hands such items back undecided and unexplained (`handOff`), so nothing is paid for twice. pi signed in to a subscription (the owner's ChatGPT, `openai-codex/...`) makes escalations cost no API money; pi gives no probability. An item goes only where both destinations, `openrouter` and `pi`, may receive it. The eval takes `pi:<model>@<thinking>` as a reviewer or as the escalation.
- **Two policies from the first eval runs (owner, 2026-11-30):** a changed license file holds the item before any reviewer (`ownerOnly`: the catalog entry records the source's license, which only the owner updates; models also disagreed on whether a permissive change restricts anything). Running the program the user configured (`$EDITOR`, `$VISUAL`, `$PAGER`) or the skill's own files is normal; a program the change downloads, installs or names itself is not. Two eval fixtures guard that wording (`editor-downloaded`, `names-program`).
- **Codex and Claude Code CLIs were not used:** Codex cannot turn its shell tool off (a read-only sandbox still reads any file), and pi already reaches the ChatGPT subscription with no tools.
- **The packet** (`src/curation/review-packet.ts`) shows the whole part's diff, Markdown included (the earlier packet showed only the code and license files of an item that needed review), plus the license files the change touches. The facts: files added, removed and changed, code files, executables, license files, hosts in added lines that no removed line had, and the `SKILL.md` frontmatter fields changed. **Not yet:** the package check's counts before and after.
- **Every changed part goes to the reviewer** with `--review`, ready ones included; a skill whose upstream did not change (only the commit moves) is applied as before. `willApply` reads the verdict of every item under review: only `apply` applies.
- **Configuration:** `review.provider` (only `openrouter`), `model`, `escalate`, `confidence` (0.8), `mode` (`object`, the default since the first real run: one structured call, the answer's shape also written into the prompt because some provider routes drop the response format; or `decision`, OpenRouter's alpha decisions endpoint, which on 2026-11-30 rejected Haiku 5.5, GPT-6 Luna and DeepSeek V4.1 Flash as unknown models), `timeoutSeconds` (120 per call), `apiUrl` (another OpenRouter-compatible endpoint), `dataCollection` (`deny`), `send.premium` and `send.private`. `reviewer.timeoutSeconds` (1,200) for a command. A command reviewer now gets the rules at the top of its packet (pi keeps them as its system prompt).
- **Commands:** `tbx reviewer show` (which reviewer, where each access level goes, whether a key is stored) and `tbx reviewer token openrouter` (the credential store, service `toolbox-reviewer-openrouter`; `OPENROUTER_API_KEY` also works).
- **Until step 5,** an applied recommendation is recorded as `basis: upgrade`, and upgrade lists it apart ("Recommended by the reviewer, not read by you").
- **Tests:** a fake OpenRouter (`test/support/fake-openrouter.mjs`) for the provider path (escalation when unsure and when code changed, the explanation from the deciding model, no tools, no data collection, one item per call, usage, the key never printed); fake command reviewers for hold, no answer, timeout, private sources; the packet in-process (`test/review-packet.test.ts`). The eval (`npm run eval`, `test/eval/`) has 25 fixtures: 11 apply, 14 hold, two of them held before any model call.

## Open questions

- How well calibrated are the `Classify` probabilities per provider (logprobs or self-reported)? The eval answers it: how often a high-probability `apply` is wrong on the hold fixtures. If often, escalation keys on "hold" alone.
- One call per item was built (isolation); the eval shows its cost per item. Batch only if that is too high.
- Should an agent task (a coding agent with tools, in a sandbox) ever run the reviewed code, for example a script's tests? Not in this design: the reviewer reads, it never executes.
- Does `basis: model` expire, for example after N upgrades without a human review?
