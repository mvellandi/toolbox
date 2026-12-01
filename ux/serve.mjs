import { build } from "esbuild"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const dir = path.dirname(fileURLToPath(import.meta.url))
const out = path.join(dir, ".generated")
const sets = { candidate: out, baseline: path.join(dir, ".baseline") }
await build({ entryPoints: [path.join(dir, "app.js")], bundle: true, format: "esm", outfile: path.join(out, "app.js"), loader: { ".wasm": "binary" } })
const files = {
  "/ghostty-vt.wasm": [fileURLToPath(import.meta.resolve("@wterm/ghostty/ghostty-vt.wasm")), "application/wasm"],
  "/": [path.join(dir, "index.html"), "text/html"],
  "/app.js": [path.join(out, "app.js"), "text/javascript"],
  "/app.css": [path.join(out, "app.css"), "text/css"]
}
function route(url) {
  if (Object.hasOwn(files, url)) return files[url]
  if (url === "/agent/index.json") return [path.join(dir, ".agent/index.json"), "application/json"]
  const run = /^\/agent\/([a-z0-9-]+)\/(summary\.json|calls\.jsonl|transcript\.jsonl)$/.exec(url)
  if (run) return [path.join(dir, ".agent", run[1], run[2]), run[2].endsWith(".json") ? "application/json" : "application/jsonl"]
  const match = /^\/(candidate|baseline)\/([a-z0-9-]+\.cast|recordings\.json)$/.exec(url)
  if (!match) return undefined
  return [path.join(sets[match[1]], match[2]), match[2].endsWith(".cast") ? "application/x-asciicast" : "application/json"]
}
const server = createServer(async (req, res) => {
  const file = route(new URL(req.url, "http://localhost").pathname)
  if (!file) { res.writeHead(404).end(); return }
  try { const data = await readFile(file[0]); res.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-store" }); res.end(data) }
  catch (error) { res.writeHead(error.code === "ENOENT" ? 404 : 500).end("Unable to load review file") }
})
server.listen(0, "127.0.0.1", () => console.log(`Terminal review: http://127.0.0.1:${server.address().port}/`))
