// Installing into projects: the receipt, and the journaled writer under injected faults and
// killed runs.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { verifiedHarnesses, write } from "./support/fixtures.ts"
import { approved, serverInput, storeFixture, tbx, tmpDir } from "./support/helpers.ts"

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost", GIT_CONFIG_NOSYSTEM: "1" }

/** A collection with a project server ("docs", optional token) reviewed for projects. */
function store() {
  return storeFixture((files) => {
    const docs = { name: "docs", description: "Docs server.", server: { type: "streamable-http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer ${env:DOCS_TOKEN}" } }, env: { DOCS_TOKEN: "optional" } }
    files["servers/docs.json"] = docs
    files["catalog/docs/entry.json"] = { id: "docs", title: "Docs", kind: "mcp-server", locator: { remote: "https://docs.example/mcp" }, install: "project", categories: ["tools"], listed: { date: "2026-11-01" }, parts: { server: approved(serverInput(docs), undefined) } }
  }, "tbx-install-store-").store
}

/** A git project, a HOME with Codex configured and Kimi installed, and a state folder. */
function machine(prefix: string) {
  const root = tmpDir(prefix)
  const project = path.join(root, "project"), home = path.join(root, "home")
  fs.mkdirSync(project)
  execFileSync("git", ["init", "-q", project], { env: GIT_ENV })
  write(project, { "README.md": "# Project\n", "AGENTS.md": "# Agents\n\nOwn text.\n" })
  write(home, { ".codex/config.toml": "model = \"x\"\n", ".kimi-code/config.json": "{}" })
  const env = { HOME: home, KIMI_CODE_HOME: path.join(home, ".kimi-code"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"), DOCS_TOKEN: "" }
  return { root, project, home, env }
}

/** Every file tbx may write, with paths and machine-specific values normalized. */
function snapshot(m: { project: string; home: string }, opts: { locks?: boolean } = {}) {
  const out: Record<string, string> = {}
  const norm = (s: string) =>
    s.replaceAll(m.project, "<P>").replaceAll(m.home, "<H>")
      .replace(/"trustedAt":\d+/g, '"trustedAt":0')
      .replace(/"\$NODE" "[^"]+"/g, '"$NODE" "<script>"')
      .replace(/tbx: worktree setup failed; run \\?`tbx sync\\?` by hand/g, "<hook message>")
  const walk = (base: string, label: string, skip: (rel: string) => boolean) => {
    const go = (d: string) => {
      for (const n of fs.readdirSync(d).sort()) {
        const abs = path.join(d, n), rel = path.relative(base, abs)
        if (skip(rel)) continue
        const st = fs.lstatSync(abs)
        const key = `${label}/${rel}`.replace(/wd_[^/]+$/, "wd_<x>")
        if (st.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(abs)}`
        else if (st.isDirectory()) {
          out[`${key}/`] = "dir"
          go(abs)
        } else out[key] = `${st.mode & 0o111 ? "x " : ""}${norm(fs.readFileSync(abs, "utf8"))}`
      }
    }
    go(base)
  }
  const locks = [".agents/toolbox.receipt.json"]
  walk(m.project, "P", (rel) => (rel.startsWith(".git/") || rel === ".git" ? !["", ".git", ".git/info", ".git/info/exclude", ".git/hooks", ".git/hooks/post-checkout"].includes(rel) && !rel.startsWith(".git/hooks/post-checkout") : !opts.locks && locks.includes(rel)))
  // The source cache (fetched on the first build) is not the home folder's state.
  walk(m.home, "H", (rel) => rel === ".cache" || rel.startsWith(".cache/"))
  return out
}

const ok = (r: { status: number | null; stdout: string; stderr: string }, what: string) => {
  assert.equal(r.status, 0, `${what}: ${r.stderr}${r.stdout}`)
  return r.stdout
}

test("use, then clear and mcp remove: the project is as it was, with only trust left in the home folder", () => {
  const s = store()
  const m = machine("tbx-install-clean-")
  const before = snapshot(m)
  ok(tbx(["use", "design", "writing", "--project", m.project, "--store", s], m.env), "use")
  ok(tbx(["mcp", "add", "docs", "--project", m.project, "--store", s], m.env), "mcp add")
  assert.match(tbx(["mcp", "remove", "nope", "--project", m.project, "--store", s], m.env).stderr, /not pinned in this project: nope/)
  ok(tbx(["clear", "--project", m.project, "--store", s], m.env), "clear")
  ok(tbx(["mcp", "remove", "docs", "--project", m.project, "--store", s], m.env), "mcp remove")
  const after = snapshot(m)
  const project = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).filter(([k]) => k.startsWith("P/")))
  assert.deepEqual(project(after), project(before))
  assert.match(after["H/.claude.json"] ?? "", /hasTrustDialogAccepted/)
  assert.ok(!fs.existsSync(path.join(m.root, "state/journals")) || fs.readdirSync(path.join(m.root, "state/journals")).length === 0, "no journal left")
})

test("an injected failure before any operation undoes the run: project and home folder as before", () => {
  const s = store()
  const m = machine("tbx-install-fail-")
  write(m.project, { ".mcp.json": JSON.stringify({ mcpServers: { mine: { type: "stdio", command: "own" } } }, null, 2) + "\n" })
  const before = snapshot(m, { locks: true })
  let n = 0
  for (; n < 200; n++) {
    const r = tbx(["use", "design", "--project", m.project, "--store", s], { ...m.env, TBX_FAIL_AT: String(n) })
    if (r.status === 0) break
    assert.match(r.stderr, new RegExp(`injected failure before operation ${n}\\nEverything this run wrote was undone\\.`))
    assert.deepEqual(snapshot(m, { locks: true }), before, `failure at operation ${n}`)
  }
  assert.ok(n > 10, `the install has many operations (${n})`)
  assert.match(JSON.parse(fs.readFileSync(path.join(m.project, ".mcp.json"), "utf8")).mcpServers.mine.command, /own/, "the project's own server stays")
})

test("a run killed before any operation: the next command undoes it, or tbx recover does", () => {
  const s = store()
  const m = machine("tbx-install-kill-")
  const before = snapshot(m, { locks: true })
  ok(tbx(["use", "design", "--project", m.project, "--store", s], m.env), "reference install")
  const installed = snapshot(m, { locks: false })
  ok(tbx(["clear", "--project", m.project, "--store", s], m.env), "clear")
  fs.rmSync(path.join(m.project, ".agents"), { recursive: true, force: true })
  write(m.project, { "AGENTS.md": "# Agents\n\nOwn text.\n" })
  const reset = snapshot(m, { locks: true })
  for (let n = 0; n < 200; n++) {
    const r = tbx(["use", "design", "--project", m.project, "--store", s], { ...m.env, TBX_FAULT_AT: String(n) })
    if (r.status === 0) break
    assert.equal(r.status, 70, `killed at ${n}: ${r.stderr}`)
    if (n % 2 === 0) {
      // The next writing command finds the journal and undoes the run, then does its own work.
      const again = tbx(["use", "design", "--project", m.project, "--store", s], m.env)
      assert.equal(again.status, 0, again.stderr)
      if (n > 0) assert.match(again.stdout, /An interrupted tbx run was undone\./)
      assert.deepEqual(snapshot(m), installed, `use after a kill at ${n}`)
    } else {
      assert.match(tbx(["recover", "--project", m.project], m.env).stdout, /An interrupted tbx run .* changed \d+ paths\.\nRun `tbx recover --undo`/)
      assert.match(tbx(["recover", "--undo", "--project", m.project], m.env).stdout, /^Undone\./)
      assert.deepEqual(snapshot(m, { locks: true }), reset, `recover --undo after a kill at ${n}`)
      continue
    }
    ok(tbx(["clear", "--project", m.project, "--store", s], m.env), "clear")
    fs.rmSync(path.join(m.project, ".agents"), { recursive: true, force: true })
    write(m.project, { "AGENTS.md": "# Agents\n\nOwn text.\n" })
  }
  assert.ok(before)
})

test("a file changed after a crash is kept: writes wait for tbx recover", () => {
  const s = store()
  const m = machine("tbx-install-ambiguous-")
  // Kill late in the run, after .mcp.json was written.
  let n = 0
  for (; n < 200; n++) {
    const r = tbx(["use", "design", "--project", m.project, "--store", s], { ...m.env, TBX_FAULT_AT: String(n) })
    assert.equal(r.status, 70)
    if (fs.existsSync(path.join(m.project, ".mcp.json"))) break
    ok(tbx(["recover", "--undo", "--project", m.project], m.env), "undo")
  }
  write(m.project, { ".mcp.json": JSON.stringify({ mcpServers: { mine: { type: "stdio", command: "own" } } }) })
  const refused = tbx(["sync", "--project", m.project, "--store", s], m.env)
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /an interrupted tbx run left changes in .*, and these files changed since: .*\.mcp\.json\.\nNothing is written until `tbx recover`/)
  assert.match(tbx(["status", "--project", m.project], m.env).stdout + "", /./)
  assert.match(tbx(["recover", "--project", m.project], m.env).stdout, /changed since: .*\.mcp\.json/)
  assert.match(tbx(["recover", "--undo", "--project", m.project], m.env).stdout, /Undone\. Kept: .*\.mcp\.json/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(m.project, ".mcp.json"), "utf8")).mcpServers.mine.command, "own")
  assert.ok(!fs.existsSync(path.join(m.project, ".agents/plugins")), "the rest was undone")
  ok(tbx(["use", "design", "--project", m.project, "--store", s], m.env), "use after recovery")
})

test("a new git worktree gets the pinned toolbox from the hook, offline", () => {
  const s = store()
  const m = machine("tbx-install-worktree-")
  ok(tbx(["use", "design", "--project", m.project, "--store", s], m.env), "use")
  execFileSync("git", ["-C", m.project, "add", "AGENTS.md", ".agents/toolbox.json", "README.md"], { env: GIT_ENV })
  execFileSync("git", ["-C", m.project, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "pin"], { env: GIT_ENV })
  const wt = path.join(m.root, "wt")
  execFileSync("git", ["-C", m.project, "worktree", "add", "-q", wt], { env: { ...GIT_ENV, ...m.env, TOOLBOX_COLLECTION: s }, stdio: "ignore" })
  assert.ok(fs.existsSync(path.join(wt, ".agents/plugins/shapes/plugin.json")), "plugins installed in the new worktree")
  assert.ok(fs.existsSync(path.join(wt, ".agents/toolbox.receipt.json")))
  assert.equal(execFileSync("git", ["-C", wt, "status", "--porcelain"], { encoding: "utf8" }), "", "the hook changed no committed file")
})

test("from a collection: use builds what the cache lacks; the receipt names the collection and each build", async () => {
  const { collectionBase, upstreamRepo } = await import("./support/fixtures.ts")
  const m = machine("tbx-install-collection-")
  const { up } = upstreamRepo(m.root)
  const coll = path.join(m.root, "coll")
  collectionBase(coll, up)
  ok(tbx(["import", "up", "skills/helper", "--into", "p2", "--store", coll], m.env), "import")
  ok(tbx(["create", "box", "--plugins", "p2", "--store", coll], m.env), "create")
  fs.rmSync(path.join(m.env.XDG_CACHE_HOME, "toolbox"), { recursive: true, force: true })

  // Plugins are missing from the cache, and the plugin.json of an import has no $schema problem.
  const offline = tbx(["use", "box", "--offline", "--project", m.project, "--store", coll], m.env)
  assert.equal(offline.status, 0, offline.stderr)
  assert.match(offline.stdout, /^Built p2\.\nInstalled toolbox "box"/)
  const receipt = JSON.parse(fs.readFileSync(path.join(m.project, ".agents/toolbox.receipt.json"), "utf8"))
  assert.match(receipt.collection.id, /^c-[0-9a-f]{12}$/)
  assert.equal(receipt.collection.root, coll)
  assert.match(receipt.plugins[0].build, /^[0-9a-f]{32}$/)
  assert.ok(fs.existsSync(path.join(m.project, ".agents/plugins/p2/skills/helper/SKILL.md")))
  assert.equal(ok(tbx(["sync", "--project", m.project, "--store", coll], m.env), "sync"), 'Toolbox "box" up to date.\n')
})

test("report: missing names get advice and a log entry; friction goes to tbx's state, not the collection", () => {
  const s = store()
  const m = machine("tbx-install-report-")
  verifiedHarnesses(m.env.XDG_STATE_HOME)
  ok(tbx(["use", "design", "--project", m.project, "--store", s], m.env), "use")
  const r = ok(tbx(["report", "--harness", "codex", "--missing", "circle,mcp__shapes_geometry__x,nope", "--project", m.project, "--store", s], m.env), "report")
  assert.match(r, /^Recorded: codex( in t3)? is missing circle, mcp__shapes_geometry__x, nope\.\n- skill circle \(plugin shapes\): it lives in \.agents\/skills\/shapes\/ and \.claude\/skills\/shapes\/\..*\n- MCP server mcp__shapes_geometry__x: usual causes are folder trust, an outdated install\.\n- nope: not something this toolbox provides\.\nNext: run `tbx sync`/)
  const log = fs.readFileSync(path.join(m.project, ".agents/toolbox-reports.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.deepEqual(log[0].missing, ["circle", "mcp__shapes_geometry__x", "nope"])
  assert.match(ok(tbx(["report", "--harness", "gemini", "--missing", "circle", "--project", m.project, "--store", s], m.env), "gemini"), /tbx has no adapter for Gemini CLI/)
  assert.equal(ok(tbx(["report", "--clear", "--project", m.project, "--store", s], m.env), "clear"), "Reports cleared.\n")
  assert.ok(!fs.existsSync(path.join(m.project, ".agents/toolbox-reports.jsonl")))

  assert.match(ok(tbx(["report", "--skill", "design:circle", "--note", "Picked for squares.", "--harness", "claude", "--store", s], m.env), "friction"), /Recorded friction with shapes\/circle in .*friction\.jsonl\./)
  assert.match(ok(tbx(["report", "--skill", "circle", "--store", s], m.env), "list"), /^\d{4}-\d{2}-\d{2} {2}shapes\/circle {2}\(claude\)\n {4}Picked for squares\./)
  assert.equal(ok(tbx(["report", "--skill", "square", "--store", s], m.env), "none"), "No friction logged for square.\n")
  assert.ok(fs.existsSync(path.join(m.env.XDG_STATE_HOME, "toolbox", "friction.jsonl")))
  assert.ok(!fs.existsSync(path.join(s, "friction.jsonl")), "nothing written into the collection")
})

test("trust --stale lists entries of folders that are gone; --prune removes only those", () => {
  const m = machine("tbx-install-prune-")
  const gone = path.join(m.root, "gone"), here = m.project
  write(m.home, {
    ".claude.json": { projects: { [gone]: { hasTrustDialogAccepted: true }, [here]: { hasTrustDialogAccepted: true } }, other: 1 },
    ".codex/config.toml": `model = "x"\n\n[projects.${JSON.stringify(gone)}]\ntrust_level = "trusted"\n\n[projects.${JSON.stringify(here)}]\ntrust_level = "trusted"\n`,
    ".kimi-code/workspace-trust/wd_gone": JSON.stringify({ root: gone }),
    ".kimi-code/workspace-trust/wd_here": JSON.stringify({ root: here })
  })
  const listed = ok(tbx(["trust", "--stale"], m.env), "stale")
  assert.match(listed, /Claude Code \(~\/\.claude\.json\): 1\n {2}.*gone\nCodex \(~\/\.codex\/config\.toml\): 1\n {2}.*gone\nKimi Code \(workspace-trust\): 1\n {2}.*gone\n\n3 entries for folders that no longer exist\./)
  ok(tbx(["trust", "--prune"], m.env), "prune")
  const cj = JSON.parse(fs.readFileSync(path.join(m.home, ".claude.json"), "utf8"))
  assert.deepEqual(Object.keys(cj.projects), [here])
  assert.equal(cj.other, 1)
  const codex = fs.readFileSync(path.join(m.home, ".codex/config.toml"), "utf8")
  assert.ok(!codex.includes(gone) && codex.includes(here) && codex.startsWith('model = "x"'))
  assert.deepEqual(fs.readdirSync(path.join(m.home, ".kimi-code/workspace-trust")), ["wd_here"])
  assert.equal(ok(tbx(["trust", "--stale"], m.env), "again"), "No trust entries for missing folders.\n")
  assert.match(tbx(["trust", "--project", m.project], m.env).stderr, /no \.agents\/toolbox\.json in .*; use --force to trust it anyway/)
})
