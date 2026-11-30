# Approvals a model read

Status: **proposed**, 2026-11-30, for the owner's review. Step 5 of docs/design/model-review.md; nothing here is built. `upgrade --review` works today without it: an applied recommendation is recorded with `basis: upgrade`, like an unread upgrade, and upgrade prints it in its own list ("Recommended by the reviewer, not read by you").

## The change

A catalog decision (`catalog/<id>/entry.json`, `parts.<path>.decision`) gains a third `basis`, and a field that says which model read the input:

```json
{
  "state": "allow",
  "input": "git:<tree id>",
  "commit": "<sha>",
  "date": "2026-12-26",
  "basis": "model",
  "reviewedBy": { "model": "<model id>", "date": "2026-12-26", "probability": 0.97 }
}
```

- `review`: the owner (or an agent for the owner) read that input. Unchanged.
- `model`: a model read the change to that input and recommended apply, and the owner confirmed. `reviewedBy.model` is the model that made the final decision (the escalation model when there was one); `probability` is its probability of `apply` when the provider gave one.
- `upgrade`: no review recorded. Unchanged, and it keeps meaning what the catalog knows: approvals moved before this change may have had a model's recommendation, but nothing recorded it.

`reviewedBy` is allowed only with `basis: model`, and required there.

## Who writes it

`movedApproval` (`src/curation/gate.ts`) takes the verdict of an applied item: `basis: review` when the new input is the one the owner reviewed (as today), else `basis: model` with `reviewedBy` when the item was applied on a model's recommendation, else `basis: upgrade`. A command reviewer counts as a model for this (its label is recorded as `model`), since tbx cannot tell what it runs. `--reviewed` (the owner read it) stays `basis: upgrade` unless the owner records a review: tbx does not take the owner's word at the input, only `tbx catalog reviewed`.

## What reads it

- `tbx check` (`src/curation/check.ts`): today every allow whose basis is not `upgrade` must have a review record at the same input. `basis: model` instead requires `reviewedBy` and no review record at that input; `basis: review` is unchanged.
- `tbx outdated`: "Approved without reading" splits into "Read by a model" and "No review recorded".
- `tbx catalog --basis model|upgrade|review` filters; the part line says "(read by <model>)" for `model`.
- The gate does not change: it checks that an allow exists at the input, whatever its basis.

## Format

A new enum value and field in the catalog entry schema, so the JSON Schema (`schemas/catalog-entry.schema.json`) changes and older tbx versions reject entries that use it. Collections need no migration: existing decisions stay valid.

## Open for the owner

- Does `basis: model` expire? For example, after three upgrades in a row without the owner reading the part, `tbx outdated` could list it with the unread ones again.
- Should a part on `basis: model` count as reviewed for `tbx catalog reviewed`'s freshness, or stay "not read by you" there?
