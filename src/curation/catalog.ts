// CATALOG.md: the owner's review ledger. Markdown stays the format (decision of 2026-11-27);
// the CLI reads a few fields with fixed patterns, as the legacy CLI does.

export interface CatalogEntry {
  readonly category: string | null
  readonly title: string
  readonly overlap?: true
  readonly lines: ReadonlyArray<string>
  readonly text: string
  readonly id: string | undefined
  readonly kind: string | undefined
  readonly verdict: string | undefined
  readonly summary: string | undefined
}

/** `### ` entries with their `## ` category, and the bullets of the Overlaps section. */
export const catalogEntries = (markdown: string): Array<CatalogEntry> => {
  const raw: Array<{ category: string | null; title: string; lines: Array<string>; overlap?: true }> = []
  let category: string | null = null
  let cur: (typeof raw)[number] | null = null
  for (const line of markdown.split("\n")) {
    const h2 = line.match(/^## (.+)/), h3 = line.match(/^### (.+)/)
    if (h2) { category = h2[1]!; cur = null; continue }
    if (h3) { cur = { category, title: h3[1]!, lines: [line] }; raw.push(cur); continue }
    if (category === "Overlaps" && line.startsWith("- **")) {
      raw.push({ category, title: line.match(/^- \*\*(.+?):\*\*/)?.[1] ?? "overlap", lines: [line], overlap: true })
      continue
    }
    if (cur) cur.lines.push(line)
  }
  return raw.map((e) => {
    const text = e.lines.join("\n").trim()
    const f = (k: string) => text.match(new RegExp(`^- \\*\\*${k}:\\*\\* (.+)$`, "m"))?.[1]
    return { ...e, text, id: f("id")?.replace(/`/g, ""), kind: f("kind"), verdict: f("verdict"), summary: f("summary") }
  })
}

export interface CatalogFacts {
  readonly verdict: string | undefined
  readonly install: string | undefined
  readonly license: string | undefined
  /** The first "commit `<sha>`" or "snapshot `<sha>`" of the reviewed line. */
  readonly reviewedCommit: string | undefined
  /** A source inside a larger repository names its folder in the url (GitHub .../tree/<branch>/<path>). */
  readonly scope?: string
}

/** The fields of one source's entry that commands act on; undefined when there is no entry. */
export const catalogFacts = (markdown: string, id: string): CatalogFacts | undefined => {
  const entry = markdown.split(/^### /m).find((e) => e.includes(`- **id:** \`${id}\``))
  if (!entry) return undefined
  const field = (k: string) => entry.match(new RegExp(`^- \\*\\*${k}:\\*\\* (\\S+)`, "m"))?.[1]
  const reviewed = entry.match(/^- \*\*reviewed:\*\* (.*)$/m)?.[1] ?? ""
  const scope = field("url")?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/tree\/[^/]+\/(.+?)\/?$/)?.[1]
  return {
    verdict: field("verdict"),
    install: field("install"),
    license: field("license"),
    reviewedCommit: reviewed.match(/(?:commit|snapshot) `([0-9a-f]{7,40})`/)?.[1],
    ...(scope && { scope })
  }
}
