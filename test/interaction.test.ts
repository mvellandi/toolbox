import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync, rmSync, statSync } from "node:fs"
import { get } from "node:http"
import path from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { curationFixture, snapshotTree } from "./support/curation-journey.ts"
import type { CurationFixture } from "./support/curation-journey.ts"
import { tmpDir } from "./support/helpers.ts"
import { keyboardBrowser } from "./workspace/interaction/chrome.ts"
import { interactionServer } from "./workspace/interaction/server.ts"

const fixtureState = (fixture: CurationFixture) => ({
  collection: snapshotTree(fixture.collection), project: snapshotTree(fixture.project),
  home: snapshotTree(fixture.env.HOME), cache: snapshotTree(fixture.env.XDG_CACHE_HOME),
  state: Object.fromEntries(Object.entries(snapshotTree(fixture.env.XDG_STATE_HOME)).filter(([p]) => !/^toolbox(?:\/(?:drafts|draft-compare)(?:\/.*)?)?$/.test(p)))
})

function terminal(root: string) {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "workspace/interaction/agent.ts"), root], { stdio: ["pipe", "pipe", "ignore"] })
  const closed = once(child, "close")
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    async enter<T extends object = Record<string, unknown>>(line: string) {
      child.stdin.write(line + "\n")
      const result = await output.next()
      assert.equal(result.done, false, line)
      return JSON.parse(result.value) as T
    },
    async close() { child.stdin.end(); await closed }
  }
}

const version = { v: 1 }
function post(url: string, token: string, input: object, headers: Record<string, string> = {}) {
  return fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ ...version, ...input }), signal: AbortSignal.timeout(7000) })
}

test("the workstation separates the human and agent surfaces and binds the actor server-side", async () => {
  const root = tmpDir("tbx-interaction-auth-")
  try {
    const fixture = curationFixture(root)
    const baseline = fixtureState(fixture)
    const session = await interactionServer(fixture, root)
    try {
      const { agent } = JSON.parse(readFileSync(path.join(root, "agent.json"), "utf8")) as { agent: string }
      const human = new URL(session.humanURL).hash.slice(1).split(".")[0]!
      const agentURL = session.origin + "/agent"
      const humanURL = session.origin + "/human"
      assert.equal((await post(humanURL, agent, { op: "list" }, { origin: session.origin })).status, 403)
      assert.equal((await post(humanURL, human, { op: "list" })).status, 403)
      assert.equal((await post(humanURL, human, { op: "list" }, { origin: "https://foreign.example" })).status, 403)
      const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
        get(session.origin, { headers: { host: "foreign.example" } }, (response) => {
          response.resume()
          resolve(response.statusCode)
        }).on("error", reject)
      })
      assert.equal(wrongHost, 403)
      assert.equal((await post(agentURL, human, { op: "list" })).status, 403)
      const input = { op: "undo", draft: "d" + "0".repeat(24), expected: 0, request: "undo" }
      assert.deepEqual(await (await post(agentURL, agent, input)).json(), { v: 1, error: "forbidden", written: false })
      assert.deepEqual(await (await post(agentURL, agent, { ...input, actor: "human" })).json(), { v: 1, error: "invalid", written: false })
      assert.equal((await post(humanURL, human, { op: "preview" }, { origin: session.origin })).status, 409)
      assert.equal(statSync(session.metrics).mode & 0o777, 0o600)
      for (const line of readFileSync(session.metrics, "utf8").trim().split("\n")) {
        assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["actor", "at", "bytes", "ms", "op", "result"])
      }
      assert.deepEqual(fixtureState(fixture), baseline)
    } finally { await session.close() }
  } finally { rmSync(root, { force: true, recursive: true }) }
})

const chrome = process.env.TBX_INTERACTION_CHROME

