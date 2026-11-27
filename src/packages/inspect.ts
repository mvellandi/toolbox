// What a folder is: a skill, an Agent Plugin, a harness plugin, or neither, with its problems.
// Pure functions over a folder in memory (the `Folder` that git sources, vendor snapshots and disk
// folders share), so that import, build, install and check all judge a folder the same way.
import { Result, Schema } from "effect"
import type { Folder } from "../acquisition/folder.ts"
import { frontmatter } from "../store/frontmatter.ts"
import type { AgentPluginManifest, HarnessManifest } from "./formats.ts"
import {
  AgentMcpConfig,
  AgentPluginManifest as ManifestSchema,
  HARNESS_MANIFESTS,
  HarnessManifest as HarnessSchema,
  isAgentPluginManifest,
  LICENSE_RE,
  MANIFEST_FIELDS,
  MARKETPLACE_RE,
  SKILL_DESCRIPTION_MAX,
  SkillFrontmatter
} from "./formats.ts"
import type { Problem } from "./problem.ts"
import { error, fromSchemaError, under, warning } from "./problem.ts"

export interface Skill {
  readonly _tag: "Skill"
  /** The folder name. */
  readonly name: string
  /** The folder, relative to the plugin (`skills/<name>`), or "" for a skill on its own. */
  readonly path: string
  readonly frontmatter: Readonly<Record<string, string>>
  readonly problems: ReadonlyArray<Problem>
}
export interface AgentPlugin {
  readonly _tag: "AgentPlugin"
  readonly manifest: AgentPluginManifest | undefined
  readonly skills: ReadonlyArray<Skill>
  /** Entries at the root other than plugin.json, such as `skills`, `scripts`, `LICENSE`, `mcp.json`. */
  readonly entries: ReadonlyArray<string>
  readonly mcpServers: ReadonlyArray<string>
  readonly problems: ReadonlyArray<Problem>
}
export interface HarnessPlugin {
  readonly _tag: "HarnessPlugin"
  /** The harnesses it has a manifest for, such as `Claude Code`. */
  readonly harnesses: ReadonlyArray<string>
  /** From the first manifest that tbx prefers (Claude Code, then Codex, ...). */
  readonly manifest: HarnessManifest
  readonly skills: ReadonlyArray<Skill>
  /** Root entries that travel with the skills: folders they link to, license and notice files. */
  readonly portable: ReadonlyArray<string>
  /** Root entries only a harness uses (manifests, commands, agents, hooks, ...). */
  readonly harnessOnly: ReadonlyArray<string>
  readonly problems: ReadonlyArray<Problem>
}
export interface PlainFolder {
  readonly _tag: "Folder"
  readonly problems: ReadonlyArray<Problem>
}
export type Package = Skill | AgentPlugin | HarnessPlugin | PlainFolder

const dec = new TextDecoder()
const join = (a: string, b: string) => (a ? `${a}/${b}` : b)
const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "")

/** The entries below `prefix`, with paths relative to it. */
export const subfolder = (folder: Folder, prefix: string): Folder =>
  folder.filter((e) => e.path.startsWith(`${prefix}/`)).map((e) => ({ ...e, path: e.path.slice(prefix.length + 1) }))

const textOf = (folder: Folder, p: string) => {
  const e = folder.find((x) => x.path === p && x.mode !== "link")
  return e ? dec.decode(e.data) : undefined
}
const jsonOf = (folder: Folder, p: string, problems: Array<Problem>, severity: Problem["severity"] = "error"): unknown => {
  const t = textOf(folder, p)
  if (t === undefined) return undefined
  try {
    return JSON.parse(t) as unknown
  } catch {
    problems.push({ severity, path: p, message: "not valid JSON" })
    return undefined
  }
}
const topLevel = (folder: Folder) => [...new Set(folder.map((e) => e.path.split("/")[0]!))].sort()

/** Symbolic links that point outside the folder. */
export const outsideLinks = (folder: Folder) =>
  folder.filter((e) => {
    if (e.mode !== "link") return false
    const target = dec.decode(e.data)
    if (target.startsWith("/")) return true
    const parts: Array<string> = []
    for (const seg of [...e.path.split("/").slice(0, -1), ...target.split("/")]) {
      if (seg === "..") {
        if (!parts.pop()) return true
      } else if (seg !== "." && seg !== "") parts.push(seg)
    }
    return false
  }).map((e) => e.path)

