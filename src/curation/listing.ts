// What a source repository holds, as `tbx source fetch` and `tbx import <url>` list it.
import { discover } from "../packages/inspect.ts"

/** Lines listing the plugins and skills found in a source's files, marking what is imported already. */
export const sourceListing = (o: {
  readonly label: string
  readonly head: string
  readonly files: ReadonlyArray<string>
  /** Upstream path to where it is imported (`<plugin>/<to>`). */
  readonly imported?: ReadonlyMap<string, string>
  /** Upstream plugin folder to the plugin that follows it. */
  readonly followed?: ReadonlyMap<string, string>
  /** How to import from it: `tbx import <this> <path> ...`. */
  readonly importAs: string
}): Array<string> => {
  const out: Array<string> = []
  const found = discover(o.files)
  const line = (indent: string, k: string) => `${indent}${k}${o.imported?.has(k) ? `\t(imported: ${o.imported.get(k)})` : ""}`
  const plugins = found.plugins.filter((p) => p.skills.length)
  const inPlugins = plugins.reduce((n, p) => n + p.skills.length, 0)
  const extra = found.marketplaces.length ? `; ${found.marketplaces.length} marketplace file(s), not followed` : ""
  if (!plugins.length) {
    out.push(`${o.label} at ${o.head.slice(0, 7)}: ${found.skills.length} skills${extra}`)
    for (const k of found.skills) out.push(line("  ", k))
  } else {
    out.push(`${o.label} at ${o.head.slice(0, 7)}: ${plugins.length} plugin(s) with ${inPlugins} skills, ${found.skills.length} skills on their own${extra}`)
    for (const p of plugins) {
      const f = o.followed?.get(p.path)
      out.push(`  plugin ${p.path || "(repository root)"}\t${p.manifests.join(", ")}\t${p.skills.length} skills${f ? `\t(imported whole: ${f})` : ""}`)
      for (const k of p.skills) out.push(line("    ", k))
    }
    if (found.skills.length) out.push("  on their own:")
    for (const k of found.skills) out.push(line("    ", k))
  }
  const empty = found.plugins.length - plugins.length
  if (empty) out.push(`  (${empty} plugin folder(s) without skills, such as test fixtures, not listed)`)
  if (plugins.length || found.skills.length) out.push(`Import a skill by its path${plugins.length ? ", or a plugin whole by its folder" : ""}: \`tbx import ${o.importAs} <path>... [--into <plugin>]\`.`)
  return out
}
