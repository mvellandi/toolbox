// Pure views of a project's state, as text and as JSON.
import { Option } from "effect"
import { toolboxList } from "./pin.ts"
import type { ProjectFiles } from "./project-files.ts"
import type { PerHarness, Receipt } from "./receipt.ts"
import { emptyHarness } from "./receipt.ts"

import { serverId } from "../store/store.ts"

const HARNESSES = ["claude", "codex", "kimi"] as const
const activeHarnesses = (mcp: PerHarness, skipped: ReadonlyArray<string>, id: string) =>
  HARNESSES.filter((h) => mcp[h].includes(id) && !skipped.some((x) => x.startsWith(`${h} ${id}:`)))

const sameToolboxes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  const sa = [...a].sort(), sb = [...b].sort()
  return sa.length === sb.length && sa.every((x, i) => x === sb[i])
}

/** The project's state as data, for agents (the `toolbox` agent skill) and scripts. */
export const statusData = (files: ProjectFiles) => receiptData(files, Option.getOrElse(files.receipt, () => EMPTY))

export const statusLines = (files: ProjectFiles) => receiptLines(Option.getOrElse(files.receipt, () => EMPTY))

const EMPTY: Receipt = { format: 1, installedAt: "", toolboxes: [], plugins: [], servers: {}, owned: { paths: [], createdFiles: [], createdDirs: [], mcp: { plugins: emptyHarness, project: emptyHarness } }, skipped: [] }

const receiptData = ({ project, pin }: ProjectFiles, r: Receipt) => {
  const p = Option.getOrNull(pin)
  return {
    project,
    pin: p ? { toolboxes: toolboxList(p), mcp: p.mcp ?? [] } : null,
    installed: r.toolboxes.length || r.plugins.length
      ? { toolboxes: r.toolboxes, installedAt: r.installedAt, plugins: r.plugins.map((x) => ({ name: x.name, version: x.version, skills: x.skills, mcpServers: x.servers })) }
      : null,
    projectServers: Object.entries(r.servers).map(([id, s]) => ({ id, pending: s.pending ?? null })),
    leftOut: r.leftOut ?? [],
    notInstalled: r.notInstalled ?? [],
    needsReview: r.needsReview ?? [],
    matchesPin: sameToolboxes(toolboxList(p), r.toolboxes)
  }
}

const receiptLines = (r: Receipt): Array<string> => {
  const out: Array<string> = []
  if (!r.toolboxes.length) out.push("No toolbox is active.")
  else {
    out.push(`${r.toolboxes.length > 1 ? "Toolboxes" : "Toolbox"}: ${r.toolboxes.join(" + ")} (installed ${r.installedAt})`)
    for (const p of r.plugins) {
      out.push(`  plugin ${p.name}@${p.version}`)
      for (const s of p.skills) out.push(`    skill      ${s}`)
      for (const s of p.servers) out.push(`    MCP server ${s} (as ${serverId(p.name, s)})`)
    }
    const bySource = new Map<string, NonNullable<Receipt["leftOut"]>>()
    for (const l of r.leftOut ?? []) bySource.set(l.source, [...(bySource.get(l.source) ?? []), l])
    for (const [source, parts] of bySource) out.push(`  left out: ${parts.length} ${parts[0]!.access} part${parts.length === 1 ? "" : "s"} from ${source} (${parts[0]!.reason}): ${parts.map((p) => `${p.plugin}/${p.to}`).join(", ")}`)
    for (const n of r.notInstalled ?? []) out.push(`  not installed: plugin ${n.plugin} (${n.reason})`)
    const projectIds = Object.keys(r.servers)
    for (const s of r.skipped.filter((x) => !projectIds.some((id) => x.split(" ")[1]?.startsWith(`${id}:`)))) out.push(`  not written: ${s}`)
  }
  if (Object.keys(r.servers).length) {
    out.push("Project MCP servers:")
    for (const [id, s] of Object.entries(r.servers)) out.push(`  ${id}\t${s.pending ? `pending: set ${s.pending.join(", ")}, then \`tbx sync\`` : activeHarnesses(r.owned.mcp.project, r.skipped, id).join(", ")}`)
    for (const s of r.skipped.filter((x) => Object.keys(r.servers).some((id) => x.split(" ")[1]?.startsWith(`${id}:`)))) out.push(`  not written: ${s}`)
  }
  for (const n of r.needsReview ?? []) out.push(`  needs review: MCP server ${n.server} (${n.summary}); \`tbx mcp approve ${n.server}\``)
  return out
}
