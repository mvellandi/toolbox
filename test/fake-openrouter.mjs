// A fake OpenRouter for the model reviewer's tests: the decisions endpoint and chat completions,
// answering from markers in the item text, and logging every request (as JSON lines) to the file
// given as the first argument. Prints its port when it listens.
import fs from "node:fs"
import http from "node:http"

const log = process.argv[2]
const server = http.createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    const json = JSON.parse(body || "{}")
    fs.appendFileSync(log, JSON.stringify({ url: req.url, auth: req.headers.authorization, body: json }) + "\n")
    const text = JSON.stringify(json)
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(value))
    }
    if (text.includes("SLOW-ITEM")) return setTimeout(() => send(200, {}), 5000)
    if (req.url.endsWith("/alpha/decisions")) {
      const strong = json.model === "test/strong"
      const [choice, apply] = text.includes("HOLD-ITEM") ? ["hold", 0.05] : text.includes("UNSURE-ITEM") ? (strong ? ["hold", 0.3] : ["apply", 0.55]) : ["apply", 0.97]
      return send(200, { model: json.model, answers: { verdict: { type: "choice", choice, probabilities: { apply, hold: 1 - apply } } }, usage: { input_tokens: 10, output_tokens: 1, cost: 0.001 } })
    }
    if (req.url.endsWith("/chat/completions")) {
      const item = JSON.stringify(json.messages ?? [])
      const hold = item.includes("HOLD-ITEM") || (item.includes("UNSURE-ITEM") && json.model === "test/strong")
      // A structured answer with a recommendation when the schema asks for one (the "object" mode).
      const asks = JSON.stringify(json.response_format ?? {}).includes("recommendation")
      const content = JSON.stringify({ summary: "A small change.", risks: hold ? ["Reads a credential."] : [], reason: `Checked by ${json.model}.`, description: null, short: null, ...(asks && { recommendation: hold || (item.includes("UNSURE-ITEM") && json.model !== "test/strong") ? "hold" : "apply" }) })
      return send(200, { id: "gen-1", object: "chat.completion", created: 1, model: json.model, system_fingerprint: null, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.002 } })
    }
    send(404, { error: { message: "not found" } })
  })
})
server.listen(0, "127.0.0.1", () => console.log(server.address().port))
