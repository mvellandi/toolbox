import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { collectionId, curationFixture, snapshotTree, succeeded } from "./support/curation-journey.ts"
import type { CurationFixture } from "./support/curation-journey.ts"
import { git, write } from "./support/fixtures.ts"
import { tmpDir } from "./support/helpers.ts"
import { interactionServer } from "./workspace/interaction/server.ts"

async function client(f: CurationFixture, root: string) {
  const service = await interactionServer(f, root)
  const { agent } = JSON.parse(fs.readFileSync(path.join(root, "agent.json"), "utf8")) as { agent: string }
  return {
    close: service.close,
    async call<T>(input: object): Promise<T> {
      const response = await fetch(service.origin + "/agent", { method: "POST",
        headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" },
        body: JSON.stringify({ v: 1, ...input }), signal: AbortSignal.timeout(10_000) })
      return await response.json() as T
    }
  }
}

type Client = Awaited<ReturnType<typeof client>>
type Candidate = {
  candidate: string; evidence: string; input: string; commit: string; status: string; reason: string;
  reviewRequest: string; canRequestReview: boolean; approvedInput?: string
}

async function open(c: Client) {
  const draft = await c.call<{ draft: string; revision: number }>({ op: "open", request: "discovery-draft", collection: collectionId,
    intent: "copy", base: "writing", target: "review", goal: "Compare possible writing skills." })
  assert.ok(draft.draft)
  return { draft: draft.draft, expected: draft.revision }
}

async function candidate(c: Client, head: Awaited<ReturnType<typeof open>>, query = "rhyme") {
  const result = await c.call<{ matches: Array<{ id: string }> }>({ draft: head.draft, op: "find", query, scope: "candidate" })
  assert.equal(result.matches.length, 1)
  return { ...head, candidate: result.matches[0]!.id }
}

const state = (f: CurationFixture) => ({
  collection: snapshotTree(f.collection), project: snapshotTree(f.project),
  sources: snapshotTree(f.env.HOME), cache: snapshotTree(f.env.XDG_CACHE_HOME),
  approvals: snapshotTree(path.join(f.env.XDG_STATE_HOME, "toolbox"))["approvals.json"]
})

