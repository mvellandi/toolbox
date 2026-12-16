import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { previewMaintenance } from "../src/draft/maintenance.ts"
import type { Effect } from "effect"
import { curationFixture, installed, reviewDefinition, reviewPath, snapshotTree, succeeded } from "./support/curation-journey.ts"
import type { CurationFixture } from "./support/curation-journey.ts"
import { git, PLUGIN_SCHEMA, write } from "./support/fixtures.ts"
import { approved, approvedEntry, inputOf, tmpDir } from "./support/helpers.ts"

type View = Effect.Success<ReturnType<typeof previewMaintenance>>

function setup(t: { after(f: () => void): void }) {
  const root = tmpDir("tbx-maintenance-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  return { ...curationFixture(root), root }
}

function inspectSaved(fixture: CurationFixture, request: Record<string, unknown> = {}) {
  const script = path.join(import.meta.dirname, "workspace/interaction/maintenance.ts")
  const result = spawnSync(process.execPath, [script, JSON.stringify({ v: 1, op: "maintenance", toolbox: "review", ...request }), "--store", fixture.collection], {
    env: { ...process.env, ...fixture.env }, encoding: "utf8", timeout: 15_000
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return JSON.parse(result.stdout) as View
}

const md = (name: string) => `---\nname: ${name}\ndescription: Help with ${name}.\n---\n`
const pick = (plugin: string, name: string) => ({ plugin, to: "skills/" + name })

test("saved maintenance previews selected upstream changes and keeps held upgrades and new fixed selections separate", (t) => {
  const f = setup(t), source = "kit", plugin = "review-tools"
  const up = path.join(f.root, "kit-upstream"), repo = path.join(f.env.HOME, ".cache/toolbox-sources/kit.git")
  const manifest = { $schema: PLUGIN_SCHEMA, name: plugin, version: "1.0.0" }
  git(f.root, ["init", "-q", "-b", "main", up])
  write(up, { "kit/plugin.json": manifest, "kit/skills/check/SKILL.md": md("check"), "kit/skills/retire/SKILL.md": md("retire") })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-qm", "Initial kit"])
  const original = git(up, ["rev-parse", "HEAD"])
  const parts = ["skills/check", "skills/retire"].map((p) => ({ source, path: "kit/" + p, to: p, revision: original, input: inputOf(up, original, "kit/" + p) }))
  const entry = approvedEntry(source, "file://" + up, original, Object.fromEntries(parts.map((part) => [part.path, part.input])), {
    trials: [{ date: "2026-11-02", parts: ["kit/skills/check"], commit: original, harness: "codex" }]
  })
  const entryPath = "catalog/kit/entry.json", recipePath = `plugins/${plugin}/recipe.json`
  write(f.collection, {
    [entryPath]: entry, [`plugins/${plugin}/plugin.json`]: manifest,
    [recipePath]: { parts, follows: { source, path: "kit", revision: original } },
    [reviewPath]: { name: "review", plugins: [{ plugin, only: ["skills/check", "skills/retire"] }] },
    "toolboxes/whole-review.json": { name: "whole-review", plugins: [plugin] }
  })
  git(f.root, ["clone", "-q", "--bare", "file://" + up, repo])
  succeeded(f.install(["use", "review", "--complete"]), "install pinned review")
  const project = snapshotTree(f.project)
  const before = fs.readFileSync(path.join(f.collection, recipePath))
  write(up, { "kit/skills/check/check.js": "export const message = 'Starting checks'\n", "kit/skills/fresh/SKILL.md": md("fresh") })
  fs.rmSync(path.join(up, "kit/skills/retire"), { recursive: true })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-qm", "Change check, retire one, and add fresh"])
  git(repo, ["fetch", "-q", "origin", "main:main"])
  const newRevision = git(up, ["rev-parse", "HEAD"])

  const untouched = { collection: snapshotTree(f.collection), cache: snapshotTree(f.env.XDG_CACHE_HOME), home: snapshotTree(f.env.HOME) }
  const fixed = inspectSaved(f).packages.find((pkg) => pkg.plugin === plugin)!
  assert.deepEqual(fixed.feedback, [{ to: "skills/check", trials: [{ date: "2026-11-02", harness: "codex", input: "selected-revision" }] }])
  assert.deepEqual(fixed.updates.map(({ to, upstream, effect }) => ({ to, upstream, effect })), [
    { to: "skills/check", upstream: "changed", effect: "changes-if-approved" },
    { to: "skills/retire", upstream: "removed", effect: "keeps-installed" },
    { to: "skills/fresh", upstream: "added", effect: "stays-out" }
  ])
  assert.equal(inspectSaved(f, { toolbox: "whole-review" }).packages[0]?.updates.at(-1)?.effect, "held")
  assert.deepEqual({ collection: snapshotTree(f.collection), cache: snapshotTree(f.env.XDG_CACHE_HOME), home: snapshotTree(f.env.HOME) }, untouched)
  assert.deepEqual(snapshotTree(f.project), project)

  const held = succeeded(f.run(["upgrade", "--yes", "--no-commit", plugin]), "held upgrade")
  assert.match(held, /needs review/)
  assert.deepEqual(fs.readFileSync(path.join(f.collection, recipePath)), before)
  assert.deepEqual(snapshotTree(f.project), project)
  write(f.collection, { [entryPath]: { ...entry, parts: {
    ...entry.parts, "kit/skills/fresh": approved(inputOf(up, newRevision, "kit/skills/fresh"), newRevision)
  } } })
  assert.equal(inspectSaved(f, { toolbox: "whole-review" }).packages[0]?.updates.at(-1)?.effect, "joins-if-approved")
  succeeded(f.run(["upgrade", "--reviewed", "--yes", "--no-commit", plugin]), "approved upgrade")
  const applied = fs.readFileSync(path.join(f.collection, recipePath), "utf8")
  assert.match(applied, /skills\/fresh/)
  assert.deepEqual(snapshotTree(f.project), project, "apply only changes the collection")
  succeeded(f.install(["use", "review", "--complete"]), "reinstall fixed selection")
  assert.deepEqual(installed(f.project).plugins[0]?.skills, ["check", "retire"])
  succeeded(f.install(["use", "whole-review", "--complete"]), "install whole selection")
  assert.deepEqual(installed(f.project).plugins[0]?.skills, ["check", "fresh", "retire"])
})

test("replacement preview reports exact additions and removals, and checks dependencies without saving", (t) => {
  const f = setup(t)
  write(f.collection, { [reviewPath]: reviewDefinition })
  const before = snapshotTree(f.collection)
  const replace = (add: ReturnType<typeof pick>) => inspectSaved(f, { replacement: { remove: pick("words", "edit"), add } }).replacement!
  const valid = replace(pick("words", "voice"))
  assert.deepEqual(valid.blockers, [])
  assert.deepEqual(valid.remove, pick("words", "edit"))
  assert.deepEqual(valid.add, pick("words", "voice"))
  assert.deepEqual(valid.plugins, [{ plugin: "words", only: ["skills/voice"] }, { plugin: "shapes", only: ["skills/circle"] }])
  assert.match(replace(pick("linked", "outline")).blockers.join("\n"), /links to.*fill/)
  assert.match(replace(pick("extras", "notes")).blockers.join("\n"), /private references|unavailable/)
  assert.deepEqual(snapshotTree(f.collection), before)
  assert.deepEqual(snapshotTree(f.env.XDG_CACHE_HOME), {})
})
