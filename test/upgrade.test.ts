// `update` and `upgrade` on a collection: upstream changes sorted into ready and needs review,
// the reviewer port, server versions, commits without a push.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { approveAll, git, upstreamRepo, write } from "./support/fixtures.ts"
import { approved, serverInput, sourceEntry, tbx, tmpDir } from "./support/helpers.ts"
import { stubNpm } from "./support/npm-fixture.ts"

const FAKE_OPENROUTER = path.join(import.meta.dirname, "support", "fake-openrouter.mjs")

function setup() {
  const root = tmpDir("tbx-upgrade-")
  const { up } = upstreamRepo(root)
  const coll = path.join(root, "coll"), bin = path.join(root, "bin"), home = path.join(root, "home")
  fs.mkdirSync(bin)
  // Keep the age in the preview stable, as in the workstation fixture.
  stubNpm(bin, new Date(Date.now() - 11 * 86_400_000 - 3_600_000).toISOString())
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
  assert.match(preview, /Needs review:\n {2} {2}p1\/skills\/tdd .*files other than Markdown changed: new\.sh\n {2} {2}servers\/tool\.json {2}@example\/tool 1\.0\.0\.\.1\.1\.0/)
  assert.match(preview, /Preview only: 1 change\(s\) marked \+ would be applied; nothing was changed\.\nApply them: `tbx upgrade` \(it asks first; `--yes` once the user approved\)\.\nRead what needs review \(listed above\): `tbx upgrade --preview --diff`; then apply what you approve, by plugin or server name: `tbx upgrade --reviewed p1 tool`\.\n/)
  assert.match(preview, /servers\/tool\.json .*1\.1\.0, published 11 days ago; new package code\n/)
  assert.match(ok(["upgrade"]), /Not applied: no terminal to confirm\. After the user approves, rerun with --yes\./)

  const applied = ok(["upgrade", "--yes"])
  const head = git(up, ["rev-parse", "HEAD"])
  assert.match(applied, /^\np2\/skills\/helper: [0-9a-f]{7}\.\.[0-9a-f]{7}\np2 is now 0\.1\.1\./, "with --yes the outcome comes first, without the lists")
  assert.match(applied, /\nNot applied, needs review: p1\/skills\/tdd, servers\/tool\.json \(`tbx upgrade --preview --diff`\)\.\n$/, "after --yes, only what is left")
  assert.match(applied, /Committed [0-9a-f]+ \(undo: `git -C .* revert HEAD`\)\. Push when you are ready; tbx never pushes\./)
  assert.match(applied, /Projects get this with `tbx sync` in each project that uses toolbox all\./)
  // The confirmed upgrade moved helper's approval past an input nobody read: the commit records it, outdated lists it.
  assert.doesNotMatch(applied, /approved without reading/i, "not a task for this upgrade")
  assert.match(git(coll, ["log", "-1", "--format=%b"]), /Approved without reading \(the catalog review pass reads them\): p2\/skills\/helper/)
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

  const serverOnly = ok(["upgrade", "tool"])
  assert.match(serverOnly, /Nothing to apply without review\.\nRead what needs review \(listed above\): `tbx upgrade --preview --diff`; then apply what you approve, by plugin or server name: `tbx upgrade --reviewed tool`\.\n$/)
  assert.doesNotMatch(serverOnly, /Review eligible parts/)

  const serverDiff = ok(["upgrade", "--preview", "--diff", "tool"])
  assert.match(serverDiff, /Install scripts added or changed: postinstall\nNew dependencies: example-transport\nExecutable mapping \(bin\) changed\./)
  assert.match(serverDiff, /Changed files:\n  package\.json\n  dist\/server\.js\ndiff --git a\/package\.json b\/package\.json/)
  assert.match(serverDiff, /Read the full package diff: `npm diff --diff=@example\/tool@1\.0\.0 --diff=@example\/tool@1\.1\.0 --ignore-scripts --no-diff-name-only`\./)
  const unavailable = ok(["upgrade", "--preview", "--diff", "tool"], { TBX_TEST_FAIL_NPM_DIFF: "1" })
  assert.match(unavailable, /Changed files could not be listed by npm\.\nnpm could not compare package\.json\.\nRead the full package diff:/)
  assert.match(unavailable, /Nothing to apply without review\./)
  assert.match(fs.readFileSync(path.join(coll, "servers/tool.json"), "utf8"), /@example\/tool@1\.0\.0/)
  assert.equal(git(coll, ["status", "--porcelain"]), "")

  // What needs review is applied after review, servers too (the file keeps its layout).
  const reviewed = ok(["upgrade", "--reviewed", "--yes"])
  assert.match(reviewed, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
  assert.match(reviewed, /servers\/tool\.json: @example\/tool 1\.0\.0\.\.1\.1\.0/)
  assert.match(fs.readFileSync(path.join(coll, "servers/tool.json"), "utf8"), /"-y",\n {6}"@example\/tool@1\.1\.0"/)
  assert.match(git(coll, ["log", "-1", "--format=%b"]), /Approved without reading \(the catalog review pass reads them\): p1\/skills\/tdd, servers\/tool\.json/, "the server's approval moved with its pin")
  const checked = run(["check"])
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  assert.match(ok(["upgrade"]), /^Up to date\./)
  ok(["build", "--offline"])
  assert.equal(run(["upgrade", "nope"]).status, 1)
})

