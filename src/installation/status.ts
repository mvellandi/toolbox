// Pure views of a project's state. Text and JSON match the legacy CLI's `status`.
import { Option } from "effect"
import type { Generated } from "./legacy.ts"
import { toolboxList } from "./legacy.ts"
import type { ProjectFiles } from "./project-files.ts"
import type { Receipt } from "./receipt.ts"

import { serverId } from "../store/store.ts"

const HARNESSES = ["claude", "codex", "kimi"] as const
const activeHarnesses = (g: Generated, id: string) =>
  HARNESSES.filter((h) => g.mcp[h].includes(id) && !(g.skipped ?? []).some((x) => x.startsWith(`${h} ${id}:`)))

const sameToolboxes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  const sa = [...a].sort(), sb = [...b].sort()
  return sa.length === sb.length && sa.every((x, i) => x === sb[i])
}

/** The project's state as data, for agents (the `toolbox` agent skill) and scripts. */
export const statusData = (files: ProjectFiles) => (Option.isSome(files.receipt) ? receiptData(files, files.receipt.value) : legacyData(files))

export const statusLines = (files: ProjectFiles) => (Option.isSome(files.receipt) ? receiptLines(files.receipt.value) : legacyLines(files))

const receiptData = ({ project, pin }: ProjectFiles, r: Receipt) => {
  const p = Option.getOrNull(pin)
  return {
    project,
    pin: p ? { toolboxes: toolboxList(p), mcp: p.mcp ?? [] } : null,
    installed: r.toolboxes.length || r.plugins.length
      ? { toolboxes: r.toolboxes, installedAt: r.installedAt, plugins: r.plugins.map((x) => ({ name: x.name, version: x.version, skills: x.skills, mcpServers: x.servers })) }
      : null,
    projectServers: Object.entries(r.servers).map(([id, s]) => ({ id, pending: s.pending ?? null })),
    matchesPin: sameToolboxes(toolboxList(p), r.toolboxes)
  }
}

const receiptLines = (r: Receipt): Array<string> => {
  const out: Array<string> = []
  const g = { mcp: r.owned.mcp.project, skipped: r.skipped } as unknown as Generated
  if (!r.toolboxes.length) out.push("No toolbox is active.")
  else {
    out.push(`${r.toolboxes.length > 1 ? "Toolboxes" : "Toolbox"}: ${r.toolboxes.join(" + ")} (installed ${r.installedAt})`)
    for (const p of r.plugins) {
      out.push(`  plugin ${p.name}@${p.version}`)
      for (const s of p.skills) out.push(`    skill      ${s}`)
      for (const s of p.servers) out.push(`    MCP server ${s} (as ${serverId(p.name, s)})`)
    }
    const projectIds = Object.keys(r.servers)
    for (const s of r.skipped.filter((x) => !projectIds.some((id) => x.split(" ")[1]?.startsWith(`${id}:`)))) out.push(`  not written: ${s}`)
  }
  if (Object.keys(r.servers).length) {
    out.push("Project MCP servers:")
    for (const [id, s] of Object.entries(r.servers)) out.push(`  ${id}\t${s.pending ? `pending: set ${s.pending.join(", ")}, then \`tbx sync\`` : activeHarnesses(g, id).join(", ")}`)
    for (const s of r.skipped.filter((x) => Object.keys(r.servers).some((id) => x.split(" ")[1]?.startsWith(`${id}:`)))) out.push(`  not written: ${s}`)
  }
  return out
}

const legacyData = ({ project, pin, lock, mcpLock }: ProjectFiles) => {
  const p = Option.getOrNull(pin), l = Option.getOrNull(lock), m = Option.getOrNull(mcpLock)
  const installed = toolboxList(l)
  return {
    project,
    pin: p ? { toolboxes: toolboxList(p), mcp: p.mcp ?? [] } : null,
    installed: l
      ? {
        toolboxes: installed,
        installedAt: l.installedAt,
        plugins: l.plugins.map((x) => ({ name: x.name, version: x.version, skills: x.skills, mcpServers: x.mcpServers }))
      }
      : null,
    projectServers: m ? Object.keys(m.servers).map((id) => ({ id, pending: m.pending[id] ?? null })) : [],
    matchesPin: sameToolboxes(toolboxList(p), installed)
  }
}

const legacyLines = ({ lock, mcpLock }: ProjectFiles): Array<string> => {
  const out: Array<string> = []
  if (Option.isNone(lock)) out.push("No toolbox is active.")
  else {
    const l = lock.value
    const names = toolboxList(l)
    out.push(`${names.length > 1 ? "Toolboxes" : "Toolbox"}: ${names.join(" + ")} (installed ${l.installedAt})`)
    for (const p of l.plugins) {
      out.push(`  plugin ${p.name}@${p.version}`)
      for (const s of p.skills) out.push(`    skill      ${s}`)
      for (const s of p.mcpServers) out.push(`    MCP server ${s} (as ${serverId(p.name, s)})`)
    }
    for (const s of l.generated.skipped ?? []) out.push(`  not written: ${s}`)
  }
  if (Option.isSome(mcpLock)) {
    const m = mcpLock.value
    out.push("Project MCP servers:")
    for (const id of Object.keys(m.servers)) {
      const pending = m.pending[id]
      out.push(`  ${id}\t${pending ? `pending: set ${pending.join(", ")}, then \`tbx sync\`` : activeHarnesses(m.generated, id).join(", ")}`)
    }
    for (const s of m.generated.skipped ?? []) out.push(`  not written: ${s}`)
  }
  return out
}
