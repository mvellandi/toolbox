// `update` and `upgrade` on a collection: upstream changes sorted into ready and needs review,
// the reviewer port, server versions, commits without a push.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { approveAll, git, upstreamRepo, write } from "./fixtures.ts"
import { approved, serverInput, tbx, tmpDir } from "./helpers.ts"

function setup() {
  const root = tmpDir("tbx-upgrade-")
  const { up } = upstreamRepo(root)
  const coll = path.join(root, "coll"), bin = path.join(root, "bin"), home = path.join(root, "home")
  fs.mkdirSync(bin)
  // A fake npm: every package's newest version is 1.1.0, published on 2026-11-20.
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho '{"dist-tags":{"latest":"1.1.0"},"time":{"1.1.0":"2026-11-20T00:00:00.000Z"}}'\n`, { mode: 0o755 })
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", HOME: home, XDG_CACHE_HOME: path.join(home, "xdg"), XDG_CONFIG_HOME: path.join(home, "config"), PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  assert.equal(tbx(["collection", "init", "--dir", coll]).status, 0)
  write(coll, {
    "sources.json": { sources: { up: { url: `file://${up}`, license: "MIT" } } },
    "servers/tool.json": JSON.stringify({ name: "tool", description: "A pinned server.", server: { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] } }, null, 2) + "\n",
    "catalog/tool/entry.json": {
      id: "tool", title: "Tool", kind: "mcp-server", locator: { npm: "@example/tool" }, install: "project", categories: ["test"], listed: { date: "2026-11-01" },
      parts: { server: approved(serverInput({ server: { type: "stdio", command: "npx", args: ["-y", "@example/tool@1.0.0"] } }), undefined) }
    }
  })
  approveAll(coll, "up", up)
  const run = (args: Array<string>, extra: Record<string, string> = {}) => tbx([...args, "--store", coll], { ...env, ...extra })
  const ok = (args: Array<string>, extra: Record<string, string> = {}) => {
    const r = run(args, extra)
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`)
    return r.stdout
  }
  ok(["import", "up", "skills/tdd", "--into", "p1"])
  ok(["import", "up", "skills/helper", "--into", "p2"])
  ok(["create", "all", "--plugins", "p1,p2"])
  // The collection is a git repository with a remote, which upgrade must not push to.
  const remote = path.join(root, "remote.git")
  git(root, ["init", "-q", "--bare", remote])
  git(coll, ["init", "-q", "-b", "main"])
  git(coll, ["add", "-A"])
  git(coll, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "start"])
  git(coll, ["remote", "add", "origin", remote])
  git(coll, ["push", "-q", "origin", "main"])

  // Upstream: helper's text changes (ready); tdd gets a script (needs review).
  write(up, { "skills/helper/README.md": "plain, revised\n", "skills/tdd/new.sh": "echo new\n" })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v2"])
  return { root, up, coll, env, run, ok, remote }
}

test("update reports; upgrade applies what is ready, holds what needs review, commits and never pushes", () => {
  const { up, coll, run, ok, remote } = setup()
  const updated = ok(["update"])
  assert.match(updated, /^Fetched 1 of 1 sources and the npm versions of 1 pinned servers\.\nUpgradable: 1 ready, 2 need review\./)

  const preview = ok(["upgrade", "--preview"])
  assert.match(preview, /Ready:\n {2}\+ p2\/skills\/helper {2}up [0-9a-f]{7}\.\.[0-9a-f]{7} {2}text only/)
  assert.match(preview, /Needs review \(applied with --reviewed\):\n {2} {2}p1\/skills\/tdd .*files other than Markdown changed: new\.sh\n {2} {2}servers\/tool\.json {2}@example\/tool 1\.0\.0\.\.1\.1\.0/)
  assert.match(preview, /Preview only: 1 change\(s\) marked \+ would be applied; nothing was changed\./)
  assert.match(ok(["upgrade"]), /Not applied: no terminal to confirm\. After the user approves, rerun with --yes\./)

  const applied = ok(["upgrade", "--yes"])
  const head = git(up, ["rev-parse", "HEAD"])
  assert.match(applied, /p2\/skills\/helper: [0-9a-f]{7}\.\.[0-9a-f]{7}\np2 is now 0\.1\.1\./)
  assert.match(applied, /Committed [0-9a-f]+ \(undo: `git -C .* revert HEAD`\)\. Push when you are ready; tbx never pushes\./)
  assert.match(applied, /Projects get this with `tbx sync` in each project that uses toolbox all\./)
  // The confirmed upgrade moved helper's approval past an input nobody read; outdated keeps saying so.
  assert.match(applied, /Approved without reading .*\n {2}up:skills\/helper\n/)
  const entry = JSON.parse(fs.readFileSync(path.join(coll, "catalog/up/entry.json"), "utf8"))
  assert.deepEqual([entry.parts["skills/helper"].decision.basis, entry.parts["skills/helper"].decision.commit, entry.parts["skills/helper"].review.commit === head], ["upgrade", head, false])
  assert.match(ok(["outdated"]), /Approved without reading .*\n {2}up:skills\/helper\tapproved \d{4}-\d{2}-\d{2} at [0-9a-f]{7}; last read 2026-11-01 at [0-9a-f]{7}/)
  assert.match(ok(["catalog", "--basis", "upgrade", "--parts"]), /^up:skills\/helper {2}read {2}allow \(approved without reading\) {2}in p2 {2}\(changed upstream since review\)\n/)
  const p2 = JSON.parse(fs.readFileSync(path.join(coll, "plugins/p2/recipe.json"), "utf8"))
  assert.equal(p2.parts[0].revision, head)
  assert.equal(p2.parts[0].input, `git:${git(up, ["rev-parse", `${head}:skills/helper`])}`)
  assert.equal(git(coll, ["status", "--porcelain"]), "")
  assert.equal(git(coll, ["log", "-1", "--format=%s"]), "tbx upgrade: 1 change(s)")
  assert.notEqual(git(remote, ["rev-parse", "main"]), git(coll, ["rev-parse", "HEAD"]), "nothing was pushed")

  // What needs review is applied after review, servers too (the file keeps its layout).
  const reviewed = ok(["upgrade", "--reviewed", "--yes"])
  assert.match(reviewed, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
  assert.match(reviewed, /servers\/tool\.json: @example\/tool 1\.0\.0\.\.1\.1\.0/)
  assert.match(fs.readFileSync(path.join(coll, "servers/tool.json"), "utf8"), /"-y",\n {6}"@example\/tool@1\.1\.0"/)
  assert.match(reviewed, /tool:server/, "the server's approval moved with its pin")
  const checked = run(["check"])
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  assert.match(ok(["upgrade"]), /^Up to date: every imported skill and pinned server\./)
  ok(["build", "--offline"])
  assert.equal(run(["upgrade", "nope"]).status, 1)
})

test("upgrade --review: the reviewer reads untrusted text in an empty folder; its verdicts decide", () => {
  const { root, coll, env, ok } = setup()
  // A fake reviewer: records its working folder and packet, recommends applying tdd.
  const script = path.join(root, "reviewer.mjs")
  fs.writeFileSync(script, `import fs from "node:fs"
const file = process.argv.find((a) => a.startsWith("@")).slice(1)
fs.writeFileSync(${JSON.stringify(path.join(root, "seen.json"))}, JSON.stringify({ cwd: fs.readdirSync(process.cwd()), packet: fs.readFileSync(file, "utf8") }))
console.log("Sure:\\n" + JSON.stringify({ items: [{ id: "p1/skills/tdd", summary: "Adds a script.", risks: [], recommendation: "apply", reason: "Harmless." }] }))
`)
  const noReviewer = tbx(["upgrade", "--review", "--yes", "--store", coll], env)
  assert.match(noReviewer.stderr, /no reviewer configured: add \{"reviewer"/)

  write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script] } } })
  const out = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(out, /Reviewer \(.*reviewer\.mjs\) read 1 item\(s\)\.\n\np1\/skills\/tdd: APPLY: Harmless\.\n {2}Adds a script\./)
  assert.match(out, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
  const seen = JSON.parse(fs.readFileSync(path.join(root, "seen.json"), "utf8"))
  assert.deepEqual(seen.cwd, ["review.md"], "the reviewer runs in a folder with only the packet")
  assert.match(seen.packet, /## Item p1\/skills\/tdd\n[\s\S]*### Changed file new\.sh \(diff\)\n<<<UNTRUSTED\n[\s\S]*\+echo new\n[\s\S]*UNTRUSTED>>>/)
})

test("upgrade --review: nothing left out of the packet is recommended; the reviewer's output is never printed", () => {
  const { root, up, env, ok } = setup()
  // A reviewer that recommends everything it sees, and records that it ran.
  const script = path.join(root, "reviewer.mjs"), ran = path.join(root, "ran")
  fs.writeFileSync(script, `import fs from "node:fs"
fs.writeFileSync(${JSON.stringify(ran)}, "")
console.log(JSON.stringify({ items: [{ id: "p1/skills/tdd", recommendation: "apply", reason: "Fine." }] }))
`)
  write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script] } } })
  const commit = (files: Record<string, unknown>) => {
    write(up, files)
    git(up, ["add", "-A"])
    git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "next"])
  }
  const applied = /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/

  // A diff over the limit is held, not cut and sent.
  commit({ "skills/tdd/big.sh": `${"echo filler\n".repeat(6000)}` })
  const big = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(big, /p1\/skills\/tdd: held without review; the reviewer would not see all of it \(Changed file big\.sh \(diff\): over 60000 characters\)/)
  assert.doesNotMatch(big, applied)
  assert.equal(fs.existsSync(ran), false, "the reviewer is not asked about an item it cannot see whole")

  // So is a binary file.
  fs.rmSync(path.join(up, "skills/tdd/big.sh"))
  commit({ "skills/tdd/logo.bin": "\u0000\u0001binary\u0000" })
  const binary = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(binary, /held without review; .*Changed file logo\.bin \(diff\): a binary file/)
  assert.doesNotMatch(binary, applied)
  assert.equal(fs.existsSync(ran), false)

  // A reviewer that echoes its packet: the answer is unreadable, and none of it is printed.
  fs.rmSync(path.join(up, "skills/tdd/logo.bin"))
  commit({ "skills/tdd/new.sh": "echo SECRET-UPSTREAM-TEXT\n" })
  fs.writeFileSync(script, `import fs from "node:fs"
const file = process.argv.find((a) => a.startsWith("@")).slice(1)
process.stdout.write(fs.readFileSync(file, "utf8"))
process.stderr.write(fs.readFileSync(file, "utf8"))
`)
  const echoed = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(echoed, /the reviewer gave no readable answer \(exit 0, \d+ characters on standard output, \d+ on standard error\)\nNothing from the review is applied\./)
  assert.doesNotMatch(echoed, /SECRET-UPSTREAM-TEXT|UNTRUSTED/)
  assert.doesNotMatch(echoed, applied)
})
