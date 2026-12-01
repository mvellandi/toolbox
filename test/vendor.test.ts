// Paid sources: a collection's own adapter against a mock vendor (a local HTTP server), with a
// fake credential store on PATH (`security` on macOS, `secret-tool` on Linux).
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { after, test } from "node:test"
import { git, write } from "./support/fixtures.ts"
import { tbx, tmpDir } from "./support/helpers.ts"

// The mock vendor answers each request with the next reply in replies.json (the last one repeats)
// and logs each request's path and headers to requests.jsonl.
const SERVER = `
const http = require("node:http"), fs = require("node:fs"), path = require("node:path")
const dir = process.argv[1]
http.createServer((req, res) => {
  fs.appendFileSync(path.join(dir, "requests.jsonl"), JSON.stringify({ url: req.url, auth: req.headers.authorization ?? null }) + "\\n")
  const file = path.join(dir, "replies.json")
  const replies = JSON.parse(fs.readFileSync(file, "utf8"))
  const r = replies.length > 1 ? replies.shift() : replies[0]
  fs.writeFileSync(file, JSON.stringify(replies))
  res.writeHead(r.status, r.headers ?? { "content-type": "application/json" })
  res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body))
}).listen(0, "127.0.0.1", function () { process.stdout.write(String(this.address().port) + "\\n") })
`

// A fake credential store: one file per service in $FAKE_SECRETS.
const SECURITY = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), dir = process.env.FAKE_SECRETS, a = process.argv.slice(2)
if (a[0] === "find-generic-password") {
  const f = path.join(dir, a[a.indexOf("-s") + 1])
  if (!fs.existsSync(f)) process.exit(44)
  if (a.includes("-w")) process.stdout.write(fs.readFileSync(f, "utf8") + "\\n")
  process.exit(0)
}
if (a[0] === "-i") {
  const cmd = fs.readFileSync(0, "utf8")
  fs.writeFileSync(path.join(dir, cmd.match(/-s (\\S+)/)[1]), Buffer.from(cmd.match(/-X (\\S+)/)[1], "hex").toString())
  process.exit(0)
}
process.exit(1)
`
const SECRET_TOOL = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), dir = process.env.FAKE_SECRETS, a = process.argv.slice(2)
const f = path.join(dir, a[a.indexOf("service") + 1])
if (a[0] === "lookup") { if (!fs.existsSync(f)) process.exit(1); process.stdout.write(fs.readFileSync(f, "utf8")); process.exit(0) }
if (a[0] === "store") { fs.writeFileSync(f, fs.readFileSync(0, "utf8")); process.exit(0) }
process.exit(1)
`

const servers: Array<ChildProcess> = []
after(() => servers.forEach((s) => s.kill()))

const b64 = (s: string) => Buffer.from(s).toString("base64")
const skillsBody = (alpha = "Alpha.") => ({
  skills: [
    { name: "alpha", files: [{ path: "SKILL.md", content: b64(`---\nname: alpha\ndescription: ${alpha}\n---\n\nSee ../beta/SKILL.md\nPAID-MARKER-7f3a9e\n`) }] },
    { name: "beta", files: [{ path: "SKILL.md", content: b64("---\nname: beta\ndescription: Beta.\n---\n") }, { path: "refs/x.md", content: b64("x\n") }] }
  ]
})
const ADAPTER = {
  format: 1,
  id: "mock",
  vendor: { name: "Mock Vendor", home: "https://vendor.example" },
  request: { url: "https://vendor.example/api/skills", headers: { Authorization: "Bearer {token}", Accept: "application/json" } },
  response: { skills: "skills", name: "name", files: "files", path: "path", content: "content", encoding: "base64" }
}

const MOCK_ENTRY = { id: "mock", title: "Mock Vendor", kind: "skills", locator: { api: "mock" }, access: "premium", license: "proprietary", categories: ["paid"], listed: { date: "2026-11-01" }, parts: {} }

async function setup() {
  const root = tmpDir("tbx-vendor-")
  const coll = path.join(root, "coll"), bin = path.join(root, "bin"), secrets = path.join(root, "secrets"), mock = path.join(root, "mock")
  for (const d of [bin, secrets, mock]) fs.mkdirSync(d, { recursive: true })
  for (const [name, text] of [["security", SECURITY], ["secret-tool", SECRET_TOOL]] as const) {
    fs.writeFileSync(path.join(bin, name), text)
    fs.chmodSync(path.join(bin, name), 0o755)
  }
  const replies = (r: Array<{ status: number; body: unknown; headers?: Record<string, string> }>) => fs.writeFileSync(path.join(mock, "replies.json"), JSON.stringify(r))
  replies([{ status: 200, body: skillsBody() }])
  const server = spawn(process.execPath, ["-e", SERVER, mock], { stdio: ["ignore", "pipe", "inherit"] })
  servers.push(server)
  const port = await new Promise<string>((resolve) => server.stdout!.once("data", (d: Buffer) => resolve(d.toString().trim())))
  const env = {
    HOME: path.join(root, "home"),
    XDG_CACHE_HOME: path.join(root, "home/xdg-cache"),
    XDG_STATE_HOME: path.join(root, "home/xdg-state"),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_SECRETS: secrets,
    TOOLBOX_API_TEST_URL: `http://127.0.0.1:${port}`
  }
  assert.equal(tbx(["collection", "init", "--dir", coll]).status, 0)
  write(coll, { "adapters/mock.json": ADAPTER })
  const run = (args: Array<string>, input?: string) => {
    if (input === undefined) return tbx([...args, "--store", coll], env)
    // tbx reads a token from standard input when it is not a terminal.
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../dist/tbx.mjs"), ...args, "--store", coll], { input, encoding: "utf8", env: { ...process.env, ...env } })
    return { status: r.status, stdout: r.stdout, stderr: r.stderr }
  }
  const requests = () =>
    fs.existsSync(path.join(mock, "requests.jsonl")) ? fs.readFileSync(path.join(mock, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string; auth: string | null }) : []
  return { root, coll, env, run, replies, requests, secrets, snapshots: path.join(env.HOME, ".cache/toolbox-sources/mock.snapshots") }
}

