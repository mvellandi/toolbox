import { readFileSync } from "node:fs"
import { createCliRenderer, TextRenderable, SelectRenderable } from "@opentui/core"

const rows = JSON.parse(readFileSync(process.argv[2], "utf8"))
const options = rows.filter(row => row.class === "review").map(row => {
  if (row.kind === "server") return { name: row.package, description: `${row.pinned} → ${row.latest}. Review the release before applying.` }
  return { name: `${row.plugin}/${row.part}`, description: `Changed files: ${row.codeChanged.join(", ")}` }
})
const renderer = await createCliRenderer({ exitOnCtrlC: true, backgroundColor: "#18232e" })
const list = new SelectRenderable(renderer, { options, height: options.length, showDescription: false, selectedBackgroundColor: "#215474", selectedTextColor: "#ffffff" })
const detail = new TextRenderable(renderer, { content: options[0].description })
renderer.root.add(new TextRenderable(renderer, { content: "Review pending updates", marginBottom: 1 }))
renderer.root.add(list)
renderer.root.add(detail)
renderer.root.add(new TextRenderable(renderer, { content: "↑ ↓  Inspect     q  Cancel", marginTop: 1 }))
list.focus()
list.on("selectionChanged", (_, option) => { detail.content = option.description })
renderer.keyInput.on("keypress", async key => {
  if (key.name === "q" || key.name === "escape") {
    renderer.destroy()
    await renderer.closed
    process.stdout.write("Cancelled. No changes applied.\n")
  }
})