test("update: a source that cannot be fetched is named with git's reason, not its closing advice", () => {
  const { coll, ok } = setup()
  write(coll, { "catalog/missing/entry.json": sourceEntry("missing", { git: "file:///nonexistent-tbx-test.git" }) })
  const updated = ok(["update"])
  assert.match(updated, /^Fetched 1 of 2 sources/m)
  assert.match(updated, /\n {2}not fetched: source `missing`: '\/nonexistent-tbx-test\.git' does not appear to be a git repository\. No plugin uses it\.\n/)
  assert.doesNotMatch(updated, /repository exists|correct access rights/)
})

test("a source the recipes use that cannot be fetched: named with its plugins, at the top and again under the outcome", () => {
  const { up, ok } = setup()
  fs.renameSync(up, `${up}-gone`)
  const updated = ok(["update"])
  assert.match(updated, /\n {2}not fetched: source `up`: .*\. Used by p1, p2: compared with the copy fetched earlier, so newer upstream changes are missing\.\n/)
  const preview = ok(["upgrade", "--preview"])
  assert.match(preview, /^not fetched: source `up`: .*Used by p1, p2/)
  assert.match(preview, /\nNot fetched: `up` \(see the top\): changes upstream since the last fetch are not included\.\n$/)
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
  assert.match(noReviewer.stderr, /no reviewer configured: add \{"review"/)

  write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script] } } })
  const out = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(out, /Reviewer \(.*reviewer\.mjs\) read 1 item\(s\)\.\n\np1\/skills\/tdd: APPLY: Harmless\.\n {2}Adds a script\./)
  assert.match(out, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
  const seen = JSON.parse(fs.readFileSync(path.join(root, "seen.json"), "utf8"))
  assert.deepEqual(seen.cwd, ["review.md"], "the reviewer runs in a folder with only the packet")
  assert.match(seen.packet, /^You review upstream changes/, "a command reads the rules at the top of the packet")
  assert.match(seen.packet, /## Item p1\/skills\/tdd\n[\s\S]*### Facts tbx computed[^\n]*\n<<<UNTRUSTED\n[\s\S]*code files added or changed \(not Markdown\): skills\/tdd\/new\.sh[\s\S]*### Upstream skills\/tdd \(diff\)\n<<<UNTRUSTED\n[\s\S]*\+echo new\n[\s\S]*UNTRUSTED>>>/)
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
  assert.match(big, /p1\/skills\/tdd: held without review; the reviewer would not see all of it \(Upstream skills\/tdd \(diff\): over 60000 characters\)/)
  assert.doesNotMatch(big, applied)
  assert.equal(fs.existsSync(ran), false, "the reviewer is not asked about an item it cannot see whole")

  // So is a binary file.
  fs.rmSync(path.join(up, "skills/tdd/big.sh"))
  commit({ "skills/tdd/logo.bin": "\u0000\u0001binary\u0000" })
  const binary = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(binary, /held without review; .*Upstream skills\/tdd \(diff\): a binary file/)
  assert.doesNotMatch(binary, applied)
  assert.equal(fs.existsSync(ran), false)

  // A reviewer that echoes its packet: the answer is unreadable, and none of it is printed.
  fs.rmSync(path.join(up, "skills/tdd/logo.bin"))
  commit({ "skills/tdd/new.sh": "echo SECRET-UPSTREAM-TEXT\n" })
  fs.writeFileSync(script, `import fs from "node:fs"
const file = process.argv.find((a) => a.startsWith("@")).slice(1)
process.stdout.write(fs.readFileSync(file, "utf8").replace(/[{}]/g, ""))
process.stderr.write(fs.readFileSync(file, "utf8"))
`)
  const echoed = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(echoed, /the reviewer gave no readable answer \(exit 0, \d+ characters on standard output, \d+ on standard error\)\nNothing it read is applied\./)
  assert.doesNotMatch(echoed, /SECRET-UPSTREAM-TEXT|UNTRUSTED/)
  assert.doesNotMatch(echoed, applied)
})

