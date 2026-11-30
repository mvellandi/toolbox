// What a reviewer reads (docs/design/model-review.md, stage 1): one item per changed part, with
// the upstream diff fenced as untrusted, the facts tbx computes without a model, and what was
// left out. Pure: upgrade builds the items, every reviewer (command, pi, a model provider) gets
// the same ones, and the eval runs them in-process.
import type { Access } from "../store/schema.ts"

/** The longest diff a reviewer is shown; an item with a longer one is held, never cut. */
export const MAX_REVIEW_DIFF = 60_000

export interface ReviewItem {
  /** The item's id: what the reviewer answers with, and what upgrade prints. */
  readonly id: string
  /** The access of the source it comes from: where its packet may go. */
  readonly access: Access
  /** What tbx says about the item (trusted). */
  readonly context: ReadonlyArray<string>
  /** Upstream text (untrusted), one diff per block. */
  readonly blocks: ReadonlyArray<{ readonly title: string; readonly text: string }>
  /** The owner's own text the change concerns, such as a replaced description (trusted). */
  readonly owner: ReadonlyArray<string>
  /** Facts computed from the diffs; the names in them come from upstream. */
  readonly facts: ReadonlyArray<string>
  /** Changed content the reviewer would not see: such an item is held before any reviewer. */
  readonly omitted: ReadonlyArray<string>
  /**
   * What only the owner can settle, so the item is held before any reviewer too: a changed license
   * file (the catalog entry records the source's license, and a model cannot update it).
   */
  readonly ownerOnly: ReadonlyArray<string>
  /**
   * Why the escalation model must decide, whatever the first one says: anything but Markdown
   * changed (code, executables, licenses), a new host, or a SKILL.md frontmatter field.
   */
  readonly escalate: ReadonlyArray<string>
}

/** One item from its diffs: decides what is omitted and computes the facts. */
export const reviewItem = (options: {
  readonly id: string
  readonly access: Access
  readonly context: ReadonlyArray<string>
  readonly diffs: ReadonlyArray<{ readonly title: string; readonly text: string }>
  readonly owner?: ReadonlyArray<string>
  /** Why no diff can be shown at all (for example: the imported version left the cache). */
  readonly noDiff?: string | undefined
}): ReviewItem => {
  const omitted: Array<string> = options.noDiff ? [`no diff: ${options.noDiff}`] : []
  const blocks: Array<{ title: string; text: string }> = []
  for (const d of options.diffs) {
    const text = d.text.trimEnd()
    if (text.length > MAX_REVIEW_DIFF) omitted.push(`${d.title}: over ${MAX_REVIEW_DIFF} characters`)
    else if (/^Binary files .* differ$/m.test(text)) omitted.push(`${d.title}: a binary file`)
    else if (text) blocks.push({ title: d.title, text })
  }
  const signals = diffSignals(options.diffs.map((d) => d.text).join("\n"))
  const escalate = [
    ...(signals.code.length ? ["code changed"] : []),
    ...(signals.exec.length ? ["an executable file"] : []),
    ...(signals.license.length ? ["a license file changed"] : []),
    ...(signals.hosts.length ? ["a new host"] : []),
    ...(signals.fields.length ? ["SKILL.md frontmatter changed"] : [])
  ]
  const ownerOnly = signals.license.length ? [`license changed (${signals.license.join(", ")}): update the catalog entry's license`] : []
  return { id: options.id, access: options.access, context: options.context, blocks, owner: options.owner ?? [], facts: factLines(signals), omitted, ownerOnly, escalate }
}

const MARKDOWN = /\.(md|mdx|markdown|txt)$/i
const LICENSE = /(^|\/)(LICEN[CS]E|COPYING|NOTICE)[^/]*$/i
/** Shortens a name from upstream for a fact line. */
const name = (s: string) => (s.length > 120 ? `${s.slice(0, 117)}...` : s)

/** What a diff touches, by kind. */
export interface DiffSignals {
  readonly added: ReadonlyArray<string>
  readonly removed: ReadonlyArray<string>
  readonly changed: ReadonlyArray<string>
  /** Files added or changed that are neither Markdown nor license files. */
  readonly code: ReadonlyArray<string>
  readonly exec: ReadonlyArray<string>
  readonly license: ReadonlyArray<string>
  /** Hosts in added lines that no removed line had. */
  readonly hosts: ReadonlyArray<string>
  /** Frontmatter fields changed in a `SKILL.md`. */
  readonly fields: ReadonlyArray<string>
}

/**
 * What a unified git diff touches, so that a model need not find it: files added, removed and
 * changed, code apart from Markdown, executable files, license files, new hosts, and frontmatter
 * fields changed in a `SKILL.md`.
 */
