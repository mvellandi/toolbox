// Keeps the current capture as the baseline. Capturing again writes only to the candidate folder, so the baseline stays.
import fs from "node:fs"
import path from "node:path"
import { journeys } from "../paths.ts"

const from = journeys.candidate, to = journeys.baseline
const index = path.join(from, "recordings.json")
if (!fs.existsSync(index)) {
  console.error("Nothing to keep: run npm run ux:capture first.")
  process.exit(1)
}
if (fs.existsSync(to) && !process.argv.includes("--replace")) {
  console.error("A baseline is already kept in test/.results/journeys/baseline/. Run npm run ux:baseline -- --replace to replace it with the current capture.")
  process.exit(1)
}
const parsed = JSON.parse(fs.readFileSync(index, "utf8"))
const capture = Array.isArray(parsed) ? { recordings: parsed } : parsed
fs.rmSync(to, { recursive: true, force: true })
fs.mkdirSync(to)
for (const { file } of capture.recordings) fs.copyFileSync(path.join(from, file), path.join(to, file))
fs.writeFileSync(path.join(to, "recordings.json"), JSON.stringify({ ...capture, keptAt: new Date().toISOString() }))
console.log(`Kept ${capture.recordings.length} recordings as the baseline${capture.commit ? ` (captured from ${capture.commit})` : ""}.`)
