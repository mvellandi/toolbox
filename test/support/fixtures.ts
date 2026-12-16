// Git fixtures shared by the build and collection tests: a synthetic upstream repository and a
// collection around it. No real skill content.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import harnesses from "../../src/harness/harnesses.json" with { type: "json" }

export const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", GIT_CONFIG_NOSYSTEM: "1" }
export const git = (dir: string, args: Array<string>) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim()
export const write = (root: string, files: Record<string, unknown>) => {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2))
  }
}
export const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

/** A machine on the verified versions, independent of tools installed on the test host. */
export function verifiedHarnesses(state: string) {
  const entries = harnesses.entries.map(({ id, verified }) => {
    const dir = path.join(state, "versions", id)
    fs.mkdirSync(path.join(dir, verified), { recursive: true })
    return { id, detect: { newestDirIn: dir } }
  })
  write(state, { "toolbox/harnesses.json": { entries } })
}

/** An upstream repository with two skills that link to each other, a script and a link. */
export function upstreamRepo(root: string) {
  const up = path.join(root, "upstream")
  git(root, ["init", "-q", "-b", "main", up])
  git(up, ["config", "uploadpack.allowFilter", "true"])
  git(up, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  write(up, {
    "skills/tdd/SKILL.md": "---\nname: tdd\ndescription: >-\n  Test first.\n  Over two lines.\n---\n\n# tdd\n\nSee [helper](../helper/README.md) and [gone](../missing/x.md).\nAsk `prototype` first.\n",
    "skills/tdd/run.sh": "#!/bin/sh\necho run\n",
    "skills/tdd/refs/deep.md": "Back to `tdd` via ../helper/ and **prototype**.\n",
    "skills/helper/SKILL.md": "---\nname: helper\ndescription: Helps.\n---\n\nUse `tdd` and **prototype**. Link: ../tdd/SKILL.md\n",
    "skills/helper/README.md": "plain\n"
  })
  fs.chmodSync(path.join(up, "skills/tdd/run.sh"), 0o755)
  fs.symlinkSync("SKILL.md", path.join(up, "skills/tdd/alias.md"))
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v1"])
  return { up, commit: git(up, ["rev-parse", "HEAD"]) }
}

const SCHEMAS = "https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/"

/**
 * A test convenience, not what an owner does: a catalog entry for `id` that has read and approved
 * every folder and file of `repo` at its HEAD (kept: approvals of earlier commits stay).
 */
export function approveAll(coll: string, id: string, repo: string, url = `file://${repo}`, extra: Record<string, unknown> = { license: "MIT" }) {
  const commit = git(repo, ["rev-parse", "HEAD"])
  const file = path.join(coll, "catalog", id, "entry.json")
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as { parts: Record<string, unknown> } : { parts: {} }
  const parts: Record<string, unknown> = { ...old.parts }
  for (const line of git(repo, ["ls-tree", "-r", "-t", commit]).split("\n").filter(Boolean)) {
    const [meta, p] = line.split("\t") as [string, string]
    const input = `git:${meta.split(" ")[2]}`
    parts[p] ??= { review: { date: "2026-11-01", commit, input }, decision: { state: "allow", input, commit, date: "2026-11-01", basis: "review" } }
  }
  const cats = path.join(coll, "catalog", "categories.json")
  const known = fs.existsSync(cats) ? (JSON.parse(fs.readFileSync(cats, "utf8")) as { categories: Record<string, unknown> }).categories : {}
  if (!known.test) write(coll, { "catalog/categories.json": { $schema: `${SCHEMAS}catalog-categories.schema.json`, categories: { ...known, test: { title: "Test" } } } })
  write(coll, { [`catalog/${id}/entry.json`]: { $schema: `${SCHEMAS}catalog-entry.schema.json`, ...old, id, title: id, kind: "skills", locator: { git: url }, categories: ["test"], listed: { date: "2026-11-01" }, ...extra, parts } })
}

/** An empty collection with the upstream as source `up` (every part approved at its HEAD) and a toolbox `all` of `plugins`. */
export function collectionBase(coll: string, up: string, plugins: Array<string> = []) {
  const $schema = (kind: string) => `https://raw.githubusercontent.com/mvellandi/toolbox/main/schemas/${kind}.schema.json`
  write(coll, {
    "toolbox-collection.json": { $schema: $schema("collection"), format: 1, id: "c-0123456789ab", name: "Test" },
    "toolboxes/all.json": { $schema: $schema("toolbox"), name: "all", plugins }
  })
  fs.mkdirSync(path.join(coll, "plugins"), { recursive: true })
  approveAll(coll, "up", up)
}

export const files = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p)
      if (e.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(p)}`
      else if (e.isDirectory()) walk(p)
      else if (e.name !== "recipe.json") out[rel] = `${(fs.statSync(p).mode & 0o111) ? "x " : ""}${fs.readFileSync(p, "utf8")}`
    }
  }
  walk(dir)
  return out
}