test("paid source: add, token, approval, fetch, refusals; the token goes only to the approved host", async () => {
  const { coll, run, replies, requests, secrets, snapshots } = await setup()

  // A paid source is a catalog entry with an api locator.
  assert.match(run(["catalog", "add", "--api", "mock", "--category", "paid"]).stderr, /unknown category paid/)
  write(coll, { "catalog/categories.json": { categories: { paid: { title: "Paid" } } } })
  assert.match(run(["catalog", "add", "--api", "mock", "--category", "paid"]).stderr, /--api needs --id/)
  assert.match(run(["catalog", "add", "--api", "nope", "--id", "mock", "--category", "paid"]).stderr, /unknown adapter nope/)
  const added = run(["catalog", "add", "--api", "mock", "--id", "mock", "--category", "paid", "--title", "Mock Vendor"])
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stdout, /^Listed paid source mock \(adapter mock\) in .*\. Wrote catalog\/mock\/entry\.json; nothing is approved\.\nVendor: Mock Vendor, https:\/\/vendor\.example\nThis adapter is an unofficial convenience/)
  const { listed: _, $schema: __, ...entry } = JSON.parse(fs.readFileSync(path.join(coll, "catalog/mock/entry.json"), "utf8"))
  assert.deepEqual(entry, { id: "mock", title: "Mock Vendor", kind: "collection", locator: { api: "mock" }, access: "premium", license: "proprietary", categories: ["paid"], parts: {} })
  assert.match(run(["source", "list"]).stdout, /mock\tapi mock\tproprietary\tpaid \(NO TOKEN\)/)

  // No token: nothing is requested, and the vendor is named.
  const noToken = run(["source", "fetch", "mock"])
  assert.equal(noToken.status, 1)
  assert.match(noToken.stderr, /mock: no token stored; store yours with `tbx source token mock`\nVendor: Mock Vendor/)
  assert.equal(requests().length, 0)

  // A pasted install command keeps only the token's value.
  assert.match(run(["source", "token", "mock"], "npx @mock/install --token=tok-123\n").stdout, /Stored the token for mock in /)
  assert.equal(fs.readFileSync(path.join(secrets, "toolbox-mock"), "utf8").trim(), "tok-123")
  assert.match(run(["source", "token", "mock"], "bad token\n").stderr, /contains a space or line break/)
  assert.match(run(["source", "list"]).stdout, /paid \(token stored\)/)

  // Not approved, and no terminal to ask in: nothing is sent.
  const unapproved = run(["source", "fetch", "mock"])
  assert.match(unapproved.stderr, /mock: its token has not been approved for vendor\.example; run `tbx source approve mock`/)
  assert.equal(requests().length, 0)
  assert.match(run(["source", "approve", "mock"]).stdout, /Approved: the token for mock goes to vendor\.example \(Mock Vendor\)\./)

  const fetched = run(["source", "fetch", "mock"])
  assert.equal(fetched.status, 0, fetched.stderr)
  assert.match(fetched.stdout, /mock at [0-9a-f]{7}: 2 skills\n {2}skills\/alpha\n {2}skills\/beta/)
  assert.deepEqual(requests(), [{ url: "/api/skills", auth: "Bearer tok-123" }])
  assert.equal(git(snapshots, ["show", "HEAD:skills/beta/refs/x.md"]), "x")
  const head = git(snapshots, ["rev-parse", "HEAD"])

  // Refused token: the vendor's details are printed.
  replies([{ status: 401, body: {} }])
  const refused = run(["source", "fetch", "mock"])
  assert.match(refused.stderr, /the token was refused \(HTTP 401\)\. Membership ended, or the token changed.*\nVendor: Mock Vendor, https:\/\/vendor\.example/)

  // A redirect is refused, and its target is never requested.
  replies([{ status: 302, body: "", headers: { location: "/elsewhere" } }])
  assert.match(run(["source", "fetch", "mock"]).stderr, /redirect \(HTTP 302\); redirects are refused/)
  assert.ok(!requests().some((r) => r.url === "/elsewhere"))

  // 429 is retried once, after Retry-After.
  const before = requests().length
  replies([{ status: 429, body: "", headers: { "retry-after": "0" } }, { status: 200, body: skillsBody() }])
  assert.equal(run(["source", "fetch", "mock"]).status, 0)
  assert.equal(requests().length, before + 2)

  // Malformed and unsafe responses store nothing.
  replies([{ status: 200, body: "not json" }])
  assert.match(run(["source", "fetch", "mock"]).stderr, /the response is not JSON/)
  replies([{ status: 200, body: { skills: [{ name: "evil", files: [{ path: "../x", content: "" }, { path: "SKILL.md", content: "" }] }, { name: "Bad Name", files: [] }] } }])
  const unsafe = run(["source", "fetch", "mock"])
  assert.match(unsafe.stderr, /unexpected response, nothing stored:\n {2}evil: a file path is not allowed: \.\.\/x\n {2}skill name not allowed or repeated: Bad Name/)
  assert.equal(git(snapshots, ["rev-parse", "HEAD"]), head)

  // A collection adapter that moves the token to another host needs a new approval.
  write(coll, { "adapters/mock.json": { ...ADAPTER, request: { ...ADAPTER.request, url: "https://other.example/api/skills" } } })
  const n = requests().length
  assert.match(run(["source", "fetch", "mock"]).stderr, /not been approved for other\.example/)
  assert.equal(requests().length, n)

  // Invalid adapters are refused with the reason.
  write(coll, { "adapters/mock.json": { ...ADAPTER, request: { url: "http://vendor.example/x?token={token}", headers: { A: "{token}", B: "Bearer {token}" } } } })
  const invalid = run(["source", "fetch", "mock"])
  assert.match(invalid.stderr, /adapter mock \(collection\): request\.url must use https; \{token\} may not be in request\.url.*; request\.url may not carry a query or fragment.*; \{token\} must appear exactly once in a header or query value \(found 2\)/)
  write(coll, { "adapters/mock.json": { ...ADAPTER, extra: true } })
  assert.match(run(["source", "fetch", "mock"]).stderr, /adapter mock \(collection\):.*extra/s)
})

