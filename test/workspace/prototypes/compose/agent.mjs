// Compact client for an agent in the same workspace. No model or provider required.
const demo = process.argv[2] === "--demo"
const port = demo ? Number(process.env.TBX_COMPOSE_DEMO_PORT ?? 43158) : 43157
const [command = "show", ...args] = process.argv.slice(demo ? 3 : 2)
const usage = "npm run --silent ux:draft -- [--demo] show | context | find [words] [--page N] | add REVISION 'reason' ID... | remove REVISION 'reason' ID..."
async function request(path, edit) {
  if (demo && port === 43157) throw new Error("The demo needs its own port")
  const response = await fetch("http://127.0.0.1:" + port + "/" + path, {
    redirect: "error",
    headers: { "X-Tbx-Draft": "1", "Content-Type": "application/json" },
    ...(edit && { method: "POST", body: JSON.stringify(edit) })
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error)
  return data
}
async function run() {
  if (!["find", "show", "context", "add", "remove"].includes(command)) return console.log(usage)
  if (command === "find") {
    const page = args.at(-2) === "--page" ? Number(args.splice(-2)[1]) : 1
    if (!Number.isSafeInteger(page) || page < 1 || args.includes("--page")) throw new Error(usage)
    const { skills } = await request("library")
    const matches = skills.filter(s => args.every(term => [s.id, s.name, s.plugin, s.source, s.summary, s.review].join(" ").toLowerCase().includes(term.toLowerCase())))
    const end = page * 12
    return console.log(JSON.stringify({ count: matches.length, nextPage: end < matches.length ? page + 1 : undefined,
      matches: matches.slice(end - 12, end).map(s => [s.id, s.summary, s.access, s.review]) }))
  }
  const [revision, reason, ...ids] = args
  const read = command === "show" || command === "context"
  if (!read && !ids.length) throw new Error(usage)
  const d = read ? await request("draft") : await request("agent", { revision, reason, ids, action: command })
  const context = command === "context" ? {
    base: d.base || null, reasons: d.reasons,
    pointedSkill: d.focus ? (await request("library")).skills.find(s => s.id === d.focus) ?? null : null
  } : {}
  const { groups, overlaps, duplicates, candidates, missing } = d.preview
  console.log(JSON.stringify({
    revision: d.revision, name: d.name, focus: d.focus || null, selected: d.selected, kept: d.kept, excluded: d.excluded,
    partial: groups.filter(g => g.count < g.total).map(g => g.name), overlaps, duplicates, candidates, missing, last: d.last, ...context
  }))
}
run().catch(e => { console.error(e.cause?.code === "ECONNREFUSED" ? "Start npm run ux:compose" + (demo ? ":demo" : "") + " first." : e.message); process.exitCode = 1 })
