// The synthetic world every journey and agent trial uses (test/workspace/): a disposable collection (a Git repository), a local Git upstream with
// one new commit, a stub npm registry and a throwaway HOME. Nothing real is read or changed.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import "./fixed-dates.ts"
import { approveAll, git, upstreamRepo, write } from "./fixtures.ts"
import { approved, serverInput, sourceEntry } from "./helpers.ts"

export const repo = path.resolve(import.meta.dirname, "../..")
export const cli = path.join(repo, "dist/tbx.mjs")

export interface Fixture {
  readonly root: string
  readonly collection: string
  readonly home: string
  /** The environment tbx runs in: the throwaway HOME, the collection and the stub npm first on PATH. */
  readonly env: NodeJS.ProcessEnv
  /** `tbx outdated --json`, as the OpenTUI prototype reads it. */
  readonly pending: string
  readonly run: (args: ReadonlyArray<string>) => string
}

/** Builds the fixture in `root`, an empty folder the caller removes. */
export function buildFixture(root: string): Fixture {
  const { up } = upstreamRepo(root)
  const collection = path.join(root, "collection"), home = path.join(root, "home"), bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  // Published 11 days before the capture, so "published 11 days ago" reads the same on any day.
  const published = new Date(Date.now() - 11 * 86_400_000 - 3_600_000).toISOString()
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho '{"dist-tags":{"latest":"1.1.0"},"time":{"1.1.0":"${published}"}}'\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, "cache"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_STATE_HOME: path.join(home, "state"), TOOLBOX_COLLECTION: collection, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TERM: "xterm-256color", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" }
  const run = (args: ReadonlyArray<string>) => execFileSync(process.execPath, [cli, ...args, "--store", collection], { env, encoding: "utf8", stdio: "pipe" })
  execFileSync(process.execPath, [cli, "collection", "init", "--dir", collection], { env, stdio: "pipe" })
  const server = { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] }
  write(collection, {
    "sources.json": { sources: { up: { url: `file://${up}`, license: "MIT" } } },
    "servers/tool.json": { name: "tool", description: "A pinned server.", server },
    "catalog/tool/entry.json": { id: "tool", title: "Tool", kind: "mcp-server", locator: { npm: "@example/tool" }, install: "project", categories: ["test"], listed: { date: "2026-11-01" }, parts: { server: approved(serverInput({ server }), undefined) } }
  })
  approveAll(collection, "up", up)
  run(["import", "up", "skills/tdd", "--into", "p1"])
  run(["import", "up", "skills/helper", "--into", "p2"])
  write(up, { "skills/helper/README.md": "plain, revised\n", "skills/tdd/new.sh": "echo new\n" })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v2"])
  run(["update"])
  // A collection is a Git repository in real use: upgrade commits its changes there.
  git(collection, ["init", "-q"])
  git(collection, ["add", "-A"])
  git(collection, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"])
  const pending = path.join(root, "pending.json")
  fs.writeFileSync(pending, run(["outdated", "--json"]))
  return { root, collection, home, env, pending, run }
}

/** Named fixture changes a scenario can ask for before it runs. */
export const setups: Record<string, (fixture: Fixture) => void> = {
  "missing-source": (f) => write(f.collection, { "catalog/missing/entry.json": sourceEntry("missing", { git: "file:///nonexistent-tbx-ux-fixture.git" }) })
}
