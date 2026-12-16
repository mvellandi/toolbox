import { createServer } from "node:http"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { stateDir } from "../../../../src/acquisition/approvals.ts"
import { STRICT } from "../../../../src/store/catalog-schema.ts"
import { Store } from "../../../../src/store/store.ts"
import { initial, openDraft, Saved } from "./draft.ts"
import { snapshot } from "./library.ts"

async function local() {
  const { library, dir } = await Effect.runPromise(Effect.gen(function*() {
    return { library: yield* snapshot, dir: yield* stateDir }
  }).pipe(Effect.provide(Store.layer(Option.none())), Effect.provide(NodeServices.layer)))
  const file = path.join(dir, "draft-" + library.scope + ".json")
  const saved = await readFile(file, "utf8").then(text =>
    Schema.decodeUnknownSync(Schema.fromJsonString(Saved))(text, STRICT)
  ).catch(error => {
    if (error.code === "ENOENT") return initial
    throw error
  })
  const draft = await Effect.runPromise(openDraft(library, saved, next => Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const tmp = file + "." + process.pid
      await writeFile(tmp, JSON.stringify(next), { mode: 0o600 })
      await rename(tmp, file)
    },
    catch: error => new Error(String(error))
  })))
  return { library, draft }
}

const isDemo = process.argv.includes("--demo")
const { library, draft } = isDemo ? await (await import("./demo.ts")).demo() : await local()
const port = isDemo ? Number(process.env.TBX_COMPOSE_DEMO_PORT ?? 43158) : 43157
if (isDemo && port === 43157) throw new Error("The demo needs its own port")
const assets = new Map([["/", "index.html"], ["/app.js", "app.js"], ["/style.css", "style.css"]])
let host = ""
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
  const json = (status: number, data: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data))
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) return json(403, { error: "Local access only" })
    const url = req.url ?? ""
    const asset = assets.get(url)
    if (asset && req.method === "GET") {
      const data = await readFile(path.join(import.meta.dirname, asset))
      return res.writeHead(200, { "Content-Type": url === "/" ? "text/html" : url === "/app.js" ? "text/javascript" : "text/css" }).end(data)
    }
    if (req.headers["x-tbx-draft"] !== "1") return json(403, { error: "Draft client required" })
    if (req.method === "GET" && url === "/library") return json(200, { ...library, demo: isDemo })
    if (req.method === "GET" && url === "/draft") return json(200, await Effect.runPromise(draft.read))
    if (req.method !== "POST" || (url !== "/draft" && url !== "/agent")) return json(404, { error: "Unknown operation" })
    let body = ""
    req.setEncoding("utf8")
    for await (const chunk of req) {
      body += chunk
      if (body.length > 16384) return json(413, { error: "Edit too large" })
    }
    let input: unknown
    try { input = JSON.parse(body) } catch { return json(400, { error: "Invalid JSON" }) }
    return await Effect.runPromise(draft.edit(input, url === "/agent").pipe(Effect.match({
      onFailure: e => json(e.status, { error: e.message }),
      onSuccess: next => json(200, next)
    })))
  } catch {
    return json(500, { error: "Unable to load the draft" })
  }
})
server.listen(port, "127.0.0.1", () => {
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a local TCP address")
  host = "127.0.0.1:" + address.port
  console.log("Toolbox composer   http://" + host + "/   ·   " + (isDemo ? "Disposable demo" : "Local draft only"))
})
