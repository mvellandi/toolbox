import { GhosttyCore } from "@wterm/ghostty"
import { WTerm } from "@wterm/dom"
import "@wterm/dom/css"
import "./style.css"
import { findCheckpoint, keyLabel, parseCast } from "../journeys/replay.js"
import { scenario } from "../journeys/scenarios.js"
import { agentRuns, renderRun } from "./agent-view.js"

const $ = id => document.getElementById(id)
const wasmPath = "/ghostty-vt.wasm"
const select = $("scenario"), theme = $("theme"), slider = $("position")

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter(child => child != null))
  return node
}
async function readIndex(set) {
  const response = await fetch(`/${set}/recordings.json`)
  if (!response.ok) return null
  const parsed = await response.json()
  const capture = Array.isArray(parsed) ? { recordings: parsed } : parsed
  for (const item of capture.recordings) Object.assign(item, { set, scenario: item.scenario ?? item.file.replace(/-\d+\.cast$/, "") })
  return capture
}
async function readSession(item) {
  const response = await fetch(`/${item.set}/${item.file}`)
  if (!response.ok) throw new Error(`Cannot load ${item.file}`)
  return parseCast(await response.text())
}
/** A paused emulator in `container`; the caller writes the events. */
async function createTerminal(container, grid) {
  const host = el("div")
  host.dataset.terminal = ""
  container.replaceChildren(host)
  const core = await GhosttyCore.load({ wasmPath })
  const term = new WTerm(host, { core, ...grid, autoResize: false, onData() {} })
  host.classList.toggle("theme-light", theme.value === "light")
  host.style.width = `calc(${grid.cols} * var(--term-cell-width, 1ch) + 24px)`
  await term.init()
  return term
}

const candidate = await readIndex("candidate"), baseline = await readIndex("baseline")
if (!candidate) {
  document.querySelector("main").append(el("p", { className: "notice" }, "No capture yet. Run npm run ux:capture, then reload."))
  throw new Error("No capture")
}

// Playback of one recording

const playable = []
for (const [label, capture] of [["Current capture", candidate], ["Baseline", baseline]]) {
  if (!capture) continue
  const group = el("optgroup", { label })
  for (const item of capture.recordings) { group.append(new Option(item.title, String(playable.length))); playable.push(item) }
  select.append(group)
}

let session, terminal, generation = 0, index = 0, position = 0, frame = 0, started = 0
function controls() {
  slider.value = position
  $("time").textContent = `${position.toFixed(1)} / ${session.duration.toFixed(1)} s`
  $("play").textContent = frame ? "Pause" : "Play"
}
function pause() {
  cancelAnimationFrame(frame)
  frame = 0
}
function advance(to) {
  while (index < session.events.length && session.events[index].at <= to) {
    const { type, data } = session.events[index++]
    if (type === "o") terminal.write(data)
  }
  position = to
  controls()
}
function play() {
  started = performance.now() - position * 1000
  function tick(now) {
    const to = Math.min(session.duration, (now - started) / 1000)
    frame = to < session.duration ? requestAnimationFrame(tick) : 0
    advance(to)
  }
  frame = requestAnimationFrame(tick)
  controls()
}
async function mount(to, autoplay) {
  pause()
  const token = ++generation
  terminal?.destroy()
  terminal = null
  const term = await createTerminal($("terminal"), session.grid)
  if (token !== generation) { term.destroy(); return }
  terminal = term
  index = 0
  advance(to)
  if (autoplay) play()
}
async function load() {
  pause()
  const token = ++generation
  const item = playable[Number(select.value)]
  const loaded = await readSession(item)
  if (token !== generation) return
  session = loaded
  slider.max = session.duration
  $("command").textContent = item.set === "baseline" ? `${item.command} · baseline` : item.command
  await mount(0, true)
}
select.onchange = load
$("play").onclick = () => {
  if (!terminal) return
  if (frame) { pause(); controls() }
  else if (position === session.duration) mount(0, true)
  else play()
}
$("restart").onclick = () => mount(0, true)
$("end").onclick = () => mount(session.duration, false)
slider.onchange = () => mount(Number(slider.value), false)

// Comparison at a checkpoint

const recordingSelect = $("compare-recording"), checkpointSelect = $("compare-action"), result = $("compare-result")
const checkpointsOf = item => scenario(item.scenario)?.checkpoints ?? []
const comparable = candidate.recordings.filter(item => checkpointsOf(item).length)
for (const item of comparable) recordingSelect.add(new Option(item.title, item.file))
let comparison = 0, compareTerminals = []