test("the browser previews, saves, and undoes exactly one toolbox", { skip: !chrome, timeout: 60_000 }, async () => {
  assert.ok(chrome)
  const root = tmpDir("tbx-interaction-save-")
  const f = curationFixture(root)
  const before = snapshotTree(f.collection)
  const project = snapshotTree(f.project)
  const service = await interactionServer(f, root)
  const browser = await keyboardBrowser(chrome, path.join(root, "chrome"))
  const agent = terminal(root)
  try {
    const { draft } = await agent.enter<{ draft: string }>("open")
    await browser.navigate(service.humanURL)
    await browser.press(`Open review · ${draft.slice(-6)}`)
    await browser.find("Remove voice")
    for (const skill of ["voice", "square"]) {
      await browser.press(`Remove ${skill}`)
      await browser.field("reason")
      await browser.text("Outside the review goal.")
      await browser.press("Record choice")
      await browser.find(`${skill} removed.`)
    }
    await browser.press("Save toolbox")
    await browser.press("Preview save")
    await browser.find("Selected skills: words/edit, shapes/circle.")
    assert.deepEqual(snapshotTree(f.collection), before)
    await browser.press("Confirm save")
    await browser.find("Toolbox saved. Use or sync it separately.")
    assert.ok(snapshotTree(f.collection)["toolboxes/review.json"])
    assert.deepEqual(snapshotTree(f.project), project)
    await browser.press("Preview undo save")
    await browser.find("Removed: words/edit, shapes/circle.")
    await browser.press("Confirm undo save")
    await browser.find("Save undone.")
    assert.deepEqual(snapshotTree(f.collection), before)
  } finally {
    await agent.close()
    await browser.close()
    await service.close()
    rmSync(root, { force: true, recursive: true })
  }
})
for (const mode of ["keyboard", "spoken-number relay"] as const) test(`two-client journey by ${mode}`, { skip: !chrome, timeout: 60_000 }, async () => {
  assert.ok(chrome)
  const root = tmpDir("tbx-interaction-browser-")
  const fixture = curationFixture(root)
  const baseline = fixtureState(fixture)
  let service = await interactionServer(fixture, root)
  let browser = await keyboardBrowser(chrome, path.join(root, "chrome"))
  let agent = terminal(root)
  try {
    const { draft, rows } = await agent.enter<{ draft: string; rows: Array<{ name: string }> }>("open")
    assert.deepEqual(rows.map(({ name }) => name), ["edit", "voice", "circle", "square"])
    async function openView() {
      await browser.navigate(service.humanURL)
      const open = `Open review · ${draft.slice(-6)}`
      await browser.find(open)
      await browser.press(open)
      await browser.find("Make a small review kit from design")
    }
    await openView()
    if (mode === "keyboard") {
      await browser.press("Point to square")
      await browser.find("Pointing to square")
      assert.deepEqual(await agent.enter("remember-focus"), { v: 1, remembered: true })
    } else {
      assert.ok((await agent.enter("point 4")).focus)
      await browser.find("Pointing to square")
    }
    assert.equal(await browser.read('document.querySelector("#undo").disabled'), true)
    await browser.press("Remove square")
    await browser.field("reason")
    await browser.text("Round examples are enough.")
    await browser.press("Record choice")
    await browser.find("square removed.")
    if (mode === "spoken-number relay") {
      assert.equal((await agent.enter("point 4")).error, "stale-view")
      assert.deepEqual((await agent.enter<{ rows: Array<{ name: string }> }>("capture")).rows.map(({ name }) => name), ["edit", "voice", "circle"])
      assert.ok((await agent.enter("point 3")).focus)
    } else await browser.press("Point to circle")
    await browser.find("Pointing to circle")
    const late = await agent.enter("late")
    assert.equal(late.error, "stale")
    assert.equal(late.written, false)
    const old = await agent.enter("old-focus")
    assert.equal(old.error, "stale-focus")
    assert.equal(old.written, false)
    assert.ok((await agent.enter("propose")).proposal)
    await browser.find("Voice coaching is outside the review goal.")
    await browser.press("Accept remove voice")
    await browser.find("Proposal accepted.")
    await browser.press("Find skills")
    await browser.field("query")
    await browser.text("rhyme")
    await browser.press("Search")
    await browser.find("Review pending")
    assert.ok((await agent.enter("compare rhyme")).items)
    await browser.find("Dismiss rhyme")
    await browser.press("Dismiss rhyme")
    await browser.field("reason")
    await browser.text("Rhyming is outside the review goal.")
    await browser.press("Record choice")
    await browser.find("rhyme dismissed from this draft.")
    await browser.press("Draft impact")
    await browser.find("Selected (2): edit, circle")
    await browser.find("Keeps a fixed skill selection")
    assert.deepEqual(fixtureState(fixture), baseline)
    await agent.enter("mark handoff")
    await agent.close()
    await browser.close()
    await service.close()

    service = await interactionServer(fixture, root)
    browser = await keyboardBrowser(chrome, path.join(root, "reopened-chrome"))
    agent = terminal(root)
    const resumed = await agent.enter<{
      goal: string; base: string; target: string; selected: string[]; focus: { ids: string[] }; choices: Array<{ protected: boolean; reason: string }>;
      dismissed: Array<{ reason: string }>; questions: string[]; proposals: unknown[]
    }>(`resume ${draft}`)
    assert.equal(resumed.base, "design")
    assert.equal(resumed.target, "review")
    assert.match(resumed.goal, /Keep the existing toolbox/)
    assert.equal(resumed.selected.length, 2)
    assert.deepEqual(resumed.focus.ids, resumed.selected.slice(1))
    assert.deepEqual(resumed.choices.map(({ protected: choice, reason }) => [choice, reason]),
      [[true, "Round examples are enough."], [true, "Voice coaching is outside the review goal."]])
    assert.deepEqual(resumed.dismissed.map(({ reason }) => reason), ["Rhyming is outside the review goal."])
    assert.deepEqual(resumed.questions, [])
    assert.deepEqual(resumed.proposals, [])
    await agent.enter("mark resumed")
    await openView()
    await browser.press("Choices and dismissals")
    await browser.find("Rhyming is outside the review goal.")
    await browser.press("Undo")
    await browser.find("Last selection change undone.")
    await browser.find("Remove voice")
    const undo = await agent.enter<{ selected: string[]; focus: { ids: string[] }; choices: unknown[] }>("resume")
    assert.equal(undo.selected.length, 3)
    assert.equal(undo.choices.length, 1)
    assert.deepEqual(undo.focus.ids, resumed.focus.ids)
    await browser.press("Redo")
    await browser.find("Selection change restored.")
    const redo = await agent.enter<{ selected: string[] }>("resume")
    assert.deepEqual(redo.selected, resumed.selected)
    assert.deepEqual(fixtureState(fixture), baseline)
    const friction = readFileSync(service.metrics, "utf8")
    assert.match(friction, /"result":"stale-focus"/)
    assert.match(friction, /"marker":"resumed"/)
    assert.doesNotMatch(friction, /Round examples|Rhyming is outside|Make a small review|\b[sd][a-f0-9]{24}\b/)
  } finally {
    await agent.close()
    await browser.close()
    await service.close()
    rmSync(root, { force: true, recursive: true })
  }
})
