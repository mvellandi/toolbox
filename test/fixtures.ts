// Git fixtures shared by the build and collection tests: a synthetic upstream repository and a
// legacy store around it. No real skill content.
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", GIT_CONFIG_NOSYSTEM: "1" }
export const git = (dir: string, args: Array<string>) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim()
export const write = (root: string, files: Record<string, unknown>) => {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2))
  }
}
export const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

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

export function storeBase(store: string, up: string) {
  write(store, {
    "definitions/all.json": { name: "all", plugins: ["p1", "p2"] },
    "sources.json": { sources: { up: { url: `file://${up}`, license: "MIT" } } }
  })
  fs.mkdirSync(path.join(store, "plugins"), { recursive: true })
}

export const files = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p)
      if (e.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(p)}`
      else if (e.isDirectory()) walk(p)
      else if (!["upstream.json", "adapt.json"].includes(e.name)) out[rel] = `${(fs.statSync(p).mode & 0o111) ? "x " : ""}${fs.readFileSync(p, "utf8")}`
    }
  }
  walk(dir)
  return out
}

/** The legacy content hash of a folder (upstream.json `hash`), computed independently of the CLI. */
export const treeHash = (dir: string) => {
  const all: Array<string> = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else all.push(p)
    }
  }
  walk(dir)
  const h = createHash("sha256")
  for (const f of all.sort()) {
    h.update(path.relative(dir, f) + "\0")
    h.update(fs.lstatSync(f).isSymbolicLink() ? "link:" + fs.readlinkSync(f) : fs.readFileSync(f))
    h.update("\0")
  }
  return h.digest("hex").slice(0, 16)
}
