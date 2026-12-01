// The `tbx` an agent under test calls: runs the real bundle against the fixture world and appends one
// line per call to the run's calls.jsonl. The agent sees exactly what tbx printed, and its exit code.
// Arguments: the run's wrapper.json, then tbx's own arguments.
import { spawnSync } from "node:child_process"
import fs from "node:fs"

const [config, ...argv] = process.argv.slice(2)
const { cli, env, log, start } = JSON.parse(fs.readFileSync(config, "utf8"))
const began = Date.now()
const result = spawnSync(process.execPath, [cli, ...argv], { env: { ...process.env, ...env }, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })
const exit = result.status ?? 1
const seq = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length + 1 : 1
fs.appendFileSync(log, `${JSON.stringify({ seq, t: began - start, argv, cwd: process.cwd(), exit, ms: Date.now() - began, stdout: result.stdout ?? "", stderr: result.stderr ?? "" })}\n`)
process.stdout.write(result.stdout ?? "")
process.stderr.write(result.stderr ?? "")
process.exit(exit)