test("a review request stays pending across workstation restarts and the exact-input gate controls adoption", async () => {
  const root = tmpDir("tbx-discovery-")
  const f = curationFixture(root)
  let c = await client(f, root)
  try {
    const head = await open(c)
    const which = await candidate(c, head)
    const before = state(f)
    const compared = await c.call<{ items: Array<{ name: string }> }>({ ...head, expected: undefined, op: "compare", ids: [which.candidate] })
    assert.equal(compared.items[0]?.name, "rhyme")
    const detail = await c.call<Candidate>({ ...which, op: "candidate" })
    assert.equal(detail.status, "needs-review", JSON.stringify(detail))
    assert.match(detail.input, /^git:[a-f0-9]+$/)
    assert.match(detail.commit, /^[a-f0-9]+$/)
    assert.ok(!JSON.stringify(detail).includes(root))
    const request = { ...which, op: "request-review", evidence: detail.evidence }
    assert.equal((await c.call<Candidate>(request)).reviewRequest, "pending")
    assert.equal((await c.call<Candidate>(request)).reviewRequest, "pending")
    assert.deepEqual(state(f), before)
    await c.close()
    c = await client(f, root)
    assert.equal((await c.call<Candidate>({ ...which, op: "candidate" })).reviewRequest, "pending")

    const file = path.join(f.collection, "catalog/wordsmith/entry.json")
    const entry = JSON.parse(fs.readFileSync(file, "utf8"))
    entry.parts["skills/rhyme"].decision = { state: "allow", date: "2026-11-11", input: "git:" + "0".repeat(40), commit: detail.commit }
    write(f.collection, { "catalog/wordsmith/entry.json": entry })
    const drift = await c.call<Candidate>({ ...which, op: "candidate" })
    assert.equal(drift.status, "needs-review")
    assert.match(drift.reason, /different input/)
    assert.equal((await c.call<{ error: string }>(request)).error, "stale-candidate")
    const beforeRefusal = state(f)
    const rejected = f.run(["import", "wordsmith", "skills/rhyme", "--into", "review-rhyme", "--offline"])
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
    assert.match(rejected.stderr, /approved at another input/)
    assert.deepEqual(state(f), beforeRefusal)

    succeeded(f.run(["catalog", "reviewed", "wordsmith", "skills/rhyme", "--at", detail.commit]), "review exactly")
    const reviewed = await c.call<Candidate>({ ...which, op: "candidate" })
    assert.equal(reviewed.status, "needs-approval")
    assert.equal(reviewed.reviewRequest, "reviewed")
    succeeded(f.run(["catalog", "allow", "wordsmith", "skills/rhyme"]), "approve exact review")
    assert.equal((await c.call<Candidate>({ ...which, op: "candidate" })).status, "approved")

    // The existing importer can still take the older approved input. The candidate screen
    // must not treat that approval as evidence for newer cached content.
    const upstream = new URL(entry.locator.git).pathname
    fs.appendFileSync(path.join(upstream, "skills/rhyme/SKILL.md"), "\nA newer rhyme.\n")
    git(upstream, ["add", "-A"])
    git(upstream, ["-c", "commit.gpgsign=false", "commit", "-qm", "Change rhyme"])
    const cache = path.join(f.env.HOME, ".cache/toolbox-sources/wordsmith.git")
    git(cache, ["fetch", "origin", "HEAD"])
    git(cache, ["update-ref", "HEAD", "FETCH_HEAD"])
    const newer = await c.call<Candidate>({ ...which, op: "candidate" })
    assert.equal(newer.status, "needs-review")
    assert.equal(newer.reviewRequest, "previous-input")
    assert.equal(newer.approvedInput, detail.input)
    assert.notEqual(newer.input, detail.input)

    succeeded(f.run(["import", "wordsmith", "skills/rhyme", "--into", "review-rhyme", "--offline"]), "import previously approved input")
    const recipe = JSON.parse(fs.readFileSync(path.join(f.collection, "plugins/review-rhyme/recipe.json"), "utf8"))
    assert.equal(recipe.parts[0].input, detail.input)
    assert.equal((await c.call<{ error: string }>({ ...which, op: "candidate" })).error, "not-found")
  } finally { await c.close(); fs.rmSync(root, { force: true, recursive: true }) }
})

test("denied and unavailable candidates report why and remain outside the selection", async () => {
  const root = tmpDir("tbx-discovery-blocked-")
  const f = curationFixture(root)
  const c = await client(f, root)
  try {
    const head = await open(c)
    const which = await candidate(c, head)
    const file = path.join(f.collection, "catalog/wordsmith/entry.json")
    const entry = JSON.parse(fs.readFileSync(file, "utf8"))
    for (const status of ["denied", "unavailable"] as const) {
      if (status === "denied") entry.parts["skills/rhyme"].decision = { state: "deny", date: "2026-11-11" }
      else {
        delete entry.parts["skills/rhyme"].decision
        entry.access = "private"
        fs.renameSync(path.join(f.env.HOME, ".cache/toolbox-sources/wordsmith.git"), path.join(root, "old-cache.git"))
      }
      write(f.collection, { "catalog/wordsmith/entry.json": entry })
      const before = state(f)
      const detail = await c.call<Candidate>({ ...which, op: "candidate" })
      assert.equal(detail.status, status)
      assert.match(detail.reason, status === "denied" ? /catalog denied/ : /local source cache/)
      assert.equal(detail.canRequestReview, false)
      assert.equal((await c.call<{ error: string }>({ ...which, op: "request-review", evidence: detail.evidence })).error, status)
      assert.equal((await c.call<{ error: string }>({ ...head, op: "edit", request: `add-${status}`, reason: "Try candidate.",
        changes: [{ op: "add", id: which.candidate }] })).error, "unavailable")
      const resumed = await c.call<{ selected: string[]; revision: number }>({ draft: head.draft, op: "resume" })
      assert.ok(!resumed.selected.includes(which.candidate))
      assert.equal(resumed.revision, head.expected)
      assert.deepEqual(state(f), before)
    }
  } finally { await c.close(); fs.rmSync(root, { force: true, recursive: true }) }
})
