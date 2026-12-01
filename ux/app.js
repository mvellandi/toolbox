import { GhosttyCore } from "@wterm/ghostty"
import { WTerm } from "@wterm/dom"
import "@wterm/dom/css"
import "./style.css"

const $ = id => document.getElementById(id)
const select = $("scenario"), theme = $("theme"), slider = $("position")
const recordings = await (await fetch("/recordings.json")).json()
for (const item of recordings) select.add(new Option(item.title, item.file))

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
  const host = document.createElement("div")
  $("terminal").replaceChildren(host)
  const core = await GhosttyCore.load({ wasmPath: "/ghostty-vt.wasm" })
  const term = new WTerm(host, { core, ...session.grid, autoResize: false, onData() {} })
  host.classList.toggle("theme-light", theme.value === "light")
  host.style.width = `calc(${session.grid.cols} * var(--term-cell-width, 1ch) + 24px)`
  await term.init()
  if (token !== generation) { term.destroy(); return }
  terminal = term
  index = 0
  advance(to)
  if (autoplay) play()
}
async function load() {
  pause()
  const token = ++generation
  const item = recordings[select.selectedIndex]
  const response = await fetch(item.file)
  if (!response.ok) throw new Error(`Cannot load ${item.file}`)
  const [header, ...lines] = (await response.text()).trim().split("\n").map(line => JSON.parse(line))
  if (token !== generation) return
  let duration = 0
  const events = lines.map(([delay, type, data]) => ({ at: duration += delay, type, data }))
  session = { events, duration, grid: { cols: header.term.cols, rows: header.term.rows } }
  slider.max = duration
  $("command").textContent = item.command
  await mount(0, true)
}
select.onchange = load
theme.onchange = () => {
  document.body.dataset.theme = theme.value
  $("terminal").firstElementChild?.classList.toggle("theme-light", theme.value === "light")
}
$("play").onclick = () => {
  if (!terminal) return
  if (frame) { pause(); controls() }
  else if (position === session.duration) mount(0, true)
  else play()
}
$("restart").onclick = () => mount(0, true)
$("end").onclick = () => mount(session.duration, false)
slider.onchange = () => mount(Number(slider.value), false)
await load()
