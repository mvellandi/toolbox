import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import { collectionId, curationFixture, reviewDefinition, reviewPath } from "./support/curation-journey.ts"
import { write } from "./support/fixtures.ts"
import { TBX, tmpDir } from "./support/helpers.ts"
import { simulatedAgent } from "./support/draft-client.ts"

const human = (origin: string, token: string, input: object) => fetch(origin + "/human", { method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin },
  body: JSON.stringify({ v: 1, ...input }), signal: AbortSignal.timeout(7000) })

test("tbx draft --view serves the shipped page; an agent works through tbx draft and the page sees its comparison", async (t) => {
  const root = tmpDir("tbx-draft-view-")
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const f = curationFixture(root)
  write(f.collection, { [reviewPath]: reviewDefinition })
  const link = path.join(root, "link")
  const view = spawn(process.execPath, [TBX, "draft", "--view", "--store", f.collection],
    { env: { ...process.env, ...f.env, TBX_VIEW_LINK_FILE: link }, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  view.stdout.on("data", (chunk) => { output += chunk })
  view.stderr.on("data", (chunk) => { output += chunk })
  const closed = once(view, "close")
  t.after(() => { view.kill() })
  for (let i = 0; i < 100 && !fs.existsSync(link); i++) await sleep(50)
  const links = JSON.parse(fs.readFileSync(link, "utf8")) as { human: string; claim: string }
  const url = new URL(links.human)
  const [token, confirm] = url.hash.slice(1).split(".")
  assert.ok(token && confirm)
  assert.equal(url.hostname, "127.0.0.1")
  // The claim link is single use: the first page to open it gets the person's access, then it grants nothing.
  const code = new URL(links.claim).hash.slice("#claim=".length)
  const claim = (origin?: string) => fetch(url.origin + "/claim", { method: "POST",
    headers: { "content-type": "application/json", ...(origin && { origin }) }, body: JSON.stringify({ v: 1, code }) })
  assert.equal((await claim()).status, 403, "a claim needs the page's origin")
  assert.deepEqual(await (await claim(url.origin)).json(), { v: 1, human: token, confirm })
  assert.equal((await claim(url.origin)).status, 403)

  const page = await fetch(url.origin + "/", { signal: AbortSignal.timeout(7000) })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<html/i)
  assert.equal((await fetch(url.origin + "/app.js")).status, 200)
  // The shipped view has no agent endpoint: agents use `tbx draft`.
  assert.equal((await fetch(url.origin + "/agent", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404)

  const agent = simulatedAgent(f)
  const opened = agent<{ draft: string; revision: number }>({ op: "open", request: "view-draft", collection: collectionId,
    intent: "copy", base: "design", target: "review-kit", goal: "A small review kit." })
  const found = agent<{ matches: Array<{ id: string; name: string }> }>({ op: "find", draft: opened.draft, query: "rhyme", scope: "candidate" })
  const rhyme = found.matches[0]!
  assert.equal(rhyme.name, "rhyme")
  assert.ok(agent<{ items: unknown[] }>({ op: "compare", draft: opened.draft, ids: [rhyme.id] }).items.length)
  const candidate = agent<{ status: string }>({ op: "candidate", draft: opened.draft, expected: opened.revision, candidate: rhyme.id })
  assert.equal(candidate.status, "needs-review")
  const impact = agent<{ selected: string[] }>({ op: "impact", draft: opened.draft, expected: opened.revision })
  assert.deepEqual(impact.selected.toSorted(), ["circle", "edit", "square", "voice"])
  const maintenance = agent<{ toolbox: string; packages: unknown[] }>({ op: "maintenance", toolbox: "review" })
  assert.equal(maintenance.toolbox, "review")

  // "Drop 2 and 4": one pointer to two rows of the list the person sees, then a proposal the person accepts.
  const state = agent<{ view: string; selected: string[]; revision: number; names: Record<string, string> }>({ op: "resume", draft: opened.draft })
  assert.deepEqual(state.selected.map((id) => state.names[id]), ["edit", "voice", "circle", "square"])
  const pointed = agent<{ focus: { ids: string[]; token: string } }>({ op: "point", draft: opened.draft, request: "drop-2-4",
    view: state.view, ids: state.selected, at: [2, 4] })
  assert.deepEqual(pointed.focus.ids.map((id) => state.names[id]), ["voice", "square"])
  const proposed = agent<{ proposal: string; revision: number }>({ op: "propose", draft: opened.draft, request: "p-2-4", expected: state.revision,
    changes: [{ op: "remove" }], reason: "The person said 2 and 4 do not belong.", focus: pointed.focus.token })
  const accepted = await (await human(url.origin, token, { op: "accept", draft: opened.draft, request: "a-2-4",
    expected: proposed.revision, subject: proposed.proposal })).json() as { revision: number }
  const after = agent<{ selected: string[]; names: Record<string, string>; choices: Array<{ id: string; protected: boolean }> }>({ op: "resume", draft: opened.draft })
  assert.deepEqual(after.selected.map((id) => after.names[id]), ["edit", "circle"])
  assert.deepEqual(after.choices.map(({ id, protected: kept }) => [after.names[id], kept]), [["voice", true], ["square", true]])
  assert.equal(agent<{ error: string }>({ op: "edit", draft: opened.draft, request: "readd", expected: accepted.revision,
    changes: [{ op: "add", id: pointed.focus.ids[0] }], reason: "Bring voice back." }).error, "protected")

  const watched = await (await human(url.origin, token, { op: "watch", draft: opened.draft })).json() as { goal: string; compared: Array<{ name: string }> }
  assert.equal(watched.goal, "A small review kit.")
  assert.deepEqual(watched.compared.map(({ name }) => name), ["rhyme"])

  assert.equal(agent<{ error: string }>({ op: "discard", draft: opened.draft, expected: accepted.revision, request: "discard-1", confirm: true }).error, "forbidden")
  const discarded = await (await human(url.origin, token, { op: "discard", draft: opened.draft, expected: accepted.revision, request: "discard-1", confirm: true })).json() as object
  assert.ok("discarded" in discarded, JSON.stringify(discarded))
  assert.equal(fs.existsSync(path.join(f.env.XDG_STATE_HOME, "toolbox/draft-compare", opened.draft + ".json")), false)

  view.kill("SIGINT")
  await closed
  assert.ok(!output.includes(token) && !output.includes(confirm), "the credentials never reach the agent's output")
  assert.ok(output.includes("#claim=" + code), "the agent gets the single-use link")
})