export const diffSignals = (diff: string): DiffSignals => {
  const added: Array<string> = [], removed: Array<string> = [], changed: Array<string> = [], exec: Array<string> = []
  const plusHosts = new Set<string>(), minusHosts = new Set<string>(), fields = new Set<string>()
  // The frontmatter of a SKILL.md, per side of the diff: each field's lines, compared when the file ends.
  // Seen only in a hunk from the top of the file (a long frontmatter changed far down is missed).
  type Side = { fences: number; key: string; values: Map<string, string> }
  const side = (): Side => ({ fences: 0, key: "frontmatter", values: new Map() })
  let before = side(), after = side()
  const flush = () => {
    for (const k of new Set([...before.values.keys(), ...after.values.keys()])) if (before.values.get(k) !== after.values.get(k)) fields.add(k)
    before = side()
    after = side()
  }
  let file = "", inHeader = false, hunkFromTop = false
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
    if (header) {
      flush()
      file = header[2]!
      changed.push(file)
      inHeader = true
      continue
    }
    if (line.startsWith("new file mode")) {
      changed.pop()
      added.push(file)
      if (line.endsWith("755")) exec.push(file)
      continue
    }
    if (line.startsWith("deleted file mode")) {
      changed.pop()
      removed.push(file)
      continue
    }
    if (line.startsWith("new mode ") && line.endsWith("755")) exec.push(file)
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) {
      inHeader = false
      hunkFromTop = hunk[1] === "1" || hunk[2] === "1"
      continue
    }
    if (inHeader) continue
    const sign = line[0], body = line.slice(1)
    if (sign === "+" || sign === "-") {
      for (const m of body.matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) (sign === "+" ? plusHosts : minusHosts).add(m[1]!.toLowerCase())
    }
    // A SKILL.md hunk from the top: the lines between the frontmatter's fences, on each side.
    if (hunkFromTop && /(^|\/)SKILL\.md$/.test(file) && (sign === "+" || sign === "-" || sign === " ")) {
      for (const st of sign === " " ? [before, after] : sign === "-" ? [before] : [after]) {
        if (body.trim() === "---") st.fences++
        else if (st.fences === 1) {
          const key = /^([A-Za-z][\w-]*):/.exec(body)
          if (key) st.key = key[1]!
          st.values.set(st.key, `${st.values.get(st.key) ?? ""}\n${body}`)
        }
      }
    }
  }
  flush()
  return {
    added,
    removed,
    changed,
    code: [...added, ...changed].filter((f) => !MARKDOWN.test(f) && !LICENSE.test(f)),
    exec,
    license: [...added, ...removed, ...changed].filter((f) => LICENSE.test(f)),
    hosts: [...plusHosts].filter((h) => !minusHosts.has(h)),
    fields: [...fields]
  }
}

const factLines = (s: DiffSignals): ReadonlyArray<string> => {
  const facts: Array<string> = []
  const list = (label: string, xs: ReadonlyArray<string>) => xs.length && facts.push(`${label}: ${xs.map(name).join(", ")}`)
  list("files added", s.added)
  list("files removed", s.removed)
  list("files changed", s.changed)
  list("code files added or changed (not Markdown)", s.code)
  list("executable files", s.exec)
  list("license or notice files", s.license)
  list("hosts in added lines", s.hosts)
  list("SKILL.md frontmatter fields changed", s.fields)
  return facts
}

/** The facts of a diff, as the reviewer reads them. */
export const diffFacts = (diff: string): ReadonlyArray<string> => factLines(diffSignals(diff))

/** A proposed text shares this many words in a row with upstream: it copies, so it is refused. */
export const COPIED_WORDS = 8
const LIMITS = { description: 400, short: 120 } as const

/**
 * Why a reviewer's proposed description or short cannot go into the recipe, if it cannot: more
 * than one line, too long, packet markers, or words copied from upstream (a premium vendor's
 * text must never reach a collection, and upstream text is not the owner's words).
 */
export const proposalProblem = (text: string, kind: "description" | "short", item: ReviewItem): string | undefined => {
  if (/[\r\n]/.test(text)) return "more than one line"
  if (text.length > LIMITS[kind]) return `over ${LIMITS[kind]} characters`
  if (/<<<|>>>|UNTRUSTED/.test(text)) return "it contains the packet's markers"
  const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []
  const upstream = ` ${words(item.blocks.map((b) => b.text).join("\n")).join(" ")} `
  const mine = words(text)
  for (let i = 0; i + COPIED_WORDS <= mine.length; i++) {
    if (upstream.includes(` ${mine.slice(i, i + COPIED_WORDS).join(" ")} `)) return `${COPIED_WORDS} or more words in a row copied from upstream`
  }
  return undefined
}

const fence = (text: string) => ["<<<UNTRUSTED", text, "UNTRUSTED>>>"]

/** One item as the reviewer reads it. */
export const renderItem = (i: ReviewItem): string =>
  [
    `## Item ${i.id}`,
    ...i.context,
    "",
    ...(i.facts.length ? ["### Facts tbx computed (the names in them come from upstream)", ...fence(i.facts.map((f) => `- ${f}`).join("\n")), ""] : []),
    ...i.blocks.flatMap((b) => [`### ${b.title}`, ...fence(b.text), ""]),
    ...i.owner
  ].join("\n")

/** The packet a command reviewer reads: every item. */
export const renderPacket = (items: ReadonlyArray<ReviewItem>): string => ["# Upstream changes to review", "", ...items.map(renderItem)].join("\n")

/** Where a reviewer sends its packets: a local command, pi (a remote model) or a provider. */
export type Destination = "command" | "pi" | "openrouter"

/** Destinations the owner allowed beyond the defaults, per access (config `review.send`). */
export interface SendRules {
  readonly premium?: ReadonlyArray<string> | undefined
  readonly private?: ReadonlyArray<string> | undefined
}

/**
 * Whether an item of this access may go to this destination. Public: anywhere. Premium: a local
 * command, or a destination the owner named. Private: only a destination the owner named.
 */
export const mayReceive = (access: Access, destination: Destination, send: SendRules | undefined): boolean =>
  access === "public" ||
  (access === "premium" && destination === "command") ||
  (access === "premium" ? send?.premium ?? [] : send?.private ?? []).includes(destination)
