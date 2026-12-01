// Named operator actions, and the first screen that shows each one's result.
// A key press alone does not mark the action: the application redraws later, sometimes much later.
// The action is reached at the first complete screen after the key where the selection and its details are visible.

export const actions = {
  review: [{
    id: "select-server",
    name: "Select server update",
    key: "\x1b[B",
    keyName: "Down",
    marker: "▶", // OpenTUI's selection indicator
    selected: "@example/tool",
    details: "1.1.0", // the fixture's newer server version, whatever the wording around it
    keys: "Cancel"
  }]
}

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

/** What the screen tells the operator about the action, or null when it does not show the result. */
export function readAction(lines, action) {
  const selected = lines.find(line => line.includes(action.marker))
  if (!selected?.includes(action.selected)) return null
  const details = lines.find(line => line !== selected && line.includes(action.details)) ?? (selected.includes(action.details) ? selected : null)
  if (!details) return null
  return {
    selected: selected.slice(selected.indexOf(action.marker) + action.marker.length).trim(),
    details: details.trim(),
    keys: lines.find(line => line.includes(action.keys))?.trim() ?? null
  }
}

/**
 * Replays a session into a fresh core (init(cols, rows) already called) and finds the action.
 * `count` is how many events to replay to show the result: the matching output and everything before it.
 */
export function findAction(core, session, action) {
  const { events } = session
  const press = events.findIndex(event => event.type === "i" && event.data === action.key)
  if (press < 0) return { reached: false, count: events.length, reason: `no ${action.keyName} key was recorded` }
  for (const event of events.slice(0, press)) if (event.type === "o") core.writeString(event.data)
  for (let index = press + 1; index < events.length; index++) {
    const event = events[index]
    if (event.type !== "o") continue
    core.writeString(event.data)
    if (core.synchronizedOutput()) continue // mid-frame: a terminal would not show this yet
    const screen = readAction(screenLines(core), action)
    if (screen) return { reached: true, count: index + 1, at: event.at, keyAt: events[press].at, screen }
  }
  return {
    reached: false, count: events.length, keyAt: events[press].at,
    reason: `after ${action.keyName} at ${events[press].at.toFixed(2)} s, no screen shows ${action.selected} selected with its review details`
  }
}