test("paid source in recipes: import, then a build on a fresh cache is exact, or drifted when the vendor changed", async () => {
  const { coll, run, replies, env, snapshots } = await setup()
  write(coll, { "catalog/mock/entry.json": MOCK_ENTRY, "catalog/categories.json": { categories: { paid: { title: "Paid" } } } })
  run(["source", "token", "mock"], "tok-123\n")
  run(["source", "approve", "mock"])
  assert.match(run(["import", "mock", "skills/alpha", "--into", "paid"]).stderr, /mock:skills\/alpha: listed, not reviewed/)
  // Reviewed and approved at the snapshot that was read; the catalog records ids, never the paid text.
  assert.equal(run(["source", "fetch", "mock"]).status, 0)
  const reviewed = run(["catalog", "reviewed", "mock", "skills/alpha", "skills/beta"])
  assert.equal(reviewed.status, 0, reviewed.stderr)
  assert.equal(run(["catalog", "allow", "mock", "skills/alpha", "skills/beta"]).status, 0)
  const imported = run(["import", "mock", "skills/alpha", "skills/beta", "--into", "paid"])
  assert.equal(imported.status, 0, imported.stderr)
  assert.match(imported.stdout, /Created plugin paid 0\.1\.0: imported alpha, beta from mock/)
  // Paid content never enters the collection: it holds recipes only.
  const leaks = (dir: string): Array<string> => fs.readdirSync(dir, { recursive: true }).map(String)
    .filter((f) => fs.statSync(path.join(dir, f)).isFile() && fs.readFileSync(path.join(dir, f), "utf8").includes("PAID-MARKER-7f3a9e"))
  assert.deepEqual(leaks(coll), [])

  // The snapshot is gone (a new machine): build fetches the vendor's current content, the same as recorded.
  fs.rmSync(snapshots, { recursive: true })
  fs.rmSync(path.join(env.XDG_CACHE_HOME, "toolbox"), { recursive: true })
  const same = run(["build"])
  assert.equal(same.status, 0, same.stderr)
  assert.equal(same.stdout, "paid: 2 exact\n")

  // The vendor changed alpha since: alpha is drifted and the plugin is not built; beta is still exact.
  fs.rmSync(snapshots, { recursive: true })
  replies([{ status: 200, body: skillsBody("Alpha, changed.") }])
  const changed = run(["build"])
  assert.equal(changed.status, 1)
  assert.match(changed.stdout, /paid: 1 drifted, 1 exact\n {2}drifted  skills\/alpha \(mock\): the vendor's current version differs from the reviewed one; review it with `tbx upgrade`/)
  assert.match(changed.stderr, /not built: paid/)

  // Offline, a missing snapshot is blocked without any request.
  fs.rmSync(snapshots, { recursive: true })
  assert.match(run(["build", "--offline"]).stdout, /blocked  skills\/alpha \(mock\): no snapshot in the cache \(offline\)/)
})