function fillCheckpoints() {
  const item = comparable[recordingSelect.selectedIndex]
  checkpointSelect.replaceChildren(...(item ? checkpointsOf(item).map(checkpoint => new Option(checkpoint.name, checkpoint.id)) : []))
}
function describeCapture(capture, item, grid) {
  const when = capture.capturedAt ? ` · captured ${new Date(capture.capturedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : ""
  const from = capture.commit ? ` from ${capture.commit}` : ""
  const conditions = capture.conditions?.length ? ` · ${capture.conditions.join(" · ")}` : ""
  return `${item.file} · ${grid.cols} × ${grid.rows}${when}${from}${conditions}`
}
function seconds(value) { return `${value.toFixed(2)} s` }
function notice(text) { result.replaceChildren(el("p", { className: "notice" }, text)) }

async function compare() {
  const token = ++comparison
  for (const term of compareTerminals) term.destroy()
  compareTerminals = []
  const item = comparable[recordingSelect.selectedIndex]
  if (!item) return notice("No recording in the current capture has a checkpoint.")
  const checkpoint = checkpointsOf(item).find(each => each.id === checkpointSelect.value)
  history.replaceState(null, "", `#compare/${item.file}/${checkpoint.id}`)
  if (!baseline) return notice("No baseline is kept. Run npm run ux:baseline to keep the current capture, then capture again to make a candidate.")
  const base = baseline.recordings.find(other => other.file === item.file)
  if (!base) return notice(`The baseline has no ${item.title} recording (${item.file}).`)
  const sides = [{ role: "Baseline", capture: baseline, item: base }, { role: "Candidate", capture: candidate, item }]
  for (const side of sides) {
    side.session = await readSession(side.item)
    const core = await GhosttyCore.load({ wasmPath })
    core.init(side.session.grid.cols, side.session.grid.rows)
    side.found = findCheckpoint(core, side.session, checkpoint)
    core.dispose()
  }
  if (token !== comparison) return

  const missing = sides.filter(side => !side.found.reached)
  const verdict = missing.length === 0
    ? el("p", { className: "verdict" }, `Both recordings reach ${checkpoint.name}. Each is paused at ${checkpoint.description}.`)
    : el("div", { className: "verdict missing", role: "alert" }, ...missing.map(side => el("p", {}, el("strong", {}, `${side.role} never reaches ${checkpoint.name}`), `: ${side.found.reason}. Its final screen is shown.`)))

  const rows = [
    ...Object.keys(checkpoint.reads ?? {}).map(label => [label, found => found.reads[label] ?? "Not on screen"]),
    ["On screen at", found => checkpoint.after ? `${seconds(found.at)}, ${Math.round((found.at - found.keyAt) * 1000)} ms after ${keyLabel(checkpoint.after)}` : seconds(found.at)]
  ]
  const table = el("table", { className: "summary" },
    el("thead", {}, el("tr", {}, el("td"), ...sides.map(side => el("th", { scope: "col" }, side.role)))),
    el("tbody", {}, ...rows.map(([label, read]) => {
      const values = sides.map(side => side.found.reached ? read(side.found) : null)
      const differs = label !== "On screen at" && values.every(value => value !== null) && values[0] !== values[1]
      return el("tr", { className: differs ? "differs" : "" }, el("th", { scope: "row" }, label, differs ? el("span", { className: "tag" }, "Differs") : null),
        ...values.map(value => el("td", { className: value === null ? "absent" : "" }, value ?? "Not reached")))
    })))

  const panes = el("div", { className: "panes" })
  result.replaceChildren(verdict, table, panes)
  for (const side of sides) {
    const host = el("div")
    const status = side.found.reached
      ? `${checkpoint.after ? `${keyLabel(checkpoint.after)} at ${seconds(side.found.keyAt)} · ` : ""}on screen at ${seconds(side.found.at)}`
      : `Never reaches ${checkpoint.name} · final screen at ${seconds(side.session.duration)}`
    panes.append(el("figure", { className: `terminal-frame pane${side.found.reached ? "" : " missing"}` },
      el("figcaption", {},
        el("div", { className: "pane-title" }, el("strong", {}, side.role), ` · ${side.session.grid.cols} columns`),
        el("div", { className: "pane-meta" }, describeCapture(side.capture, side.item, side.session.grid)),
        el("div", { className: "pane-status" }, status)),
      host))
    const term = await createTerminal(host, side.session.grid)
    if (token !== comparison) { term.destroy(); return }
    compareTerminals.push(term)
    for (const event of side.session.events.slice(0, side.found.count)) if (event.type === "o") term.write(event.data)
  }
}
recordingSelect.onchange = () => { fillCheckpoints(); compare() }
checkpointSelect.onchange = compare

// Views

let playbackLoaded = false
const runSelect = $("agent-run"), runs = await agentRuns()
for (const run of runs) runSelect.add(new Option(`${run.title} · ${run.model}${run.condition === "skill" ? " with skill" : ""} · ${run.passed ? "passed" : "failed"} · ${run.at.slice(0, 16).replace("T", " ")} UTC`, run.id))
function showRun() {
  if (!runs.length) { $("agent-result").replaceChildren(el("p", { className: "notice" }, "No agent runs yet. Run npm run ux:agent (it calls models), then reload.")); return }
  history.replaceState(null, "", `#agent/${runSelect.value}`)
  return renderRun($("agent-result"), runSelect.value)
}
runSelect.onchange = showRun
function show(view) {
  for (const name of ["playback", "compare", "agent"]) {
    $(name).hidden = view !== name
    $(`view-${name}`).setAttribute("aria-pressed", String(view === name))
  }
  if (view !== "playback") {
    pause()
    if (session) controls()
    return view === "compare" ? compare() : showRun()
  }
  history.replaceState(null, "", location.pathname)
  if (!playbackLoaded) { playbackLoaded = true; return load() }
}
$("view-playback").onclick = () => show("playback")
$("view-compare").onclick = () => show("compare")
$("view-agent").onclick = () => show("agent")
theme.onchange = () => {
  document.body.dataset.theme = theme.value
  for (const host of document.querySelectorAll("[data-terminal]")) host.classList.toggle("theme-light", theme.value === "light")
}

const [view, file, checkpointId] = location.hash.slice(1).split("/")
if (view === "agent" && runs.some(run => run.id === file)) runSelect.value = file
const start = comparable.findIndex(item => item.file === file)
if (start >= 0) recordingSelect.selectedIndex = start
fillCheckpoints()
if (checkpointId && [...checkpointSelect.options].some(option => option.value === checkpointId)) checkpointSelect.value = checkpointId
await show(["compare", "agent"].includes(view) ? view : "playback")