test("upgrade --review: a ready change is read too, and a hold, no answer or a timeout keeps it out, also with --yes", () => {
  const { root, env, ok } = setup()
  const script = path.join(root, "reviewer.mjs")
  const reviewer = (body: string, timeoutSeconds?: number) => {
    fs.writeFileSync(script, body)
    write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script], ...(timeoutSeconds && { timeoutSeconds }) } } })
  }
  const applied = /p2\/skills\/helper: [0-9a-f]{7}\.\.[0-9a-f]{7}/

  reviewer(`console.log(JSON.stringify({ items: [{ id: "p2/skills/helper", recommendation: "hold", reason: "Unsure." }] }))`)
  const held = ok(["upgrade", "--review", "--yes", "p2"])
  assert.match(held, /Reviewer \(.*\) read 1 item\(s\)\.\n\np2\/skills\/helper: HOLD: Unsure\./)
  assert.match(held, /Ready:\n {4}p2\/skills\/helper/, "listed as ready, not marked +")
  assert.doesNotMatch(held, applied)

  reviewer(`console.log(JSON.stringify({ items: [] }))`)
  const silent = ok(["upgrade", "--review", "--yes", "p2"])
  assert.match(silent, /p2\/skills\/helper: held: no verdict\./)
  assert.doesNotMatch(silent, applied)

  reviewer(`setTimeout(() => console.log(JSON.stringify({ items: [{ id: "p2/skills/helper", recommendation: "apply" }] })), 5000)`, 1)
  const slow = ok(["upgrade", "--review", "--yes", "p2"])
  assert.match(slow, /the reviewer did not run or did not answer within 1 seconds\nNothing it read is applied\./)
  assert.doesNotMatch(slow, applied)

  // Without --review, a ready change applies as before.
  assert.match(ok(["upgrade", "--yes", "p2"]), applied)
})

test("upgrade --review: a private source's change goes only where the owner allowed it", () => {
  const { root, coll, env, ok } = setup()
  const entry = path.join(coll, "catalog", "up", "entry.json")
  write(coll, { "catalog/up/entry.json": { ...JSON.parse(fs.readFileSync(entry, "utf8")), access: "private" } })
  git(coll, ["-c", "commit.gpgsign=false", "commit", "-q", "-am", "private"])
  const script = path.join(root, "reviewer.mjs"), ran = path.join(root, "ran")
  fs.writeFileSync(script, `import fs from "node:fs"
fs.writeFileSync(${JSON.stringify(ran)}, "")
console.log(JSON.stringify({ items: [{ id: "p1/skills/tdd", recommendation: "apply", reason: "Fine." }] }))
`)
  write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script] } } })
  const shown = tbx(["reviewer", "show"], env).stdout
  assert.match(shown, /premium sources: sent to command\n {2}private sources: held, not sent/)
  const kept = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(kept, /p1\/skills\/tdd: held: a private source: not sent to command \(the owner can allow it under "review\.send\.private"\)/)
  assert.equal(fs.existsSync(ran), false, "nothing was sent")

  write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { reviewer: { command: [process.execPath, script] }, review: { send: { private: ["command"] } } } })
  const sent = ok(["upgrade", "--review", "--yes", "p1"])
  assert.match(sent, /p1\/skills\/tdd: APPLY: Fine\./)
  assert.match(sent, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
  assert.match(sent, /Recommended by the reviewer, not read by you[^\n]*: p1\/skills\/tdd\./)
})

