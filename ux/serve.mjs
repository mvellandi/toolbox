import { build } from "esbuild"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const dir = path.dirname(fileURLToPath(import.meta.url))
const out = path.join(dir, ".generated")
await build({ entryPoints: [path.join(dir, "app.js")], bundle: true, format: "esm", outfile: path.join(out, "app.js"), loader: { ".wasm": "binary" } })
const files = {
  "/ghostty-vt.wasm": [fileURLToPath(import.meta.resolve("@wterm/ghostty/ghostty-vt.wasm")), "application/wasm"],
  "/": [path.join(dir, "index.html"), "text/html"],
  "/app.js": [path.join(out, "app.js"), "text/javascript"],
  "/app.css": [path.join(out, "app.css"), "text/css"],
  "/recordings.json": [path.join(out, "recordings.json"), "application/json"]
}
const server = createServer(async (req, res) => {
  const file = /^\/[a-z0-9-]+\.cast$/.test(req.url)
    ? [path.join(out, req.url.slice(1)), "application/x-asciicast"]
    : Object.hasOwn(files, req.url) && files[req.url]
  if (!file) { res.writeHead(404).end(); return }
  try { const data = await readFile(file[0]); res.writeHead(200, { "Content-Type": file[1] }); res.end(data) }
  catch { res.writeHead(500).end("Unable to load review file") }
})
server.listen(0, "127.0.0.1", () => console.log(`Terminal review: http://127.0.0.1:${server.address().port}/`))