export interface SkillOptions {
  /** A frontmatter name other than the folder name: an error in a built plugin; upstream a warning (the build sets the name). */
  readonly nameMismatch: "error" | "warning"
}

/** A skill folder: `SKILL.md` with an Agent Skills frontmatter. */
export const inspectSkill = (folder: Folder, name: string, options: SkillOptions = { nameMismatch: "warning" }): Skill => {
  const problems: Array<Problem> = []
  const text = textOf(folder, "SKILL.md")
  let fm: Record<string, string> = {}
  if (text === undefined) problems.push(error("", "no SKILL.md"))
  else if (!/^---\r?\n[\s\S]*?\r?\n---/.test(text)) problems.push(error("SKILL.md", "no frontmatter (a `---` block with name and description)"))
  else {
    fm = frontmatter(text)
    const r = Schema.decodeUnknownResult(SkillFrontmatter, { errors: "all" })(fm)
    if (Result.isFailure(r)) problems.push(...fromSchemaError(r.failure, "SKILL.md"))
    if (fm.name !== undefined && name && fm.name !== name) {
      problems.push({ severity: options.nameMismatch, path: "SKILL.md", message: `name ${fm.name} differs from the folder name ${name}${options.nameMismatch === "warning" ? "; the build sets it to the folder name" : ""}` })
    }
    if (fm.name?.includes(".")) problems.push(warning("SKILL.md", `name ${fm.name}: Agent Skills names have no dots`))
    if ((fm.description?.length ?? 0) > SKILL_DESCRIPTION_MAX) {
      problems.push(warning("SKILL.md", `description: ${fm.description!.length} characters, more than the ${SKILL_DESCRIPTION_MAX} of the Agent Skills spec; replace it in the recipe (descriptions)`))
    }
  }
  for (const l of outsideLinks(folder)) problems.push(error(l, "link outside the skill folder"))
  return { _tag: "Skill", name, path: "", frontmatter: fm, problems }
}

/** Skill folders among paths: folders with a SKILL.md that are not inside another skill. */
const skillDirsOf = (paths: ReadonlyArray<string>) => {
  const dirs = [...new Set(paths.filter((p) => p === "SKILL.md" || p.endsWith("/SKILL.md")).map(dirname))].sort()
  return dirs.filter((d) => !dirs.some((o) => o !== d && (o === "" || d.startsWith(`${o}/`))))
}

/** Reads each skill folder; two skills with one name are an error (they would land in one folder). */
const readSkills = (folder: Folder, dirs: ReadonlyArray<string>, options: SkillOptions, problems: Array<Problem>) => {
  const skills: Array<Skill> = []
  for (const d of dirs) {
    const name = d.slice(d.lastIndexOf("/") + 1)
    const s = inspectSkill(subfolder(folder, d), name, options)
    const ps = under(d, s.problems)
    problems.push(...ps)
    if (skills.some((x) => x.name === name)) problems.push(error(d, `a second skill named ${name}`))
    skills.push({ ...s, path: d, problems: ps })
  }
  return skills
}

/** An Agent Plugin's skills: the folders in `skills/` (one level, as the spec says). */
const agentSkills = (folder: Folder, options: SkillOptions, problems: Array<Problem>) => {
  const dirs: Array<string> = []
  for (const d of [...new Set(folder.filter((e) => e.path.startsWith("skills/")).map((e) => e.path.split("/").slice(0, 2).join("/")))].sort()) {
    if (folder.some((e) => e.path === d)) problems.push(warning(d, "a file in skills/, not a skill folder"))
    else if (!folder.some((e) => e.path === `${d}/SKILL.md`)) problems.push(warning(d, "no SKILL.md: not a skill"))
    else dirs.push(d)
  }
  return readSkills(folder, dirs, options, problems)
}

