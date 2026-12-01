// Replays asciicast v3 sessions into a terminal core and finds checkpoints (docs/design/testing-workspace.md).
// A key press alone does not mark a checkpoint: the application redraws later, sometimes much later.
// A checkpoint is reached at the first complete screen after its key that shows what it asks for.
// Pure: the browser and Node pass in a core (init(cols, rows) already called).

/** Key names a scenario's steps and checkpoints use, as the bytes a terminal sends. A single character is itself. */
export const KEYS = { down: "\x1b[B", up: "\x1b[A", right: "\x1b[C", left: "\x1b[D", enter: "\r", escape: "\x1b", tab: "\t", space: " " }
export const keyBytes = name => KEYS[name] ?? (name.length === 1 ? name : undefined)
export const keyLabel = name => name.length === 1 ? name : name[0].toUpperCase() + name.slice(1)

export function parseCast(text) {
  const [header, ...lines] = text.trim().split("\n").map(line => JSON.parse(line))
  let duration = 0
  const events = lines.map(([delay, type, data]) => ({ at: duration += delay, type, data }))
  return { events, duration, grid: { cols: header.term.cols, rows: header.term.rows } }
}

/** The visible screen as lines, with rows the terminal wrapped joined again. */
export function screenLines(core) {
  const lines = []
  let line = "", continues = false
  for (let row = 0; row < core.getRows(); row++) {
    let text = ""
    for (let col = 0; col < core.getCols(); col++) {
      const cell = core.getCell(row, col)
      if (cell.width === 0) continue
      text += cell.chars ?? (cell.char ? String.fromCodePoint(cell.char) : " ")
    }
    line = continues ? line + text : text
    continues = core.getRowMetadata(row)?.wrapsToNext ?? false
    if (!continues) lines.push(line.trimEnd())
  }
  if (continues) lines.push(line.trimEnd())
  return lines
}

const selectedLine = (lines, checkpoint) => checkpoint.selected && lines.find(line => line.includes(checkpoint.selected.marker))

/** The lines the checkpoint reads, or null when this screen does not show it. */
export function readCheckpoint(lines, checkpoint) {
  const selected = selectedLine(lines, checkpoint)
  if (checkpoint.selected && !selected?.includes(checkpoint.selected.text)) return null
  if (!(checkpoint.visible ?? []).every(text => lines.some(line => line.includes(text)))) return null
  return Object.fromEntries(Object.entries(checkpoint.reads ?? {}).map(([label, spec]) => {
    if (spec === "selected") return [label, selected ? selected.slice(selected.indexOf(checkpoint.selected.marker) + checkpoint.selected.marker.length).trim() : null]
    const line = lines.find(l => l !== selected && l.includes(spec)) ?? (selected?.includes(spec) ? selected : undefined)
    return [label, line?.trim() ?? null]
  }))
}

/** What the checkpoint waits for, in words: "@example/tool selected with 1.1.0 on screen". */
export function expectation(checkpoint) {
  const parts = []
  if (checkpoint.selected) parts.push(`${checkpoint.selected.text} selected`)
  if (checkpoint.visible?.length) parts.push(`${checkpoint.visible.map(text => `“${text}”`).join(" and ")} on screen`)
  return parts.join(" with ")
}

/** Replays the session and finds the checkpoint. `count` is how many events to replay to show the result. */
export function findCheckpoint(core, session, checkpoint) {
  const { events } = session
  let start = 0, keyAt
  if (checkpoint.after) {
    const press = events.findIndex(event => event.type === "i" && event.data === keyBytes(checkpoint.after))
    if (press < 0) return { reached: false, count: events.length, reason: `no ${keyLabel(checkpoint.after)} key was recorded` }
    for (const event of events.slice(0, press)) if (event.type === "o") core.writeString(event.data)
    start = press + 1
    keyAt = events[press].at
  }
  for (let index = start; index < events.length; index++) {
    const event = events[index]
    if (event.type !== "o") continue
    core.writeString(event.data)
    if (core.synchronizedOutput()) continue // mid-frame: a terminal would not show this yet
    const reads = readCheckpoint(screenLines(core), checkpoint)
    if (reads) return { reached: true, count: index + 1, at: event.at, keyAt, reads }
  }
  const since = checkpoint.after ? `after ${keyLabel(checkpoint.after)} at ${keyAt.toFixed(2)} s, ` : ""
  return { reached: false, count: events.length, keyAt, reason: `${since}no complete screen shows ${expectation(checkpoint)}` }
}
