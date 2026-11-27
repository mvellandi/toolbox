// The frontmatter of a SKILL.md: plain `key: value` lines, where a value may go on over
// indented lines (a block scalar `>-` or `|`, or a plain multi-line scalar). `|` keeps line
// breaks; the others fold them into spaces. Same rules as the legacy CLI.
export const frontmatter = (text: string): Record<string, string> => {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return {}
  const fields: Record<string, string> = {}
  const lines = m[1]!.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i]!.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    const more: Array<string> = []
    while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) more.push(lines[++i]!.trim())
    const block = kv[2]!.match(/^([>|])[-+]?$/)
    const value = block ? more.join(block[1] === "|" ? "\n" : " ") : [kv[2]!, ...more].filter(Boolean).join(" ")
    fields[kv[1]!] = value.replace(/^["']|["']$/g, "")
  }
  return fields
}