test("upgrade --review with a model provider: a decision per item, escalation when unsure or for code, no tools, no data collection, and only apply is applied", async () => {
  const { root, up, env, ok } = setup()
  // helper: Markdown only, which the fast model holds; tdd: a script, which the fast model would apply alone.
  write(up, { "skills/helper/README.md": "plain, revised HOLD-ITEM\n" })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v3"])
  const log = path.join(root, "requests.jsonl")
  const server = spawn(process.execPath, [FAKE_OPENROUTER, log])
  try {
    const port = await new Promise<string>((resolve) => server.stdout.once("data", (d) => resolve(String(d).trim())))
    write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { review: { provider: "openrouter", mode: "decision", model: "test/fast", escalate: "test/strong", confidence: 0.8, apiUrl: `http://127.0.0.1:${port}/api/v1` } } })
    const noKey = tbx(["upgrade", "--review", "--yes", "p1", "--store", path.join(root, "coll")], env)
    assert.match(noKey.stderr, /no API key for openrouter: store one with `tbx reviewer token openrouter`/)

    const out = ok(["upgrade", "--review", "--yes", "p1", "p2"], { OPENROUTER_API_KEY: "test-key" })
    assert.match(out, /Reviewer \(openrouter, test\/fast, escalating to test\/strong under 0\.8\) read 2 item\(s\)\./)
    // The explanation comes from the model that decided.
    assert.match(out, /p2\/skills\/helper: HOLD: Checked by test\/strong\.\n {2}A small change\.\n {2}decided by test\/strong \(hold, p\(apply\) 0\.05\); first test\/fast \(hold, p\(apply\) 0\.05\)\n {2}risk: Reads a credential\./)
    // Code changed: the escalation model decides even though the fast one was confident.
    assert.match(out, /p1\/skills\/tdd: APPLY: Checked by test\/strong\.\n {2}A small change\.\n {2}decided by test\/strong \(apply, p\(apply\) 0\.97\); first test\/fast \(apply, p\(apply\) 0\.97\); escalated: code changed/)
    assert.match(out, /Model calls: 6, 60 tokens in, 24 out, \$0\.0080\./)
    assert.match(out, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
    assert.doesNotMatch(out, /p2\/skills\/helper: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
    assert.doesNotMatch(out, /test-key/)

    const requests = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string; auth: string; body: Record<string, unknown> })
    assert.ok(requests.every((r) => r.auth === "Bearer test-key"))
    assert.ok(requests.every((r) => !("tools" in r.body)), "the model gets no tools")
    assert.ok(requests.every((r) => (r.body.provider as { data_collection?: string } | undefined)?.data_collection === "deny"), "only providers that keep no data")
    const decisions = requests.filter((r) => r.url === "/api/alpha/decisions")
    assert.deepEqual(decisions.map((r) => r.body.model).sort(), ["test/fast", "test/fast", "test/strong", "test/strong"], "each item went to the escalation model once")
    assert.deepEqual(requests.filter((r) => r.url.endsWith("/chat/completions")).map((r) => r.body.model), ["test/strong", "test/strong"], "explained by the deciding model, once per item")
    assert.ok(decisions.every((r) => JSON.stringify(r.body.state).includes("<<<UNTRUSTED")), "upstream text is fenced")
    assert.ok(!decisions.some((d) => JSON.stringify(d.body.state).includes("## Item p1/skills/tdd") && JSON.stringify(d.body.state).includes("## Item p2/skills/helper")), "one item per call")
  } finally {
    server.kill()
  }
})

