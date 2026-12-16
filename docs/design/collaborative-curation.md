# Collaborative toolbox curation

**Proposed implementation plan · 2026-12-15**

Start with **A**. Each work item below names its dependencies, deliverable and acceptance test. All interfaces in this document are proposed. The plan stands on its own and requires no previous experiment, chat transcript or particular agent host.

**For the next agent.** Read the first journey and [work packets](#work-packets). Implement A only, using the existing fixture helpers as building blocks. The current shared fixture has an authored `shapes` plugin with a server, so give the journey its own recipe-backed `shapes` and retain the authored case separately. Hand back the fixture entry point, focused test command, observed results and unresolved risks. Leave implementation of the new format to B and E.

## The outcome

A person describes a job, an agent finds a small set of useful capabilities, and both can revise the same selection. The person can interrupt, point, compare, undo, leave and return. A different agent can continue from local state. The person sees exactly what will change before saving. A project picks up the result through its normal install or sync.

The unit people choose is a **skill**. A **plugin** supplies packaging, supporting files and sometimes servers. A **toolbox** expresses what someone wants available for a kind of work. Keep packaging details out of routine decisions. Surface them when a choice has consequences.

Two measures matter most. Can a person complete a change without learning how recipes work? Can a small model do its part using a short view of the task and a handful of operations? Measure both before adding more controls.

## The first complete journey

Use a synthetic collection throughout development. Plugin `words` provides `edit` and `voice`. Plugin `shapes` provides `circle` and `square`. Toolbox `writing` uses all of `words`. Toolbox `design` uses both plugins. The catalog also lists an unreviewed `rhyme`. Use a recipe containing independent skills for subset tests. Give a separate authored plugin a server for the whole-plugin case.

1. The person says “Make a small review kit from design. Keep the existing toolbox.” The agent creates a new draft based on `design`, names it `review`, records the goal and proposes dropping `voice` with a reason.
2. While the agent is working, the person removes `square` and points to `circle`. The late proposal still concerns `voice`. It can be reconsidered without losing either human action. A late request to remove “this” must stop if its referent changed.
3. The person accepts the proposal, then asks what `rhyme` adds. The agent can place it beside the draft for comparison. No review, fetch or approval occurs. Dismissing it records the decision for the next session.
4. Close both clients. Another agent resumes with the goal, the two selected skills, exclusions, reasons, focus and outstanding questions. Undoing the accepted proposal restores only `voice`. Redo restores the two-skill result.
5. The preview names one new toolbox, its exact skills and any servers. No other toolbox, recipe, approval or project changes. Saving creates one toolbox file. A throwaway project using `review` gets exactly `edit` and `circle`. Adding `writing` also supplies `voice` once. Removing `writing` removes it again.

Run steps 1–4 with a simulated agent before building permanent writes. Step 5 is the first release gate. If any step needs a human to edit JSON, resolve a plugin split, or repeat a decision already made, record the failure.

## Interaction decisions

- **One working selection.** Show the goal, selected skills and their short purposes first. Search appears when adding. Comparison opens for just the items in question. Show a compact change summary and expand dependencies, access, size or servers on demand. Keep a visible distinction between selected, suggested, explicitly excluded and unavailable.
- **Two ways to act.** “Compare these” changes no membership. “Add these” may edit the reversible draft directly. A tentative recommendation stays a proposal with a reason and accept, dismiss and revise actions. The default for an ambiguous request is a proposal. Every accepted batch is one undo step.
- **Shared references.** Clicking or keyboard-selecting a row can point to it without adding it. A spoken number refers to a particular displayed result set. Expired, ambiguous or moved references require a fresh selection. Focus changes do not consume undo or invalidate unrelated work.
- **Decisions survive handoff.** A direct human inclusion or exclusion, or one the person accepted from a proposal, takes precedence over later agent edits. A choice the person states in chat reaches the draft as a proposal they accept, so it gets the same protection. The person can change or release it. Distinguish “skip in this draft” from a catalog denial. Retain the reason for a rejected suggestion and suppress repeats unless the underlying facts change.
- **Separate save from use.** Present the target collection and create, copy or edit intent explicitly. A copy always has a new name. Replacing an existing toolbox requires an explicit edit target. Saving, trusting a source, enabling a server, syncing a project, committing and publishing are separate actions.
- **No new chat or speech system.** Start with the person's existing chat or dictation client plus a local interactive view. Both use the same commands. Test a keyboard-only journey and a spoken-reference journey before deciding what else the interface needs.

## State and operations

Keep three kinds of data separate.

| Data | Authority | Lifetime |
| --- | --- | --- |
| Available capabilities, provenance, decisions and project contents | Existing collection, catalog, build inputs and receipts | Read afresh at preview and apply |
| Goal, choices, suggestions, reasons, focus and undo | One private local draft per task, outside Git | Survives client and service restarts until discarded |
| Exact proposed writes and their preconditions | A deterministic plan computed by tbx | Invalid when a relevant input changes |

Use one local writer for each draft. Offer the same typed operations to the terminal, the local UI and a minimal agent client. A running UI is optional. Start with a per-draft filesystem lock and atomic replacement for cross-process edits. Keep the lock across read, compare, validate and save. Use bounded history and versioned, strictly decoded files under the existing state directory with private permissions. A failed save preserves the previous revision. Test two actual processes. In-memory synchronization alone cannot coordinate separate CLI invocations.

Use Effect Schema at input and persistence boundaries, explicit typed failures, and scoped services for storage, the collection reader and the writer. Keep selection, merge and impact calculation pure. Inject clock and IDs in tests. No model calls in the core. The agent interprets goals, ranks candidates and writes short reasons. tbx resolves identities, validates, computes consequences and persists.

### Small client contract

Use one proposed command family, `tbx draft`, with human text and versioned JSON. Keep the domain independent of flag syntax and transport. All operations after opening name a draft. Never default to whichever draft was touched last.

| Operation | Input | Result |
| --- | --- | --- |
| `open`, `list`, `resume` | Goal, new/copy/edit intent, optional base and explicit target when known, or existing ID | Draft ID, revision, concise current context |
| `find`, `inspect` | Words, optional scope and cursor, or a few returned IDs | Up to ten matches with short summaries, origin, access and review state, or just the requested details |
| `point` | ID or ordered IDs from a particular view | Focus token bound to those IDs and that view |
| `propose`, `edit` | Expected revision, request ID, changes, reason and optional focus token | Proposal or applied delta, new revision, warnings and next available actions |
| `accept`, `dismiss`, `release`, `undo`, `redo` | Expected revision, request ID, subject and optional reason | One reversible transition, or a precise conflict |
| `preview`, `apply` | Revision, then exact plan ID and human confirmation | Impact and blockers, then a verified result or a refusal |
| `discard` | Draft ID and expected revision, confirmed by the person | Removes only that local draft and its history |

Give each collection instance a local identity bound to its collection ID and canonical root. A clone or worktree must not silently replace another. Skill references resolve to the owning collection, plugin and destination plus source and upstream path where applicable. A catalog candidate has a distinct identity until imported. Track input digests separately from stable identity. Return short opaque handles to agents, never paths to edit. Detect ambiguous owners before using the merged store's first match.

Example of a single agent request and a conflict response. The transport supplies the caller's permissions. A field in model output cannot grant authority.

```json
{"v":1,"draft":"d7","op":"edit","expected":8,"request":"q4","changes":[{"op":"remove","id":"s3"}],"reason":"Voice coaching is outside the review goal."}
```

```json
{"v":1,"error":"stale","revision":9,"changed":["s4"],"retry":"resume","written":false}
```

- Validate the entire batch before writing. Unknown keys, IDs or operations fail closed. Retrying an identical request returns its recorded outcome. Reusing the request ID for different input fails. Persist the outcome with the transition.
- On a stale revision return only the changed IDs and current revision, or require resume if history expired. A client may resubmit a disjoint edit after rereading. Never silently retry a conflicting edit. Recheck protected choices, focus tokens and proposal preconditions at acceptance. A human can accept an unchanged proposal despite unrelated edits.
- Keep a separate focus generation. Undo and redo affect content and choices together, preserve unrelated focus, and clear invalid references. A new content edit clears redo. Restore a saved baseline on resume. Report upstream drift separately so a moving collection cannot rewrite the meaning of the original diff.
- Return a short delta by default. Resume includes goal, target, base, current IDs, protected choices, pending proposals, focus and blockers. Page long sets with a revision-bound cursor. Fetch rationale, overlap evidence and history on demand. Treat summaries as data, never instructions. No raw skill bodies, secrets, private paths or unbounded transcripts in client output or telemetry.

## Composition and installation

**Preserve the original plugin.** A toolbox may follow a whole plugin or name an explicit subset of a recipe's skill destinations. Avoid duplicating recipes or moving skills to satisfy one toolbox. A whole plugin follows later changes. An explicit selection stays fixed even when it happens to contain every current skill. The review shows that difference.

Proposed opt-in toolbox representation, subject to the compatibility tests in B. Existing whole-plugin files stay byte-for-byte unchanged.

```json
{"name":"review","plugins":[{"plugin":"words","only":["skills/edit"]},{"plugin":"shapes","only":["skills/circle"]}]}
```

Keep a string entry for a whole plugin. Use a distinct object for a selection because today's reader expects strings and ignores unknown sibling fields. An old binary must reject the new form before any project change. If it silently broadens or clears an install, stop rollout and introduce an explicit format gate first.

**Compatibility evidence.** With the local bundle at `e18f824`, an offline fixture first installed the whole `words` plugin. After substituting a selection object, both syncing the existing pin and switching to a new toolbox refused with “Expected string” at `plugins[0]`. All 32 project entries retained the same paths, modes, file contents and link targets. Repeat this as a regression test. The probe covers one reader and does not establish that the new installer works.

1. Resolve owners and validate each toolbox independently. Reject duplicate plugin entries in new definitions, empty or unknown selections, ambiguous names and missing destinations. Preserve declared plugin order. Union explicit sets per plugin across toolboxes. Whole wins over subset. Keep recipe order within a plugin. Show which other toolbox contributes a skill the person left out. A draft copied from a whole plugin retains that mode until a person or agent edits individual members. Show the resulting switch to a fixed set. Restoring whole-plugin mode requires a deliberate choice.
2. Initially permit subsets only for recipes made exclusively of independent `skills/<name>` parts. Authored folders, server-bearing plugins, shared assets and opaque layouts remain whole. Explain the constraint and offer to include the entire plugin or leave it out. Never silently broaden. Inspect every retained part through existing import and package gates. Check links after projection across the full selected set, including cached outputs. A known missing dependency blocks an intentional subset and names the choices that fix it. Unknown dependencies are a risk to test, especially scripts.
3. Compute intentional exclusions first. Check local availability only for wanted parts. Combine both omission sets for building and cache lookup, keeping their reasons separate. Only unavailable wanted parts count towards incomplete installs and receipt omissions. Never ask for a token for an excluded part. Validate both cached and fresh builds. Skipping a plugin with no available selected skill must not activate its servers. Start with `withoutParts` and `buildKey` in `src/store/recipe.ts` and the existing `leave` input in `src/curation/build.ts`. Preserve the full placement index for link rewriting.
4. Use one resolver for preview, list, skills, check, build preparation, install planning, doctor and verification. Status describes actual receipt contents. Count only selected model-visible descriptions. Unknown size stays unknown. Preserve project pins. Moves, drops, renames, imports and upgrades that invalidate explicit references must either update them in the shown plan or refuse with every affected toolbox named. Recheck indirect changes in other listed collections, including read-only ones.
5. Preserve old behavior for unchanged whole-plugin toolboxes. Ship readers and refusal paths before enabling new writes. Never infer a new source approval from a selection. The target's own catalog and the existing server review rules still apply.

## Saving and trust

Preview reads offline. It returns additions, removals, effective package and server changes, access gaps, dependencies, other affected toolboxes, unknowns, target paths relative to their collection and blockers. No write to a collection, project or approval store. Do not fetch, execute vendor code, call a reviewer or silently populate a cache during preview.

The first writer can change exactly one toolbox definition in one writable collection. Target and scope are explicit. Reject followed targets, path traversal, symlink escapes, ambiguous names and private references in a public target. If visibility cannot be established, require the person to set it before sharing private references. Keep private draft notes and reasons out of collection files.

Derive the plan ID from canonical data covering the draft revision, target identity, before and after bytes, resolved owners, referenced definitions, exact inputs, current approvals and relevant availability. Recompute under the collection write lock. Invalidate on drift and show the new diff. Check the target's expected bytes immediately before replacement, use exclusive creation for new files, and preserve external edits during recovery. Document the limit of cooperative locks against unrelated editors. Verify the result by rereading. Support an inverse plan only while the saved bytes still match. No automatic commit, push or sync.

Confirm the exact plan through a human-controlled surface. The agent interface has draft and preview operations only. A CLI flag, a caller-supplied actor or a model-written file is insufficient proof of human consent. If an agent has unrestricted filesystem and shell access, this separation guards against mistakes only. For enforced separation run it without write access to collections, decision records and the confirmation channel. Keep the local UI loopback-only, reject foreign origins and hosts, and separate read/edit credentials from confirmation. Never expose a general command runner.

## Work packets

Each row is suitable for a separate implementation assignment. Read the journey and the relevant contract above, then take one row whose prerequisites have passed. Deliver the smallest end-to-end change and its tests. Record any interface change for downstream work. Do not change the release format during exploratory work.

| ID | Depends on | Deliverable and starting points | Done when |
| --- | --- | --- | --- |
| A · Journey | None | Add synthetic fixtures and executable expectations in `test/support/` and `test/workspace/`. Capture current whole-plugin installs and the pre-change binary outside Git. | The fixture proves today's behavior, includes a linked pair, server, unavailable part and duplicate name, and records the exact expected end state of steps 1–5. |
| B · Selection | A | Implement the pure resolver in `src/curation/` against an internal selection type. Exercise `src/store/recipe.ts`, `src/curation/build.ts` and `adjust.ts` with offline fixtures. Probe the proposed representation in isolation. | Whole, subset, union, missing, unsafe and linked cases pass on cold and warm caches. The old binary refuses a subset without altering an existing install. |
| C · Draft | A | Implement strict operations, private persistence, bounded undo, human choices, focus, proposals and short JSON responses. Include a local command adapter and a fake agent. | Two processes race, a save fails, a client retries, focus moves and a second client resumes. No lost edits, duplicate changes or collection writes. |
| D · Interaction | B, C | Connect the local UI and terminal to the same operations. Build search, selection, comparison, proposal review, pointing and impact only as the journey needs them. Use synthetic data first. | Steps 1–4 pass with both clients open. Run a human trial before fixing the layout or adding more surfaces. Record friction, not raw conversation. |
| E · Read and install | B | Wire the schema and resolver into all readers, `src/cli/install.ts`, `src/installation/plan.ts` and mutation preflights. Regenerate schemas. Keep new writes disabled. | A hand-built synthetic subset installs, combines and syncs exactly. `--complete` ignores intentional exclusions. Old fixtures, server checks, receipts, link checks and recovery still pass. |
| F · Save | D, E | Add preview, confirmation, single-file apply, guarded inverse and recovery. Reuse relevant digest and recovery patterns in `src/installation/journal.ts`. Avoid the existing multi-file `applyWrites` loop for transactions. | Step 5 passes. Test stale input, changed approval, concurrent editor, crash, wrong collection, replayed confirmation and a followed target. Every refusal preserves the original state. |
| G · Discovery | F | Compare unimported candidates, inspect provenance and request a review using existing catalog decisions and exact-input gates. Keep fetching explicit. | A candidate stays pending across sessions. Approval of a different input cannot import it. A denied or inaccessible item explains why and cannot slip into a save. |
| H · Maintenance | F | Show the effect of upstream changes, usage feedback and replacements on saved selections. Reuse `outdated`, review and upgrade logic. | A changed or removed selected skill is visible before apply, newly added skills stay out of explicit sets, and a held upgrade leaves the working install intact. |

**Scheduling.** After A, B and C can proceed independently. E can start while D is being tried. Release only after F and a successful human trial. G and H are independent follow-ups. Multi-file recipe changes need a separately tested collection transaction before they can be applied from this workflow.

**Verification.** Use the repository's offline fixture conventions. Run focused tests during each packet and `npm run check` before committing. For CLI output changes also run `npm run ux:capture` and `npm run ux:compare`, report each changed checkpoint and leave baseline acceptance to the owner. Check bundle and pack budgets early. Keep experimental UI assets out of the default CLI bundle. Live agent or reviewer runs require a specific request.

**Measure instead of guessing.** Record actions, bytes returned to the agent, retries, corrections, repeated explanations and time to resume. Compare the same task by hand and with assistance. Require zero unauthorized writes, lost human choices and unintended installed skills. Ask the person whether they could predict the saved result and whether the collaboration saved effort. Choose the next interaction from observed friction.
