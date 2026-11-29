// The adjustments a recipe makes to an upstream folder, as pure functions on text: skill
// renames, replaced descriptions, and links to sibling skills. A build depends on their exact
// bytes (recorded outputs), so change them only with a test.
import type { Placement } from "../store/recipe.ts"

export interface MarkdownContext {
  /** The plugin being built. */
  readonly plugin: string
  /** Upstream skill name (last path segment) to placement, for the source of the part. */
  readonly index: ReadonlyMap<string, Placement>
  /** The recipe's `names`: a replaced skill's name to the name that replaces it. */
  readonly names: Readonly<Record<string, string>>
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---/
// A relative link to a sibling skill folder: `../<name>/`.
const LINK_RE = /(?<![\w./-])\.\.\/([a-z0-9][a-z0-9-]*)\//g
// The description may go on over indented lines (`description: >-` and a block).
const DESC_RE = /^description:.*(?:\r?\n[ \t]+\S.*)*$/m

/** Sets `name:` in the frontmatter; undefined when the file has no frontmatter. */
export const setSkillName = (text: string, name: string): string | undefined => {
  const m = text.match(FRONTMATTER)
  if (!m) return undefined
  const old = m[0].match(/^name:[ \t]*(.*)$/m)?.[1]?.replace(/^["']|["']$/g, "")
  if (old === name) return text
  const fm = old === undefined ? m[0].replace(/^---\r?\n/, `---\nname: ${name}\n`) : m[0].replace(/^name:.*$/m, `name: ${name}`)
  return fm + text.slice(m[0].length)
}

/** Replaces the frontmatter description (as a JSON string); unchanged when there is none. */
export const setDescription = (text: string, description: string): string => {
  const m = text.match(FRONTMATTER)
  if (!m || !DESC_RE.test(m[0])) return text
  const line = `description: ${JSON.stringify(description)}`
  return m[0].replace(DESC_RE, () => line) + text.slice(m[0].length)
}

/**
 * Rewrites, in one Markdown file: links to sibling skills of the same source (to where they
 * live in the collection), backticked names of renamed skills, and backticked or bold names
 * listed in `names`.
 */
export const adjustMarkdown = (text: string, ctx: MarkdownContext): string => {
  let out = text.replace(LINK_RE, (m, name: string) => {
    const at = ctx.index.get(name)
    if (!at) return m
    return at.plugin === ctx.plugin ? `../${at.local}/` : `../../../${at.plugin}/skills/${at.local}/`
  })
  for (const [up, at] of ctx.index) if (up !== at.local) out = out.replaceAll(`\`${up}\``, () => `\`${at.local}\``)
  for (const [from, to] of Object.entries(ctx.names)) {
    for (const mark of ["`", "**"]) out = out.replaceAll(`${mark}${from}${mark}`, () => `${mark}${to}${mark}`)
  }
  return out
}

// Links between skills as a build leaves them: `../<skill>/` (same plugin) and
// `../../../<plugin>/skills/<skill>/` (another plugin).
const BUILT_LINK_RE = /(?<![\w./-])\.\.\/(?:\.\.\/\.\.\/([a-z0-9][a-z0-9-]*)\/skills\/)?([a-z0-9][a-z0-9-]*)\//g

/** The skills a built Markdown file links to, as [plugin, skill]; `plugin` is this one when the link stays inside it. */
export const builtLinks = (text: string, plugin: string): Array<readonly [string, string]> =>
  [...text.matchAll(BUILT_LINK_RE)].map((m) => [m[1] ?? plugin, m[2]!] as const)