test("upgrade --review with pi as the escalation reviewer: OpenRouter decides first, pi decides what it hands off, one item per call, no tools", async () => {
  const { root, up, env, ok } = setup()
  // tdd: a script, which must escalate; pi holds it. helper: Markdown the fast model applies alone.
  write(up, { "skills/tdd/new.sh": "echo PI-HOLD\n" })
  git(up, ["add", "-A"])
  git(up, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "v3"])
  const piLog = path.join(root, "pi.jsonl")
  fs.writeFileSync(path.join(root, "bin", "pi"), `#!/usr/bin/env node
const fs = require("node:fs")
const file = process.argv.find((a) => a.startsWith("@")).slice(1)
const packet = fs.readFileSync(file, "utf8")
fs.appendFileSync(${JSON.stringify(piLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: fs.readdirSync(process.cwd()), packet }) + "\\n")
const ids = [...packet.matchAll(/^## Item (.+)$/gm)].map((m) => m[1])
console.log(JSON.stringify({ items: ids.map((id) => ({ id, recommendation: packet.includes("PI-HOLD") ? "hold" : "apply", reason: "Read by pi.", risks: [] })) }))
`, { mode: 0o755 })
  const log = path.join(root, "requests.jsonl")
  const server = spawn(process.execPath, [FAKE_OPENROUTER, log])
  try {
    const port = await new Promise<string>((resolve) => server.stdout.once("data", (d) => resolve(String(d).trim())))
    write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { review: { provider: "openrouter", mode: "decision", model: "test/fast", escalate: { pi: { model: "test/pi", thinking: "high" } }, apiUrl: `http://127.0.0.1:${port}/api/v1` } } })
    const shown = tbx(["reviewer", "show"], env).stdout
    assert.match(shown, /Reviewer: openrouter, test\/fast, escalating to pi, test\/pi, thinking high under 0\.8/)
    assert.match(shown, /public sources: sent to openrouter, then pi\n {2}premium sources: held, not sent/)

    const out = ok(["upgrade", "--review", "--yes", "p1", "p2"], { OPENROUTER_API_KEY: "test-key" })
    assert.match(out, /p1\/skills\/tdd: HOLD: Read by pi\.\n {2}decided by pi, test\/pi, thinking high \(hold\); first test\/fast \(apply, p\(apply\) 0\.97\); escalated: code changed/)
    assert.match(out, /p2\/skills\/helper: APPLY: Checked by test\/fast\.\n {2}A small change\.\n {2}decided by test\/fast \(apply, p\(apply\) 0\.97\)/)
    assert.match(out, /Model calls: 3, [^\n]*; pi: 1 call\(s\)\./)
    assert.match(out, /p2\/skills\/helper: [0-9a-f]{7}\.\.[0-9a-f]{7}/)
    assert.doesNotMatch(out, /p1\/skills\/tdd: [0-9a-f]{7}\.\.[0-9a-f]{7}/)

    const calls = fs.readFileSync(piLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: Array<string>; cwd: Array<string>; packet: string })
    assert.equal(calls.length, 1, "pi got only the handed-off item")
    const [call] = calls
    for (const flag of ["--no-tools", "--no-session", "--no-mcp", "--no-skills", "--no-extensions", "--no-context-files", "--no-prompt-templates", "--system-prompt"]) assert.ok(call!.argv.includes(flag), flag)
    assert.deepEqual(call!.argv.slice(call!.argv.indexOf("--model"), call!.argv.indexOf("--model") + 4), ["--model", "test/pi", "--thinking", "high"])
    assert.deepEqual(call!.cwd, ["review.md"])
    assert.match(call!.packet, /^# Upstream changes to review\n\n## Item p1\/skills\/tdd\n/)
    assert.doesNotMatch(call!.packet, /p2\/skills\/helper/, "one item per call")
    const chats = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string; body: { model: string } }).filter((r) => r.url.endsWith("/chat/completions"))
    assert.deepEqual(chats.map((r) => r.body.model), ["test/fast"], "only the item the fast model kept is explained by it")
  } finally {
    server.kill()
  }
})
