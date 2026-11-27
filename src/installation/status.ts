// Pure views of a project's state. Text and JSON match the legacy CLI's `status`.
import { Option } from "effect"
import type { Generated } from "./legacy.ts"
import { toolboxList } from "./legacy.ts"
import type { ProjectFiles } from "./project-files.ts"

/** MCP server names are namespaced as <plugin>-<server>. */
export const serverId = (plugin: string, server: string) => `${plugin}-${server}`.replace(/[^A-Za-z0-9_-]/g, "-")

const HARNESSES = ["claude", "codex", "kimi"] as const
const activeHarnesses = (g: Generated, id: string) =>
  HARNESSES.filter((h) => g.mcp[h].includes(id) && !(g.skipped ?? []).some((x) => x.startsWith(`${h} ${id}:`)))

const sameToolboxes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => {
  const sa = [...a].sort(), sb = [...b].sort()
  return sa.length === sb.length && sa.every((x, i) => x === sb[i])
}

/** The project's state as data, for agents (the `toolbox` agent skill) and scripts. */
export const statusData = ({ project, pin, lock, mcpLock }: ProjectFiles) => {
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

export const statusLines = ({ lock, mcpLock }: ProjectFiles): Array<string> => {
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
      out.push(`  ${id}\t${pending ? `pending: set ${pending.join(", ")}, then \`toolbox sync\`` : activeHarnesses(m.generated, id).join(", ")}`)
    }
    for (const s of m.generated.skipped ?? []) out.push(`  not written: ${s}`)
  }
  return out
}
