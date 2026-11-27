#!/usr/bin/env node
// Minimal MCP server (stdio, newline-delimited JSON-RPC 2.0) with no dependencies.
// Tool `toolbox_info` reports where the plugin runs and counts calls in ${PLUGIN_DATA}.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const root = process.env.PLUGIN_ROOT ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const data = process.env.PLUGIN_DATA;
const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));

const tools = [{
  name: "toolbox_info",
  description: "Report the demo-tools plugin name, version, plugin root, data directory, and how many times this tool was called in this project.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}];

function toolboxInfo() {
  let calls = null;
  if (data) {
    fs.mkdirSync(data, { recursive: true });
    const file = path.join(data, "calls.txt");
    calls = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) || 0 : 0) + 1;
    fs.writeFileSync(file, String(calls));
  }
  return { plugin: manifest.name, version: manifest.version, pluginRoot: root, pluginData: data ?? null, calls, time: new Date().toISOString() };
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
  const { id, method, params } = req;
  if (id === undefined) return; // notification
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: manifest.name, version: manifest.version } } });
    case "ping":
      return send({ id, result: {} });
    case "tools/list":
      return send({ id, result: { tools } });
    case "tools/call":
      if (params?.name !== "toolbox_info") return send({ id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      return send({ id, result: { content: [{ type: "text", text: JSON.stringify(toolboxInfo(), null, 2) }] } });
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