/** A harness plugin's skills: the folders its manifests list, else every skill folder below `skills/`. */
const harnessSkillDirs = (folder: Folder, manifests: ReadonlyArray<HarnessManifest>, problems: Array<Problem>) => {
  const all = skillDirsOf(folder.map((e) => e.path))
  const listed = manifests.flatMap((m) => (m.skills === undefined ? [] : typeof m.skills === "string" ? [m.skills] : m.skills))
    .map((p) => p.replace(/^\.\//, "").replace(/\/+$/, ""))
  if (!listed.length) return all.filter((d) => d.startsWith("skills/"))
  const out = new Set<string>()
  for (const p of listed) {
    const hits = all.filter((d) => d === p || dirname(d) === p)
    if (!hits.length) problems.push(warning(p, "listed in a manifest's skills, but no skill is there"))
    for (const h of hits) out.add(h)
  }
  return [...out].sort()
}

const PLACEHOLDER_RE = /(?:\$\{?[A-Z_]*PLUGIN_ROOT\}?|<plugin-root>)\/([A-Za-z0-9._-]+)/g
const RELATIVE_RE = /(?<![\w./-])((?:\.\.\/)+)([A-Za-z0-9._-]+)/g

/** Root entries that the skills' Markdown files refer to: `../../references/x.md`, `${CLAUDE_PLUGIN_ROOT}/scripts/y`. */
export const linkedRootEntries = (folder: Folder, skillDirs: ReadonlyArray<string> = ["skills"]) => {
  const roots = new Set(topLevel(folder))
  const found = new Set<string>()
  for (const e of folder) {
    if (!skillDirs.some((d) => e.path.startsWith(`${d}/`)) || e.mode === "link" || !e.path.endsWith(".md")) continue
    const t = dec.decode(e.data)
    for (const m of t.matchAll(PLACEHOLDER_RE)) if (roots.has(m[1]!)) found.add(m[1]!)
    const depth = e.path.split("/").length - 1
    for (const m of t.matchAll(RELATIVE_RE)) {
      // From skills/<name>/[...]/file.md, as many `../` as the file is deep reach the root.
      if (m[1]!.length / 3 === depth && roots.has(m[2]!)) found.add(m[2]!)
    }
  }
  for (const d of skillDirs) found.delete(d.split("/")[0]!)
  return [...found].sort()
}

export interface InspectOptions {
  /** The folder's own name (a skill's name is its folder's). */
  readonly name?: string
  /** A built plugin: a skill's frontmatter name must equal its folder. */
  readonly built?: boolean
}

/** What a folder is. */
export const inspect = (folder: Folder, options: InspectOptions = {}): Package => {
  const problems: Array<Problem> = []
  const skillOptions: SkillOptions = { nameMismatch: options.built ? "error" : "warning" }
  const hasManifest = folder.some((e) => e.path === "plugin.json")
  const raw = hasManifest ? jsonOf(folder, "plugin.json", problems) : undefined
  if (hasManifest && (options.built || isAgentPluginManifest(raw))) {
    let manifest: AgentPluginManifest | undefined
    if (raw !== undefined) {
      const r = Schema.decodeUnknownResult(ManifestSchema, { errors: "all" })(raw)
      if (Result.isFailure(r)) problems.push(...fromSchemaError(r.failure, "plugin.json"))
      else manifest = r.success
      if (typeof raw === "object" && raw !== null) {
        for (const k of Object.keys(raw)) if (!MANIFEST_FIELDS.has(k)) problems.push(warning("plugin.json", `field ${k} is not in Agent Plugins 1.0 and is ignored`))
      }
    }
    const skills = agentSkills(folder, skillOptions, problems)
    let mcpServers: Array<string> = []
    const mcp = jsonOf(folder, "mcp.json", problems)
    if (mcp !== undefined) {
      const r = Schema.decodeUnknownResult(AgentMcpConfig, { errors: "all", onExcessProperty: "error" })(mcp)
      if (Result.isFailure(r)) problems.push(...fromSchemaError(r.failure, "mcp.json"))
      else mcpServers = Object.keys(r.success.mcpServers)
    }
    for (const l of outsideLinks(folder)) problems.push(error(l, "link outside the plugin"))
    return { _tag: "AgentPlugin", manifest, skills, entries: topLevel(folder).filter((t) => t !== "plugin.json"), mcpServers, problems: dedupe(problems) }
  }
  problems.length = 0

  const present = HARNESS_MANIFESTS.filter((m) => folder.some((e) => e.path === m.file))
  if (present.length) {
    const decoded: Array<HarnessManifest> = []
    for (const m of present) {
      const r = Schema.decodeUnknownResult(HarnessSchema)(jsonOf(folder, m.file, problems, "warning") ?? {})
      if (Result.isSuccess(r)) decoded.push(r.success)
      else problems.push(warning(m.file, "unreadable manifest"))
    }
    const manifest = decoded.find((m) => m.name || m.description) ?? {}
    const dirs = harnessSkillDirs(folder, decoded, problems)
    const skills = readSkills(folder, dirs, skillOptions, problems)
    if (!skills.length) problems.push(warning("", "no skills found: nothing portable to take"))
    const containers = new Set(dirs.map((d) => d.split("/")[0]!))
    const portable = [...new Set([...linkedRootEntries(folder, dirs), ...topLevel(folder).filter((t) => LICENSE_RE.test(t))])].sort()
    const harnessOnly = topLevel(folder).filter((t) => !containers.has(t) && !portable.includes(t))
    for (const l of outsideLinks(folder)) problems.push(error(l, "link outside the plugin"))
    return { _tag: "HarnessPlugin", harnesses: present.map((m) => m.harness), manifest, skills, portable, harnessOnly, problems: dedupe(problems) }
  }

  if (folder.some((e) => e.path === "SKILL.md")) return inspectSkill(folder, options.name ?? "", skillOptions)
  return { _tag: "Folder", problems: [] }
}

const dedupe = (ps: ReadonlyArray<Problem>) => {
  const seen = new Set<string>()
  return ps.filter((p) => {
    const k = `${p.severity}\0${p.path}\0${p.message}`
    return seen.has(k) ? false : (seen.add(k), true)
  })
}

export interface Discovered {
  /** Folders with a plugin manifest, by path ("" is the repository root), with the skills below their `skills/`. */
  readonly plugins: ReadonlyArray<{ readonly path: string; readonly manifests: ReadonlyArray<string>; readonly skills: ReadonlyArray<string> }>
  /** Skill folders outside every plugin's `skills/`. */
  readonly skills: ReadonlyArray<string>
  readonly marketplaces: ReadonlyArray<string>
}

/**
 * The packages in a source tree, from its file paths alone (no contents, so it works offline on a
 * blobless clone). Whether a `plugin.json` is an Agent Plugin's needs its contents: `inspect` says.
 */
export const discover = (paths: ReadonlyArray<string>): Discovered => {
  const roots = new Map<string, Array<string>>()
  for (const p of paths) {
    for (const m of HARNESS_MANIFESTS) {
      if (p !== m.file && !p.endsWith(`/${m.file}`)) continue
      const root = p === m.file ? "" : p.slice(0, -m.file.length - 1)
      // `.claude-plugin/plugin.json` also ends in `/plugin.json`: a root is never a dot folder.
      if (root.split("/").at(-1)!.startsWith(".")) continue
      roots.set(root, [...(roots.get(root) ?? []), m.harness])
    }
  }
  const owned = new Map<string, Array<string>>()
  const standalone: Array<string> = []
  const byDepth = [...roots.keys()].sort((a, b) => b.length - a.length)
  for (const d of skillDirsOf(paths)) {
    const root = byDepth.find((r) => d.startsWith(`${join(r, "skills")}/`))
    if (root === undefined) standalone.push(d)
    else owned.set(root, [...(owned.get(root) ?? []), d])
  }
  return {
    plugins: [...roots].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, manifests]) => ({ path, manifests, skills: owned.get(path) ?? [] })),
    skills: standalone,
    marketplaces: paths.filter((p) => MARKETPLACE_RE.test(p)).sort()
  }
}

/** The parts of a plugin imported whole: the root entries it takes (same path), then its skills (`skills/<name>`). */
export const pluginParts = (pkg: AgentPlugin | HarnessPlugin): Array<{ readonly path: string; readonly to: string }> => [
  ...(pkg._tag === "AgentPlugin" ? pkg.entries.filter((t) => t !== "skills") : pkg.portable).map((t) => ({ path: t, to: t })),
  ...pkg.skills.map((k) => ({ path: k.path, to: `skills/${k.name}` }))
]

/** A plugin's own description, from its manifest. */
export const pluginDescription = (pkg: AgentPlugin | HarnessPlugin) => pkg.manifest?.description
