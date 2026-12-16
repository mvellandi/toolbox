import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import type { Receipt } from "../../src/installation/receipt.ts"
import { git, PLUGIN_SCHEMA, write } from "./fixtures.ts"
import { approvedEntry, inputOf, storeFiles, tbx, wordsmith, wordsmithInputs } from "./helpers.ts"
import type { Result } from "./helpers.ts"

const skill = (name: string, description: string, body = "") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`

export const collectionId = "c-curation"
export const reviewPath = "toolboxes/review.json"
export const reviewDefinition = {
  name: "review",
  plugins: [{ plugin: "words", only: ["skills/edit"] }, { plugin: "shapes", only: ["skills/circle"] }]
} as const

/** An isolated collection and Git project. Only source caches are seeded, so installs start cold. */
export function curationFixture(root: string) {
  const collection = path.join(root, "collection"), project = path.join(root, "project"), home = path.join(root, "home")
  const env = {
    HOME: home,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "state"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    NO_COLOR: "1"
  }
  const { up, commit } = wordsmith(root)
  const geometry = path.join(root, "geometry")
  git(root, ["init", "-q", "-b", "main", geometry])
  write(geometry, {
    "skills/circle/SKILL.md": skill("circle", "Draw circles."),
    "skills/square/SKILL.md": skill("square", "Draw squares."),
    "skills/outline/SKILL.md": skill("outline", "Outline a sketch.", "See [fill](../fill/SKILL.md).\n"),
    "skills/fill/SKILL.md": skill("fill", "Fill a sketch.", "See [outline](../outline/SKILL.md).\n")
  })
  git(geometry, ["add", "-A"])
  git(geometry, ["-c", "commit.gpgsign=false", "commit", "-qm", "Geometry skills"])
  const geometryRevision = git(geometry, ["rev-parse", "HEAD"])

  const base = storeFiles(`file://${up}`, commit, wordsmithInputs(up, commit))
  const files = Object.fromEntries(Object.entries(base).filter(([file]) => !file.startsWith("plugins/shapes/")))
  const part = (name: string, source = "geometry", revision = geometryRevision, to = name) =>
    ({ source, revision, path: `skills/${name}`, to: `skills/${to}` })
  const plugin = (name: string) => ({ $schema: PLUGIN_SCHEMA, name, version: "0.1.0" })
  write(collection, {
    ...files,
    "toolbox-collection.json": { format: 1, id: collectionId, name: "Curation fixture" },
    "toolboxes/design.json": { name: "design", plugins: ["words", "shapes"] },
    "toolboxes/supplement.json": { name: "supplement", plugins: ["linked", "extras", "geometry-server"] },
    "plugins/shapes/plugin.json": plugin("shapes"),
    "plugins/shapes/recipe.json": { parts: [part("circle"), part("square")] },
    "plugins/linked/plugin.json": plugin("linked"),
    "plugins/linked/recipe.json": { parts: [part("outline"), part("fill")] },
    "plugins/extras/plugin.json": plugin("extras"),
    "plugins/extras/recipe.json": { parts: [part("square", "geometry", geometryRevision, "grid"), part("speak", "private-notes", commit, "notes")] },
    "plugins/geometry-server/plugin.json": plugin("geometry-server"),
    "plugins/geometry-server/skills/measure/SKILL.md": skill("measure", "Measure a sketch."),
    "plugins/geometry-server/mcp.json": base["plugins/shapes/mcp.json"],
    "catalog/geometry/entry.json": approvedEntry("geometry", `file://${geometry}`, geometryRevision,
      Object.fromEntries(["circle", "square", "outline", "fill"].map((name) => {
        const file = `skills/${name}`
        return [file, inputOf(geometry, geometryRevision, file)]
      }))),
    "catalog/private-notes/entry.json": approvedEntry("private-notes", `file://${up}`, commit,
      { "skills/speak": inputOf(up, commit, "skills/speak") }, { access: "private" })
  })
  const duplicate = path.join(root, "duplicate")
  write(duplicate, {
    "toolbox-collection.json": { format: 1, id: "c-other", name: "Second collection" },
    "plugins/shapes/plugin.json": plugin("shapes"),
    "plugins/shapes/skills/triangle/SKILL.md": skill("triangle", "Draw triangles.")
  })

  fs.mkdirSync(project)
  git(project, ["init", "-q"])
  write(project, { "README.md": "# Review project\n", "AGENTS.md": "# Agents\n\nProject instructions.\n" })
  fs.chmodSync(path.join(project, "README.md"), 0o640)
  fs.symlinkSync("README.md", path.join(project, "readme-link"))
  const sourceCache = path.join(home, ".cache/toolbox-sources")
  fs.mkdirSync(sourceCache, { recursive: true })
  for (const [id, source] of [["wordsmith", up], ["geometry", geometry]] as const) {
    git(root, ["clone", "-q", "--bare", `file://${source}`, path.join(sourceCache, `${id}.git`)])
  }

  const run = (args: Array<string>, executable?: string) => tbx([...args, "--store", collection], env, executable)
  const install = (args: Array<string>, executable?: string) =>
    run([...args, "--project", project, "--offline", "--no-trust"], executable)
  const enableDuplicate = () => write(env.XDG_CONFIG_HOME, { "toolbox/config.json": { collections: [collection, duplicate] } })
  return { collection, project, env, run, install, enableDuplicate }
}

export type CurationFixture = ReturnType<typeof curationFixture>

export function succeeded(result: Result, operation: string) {
  assert.equal(result.status, 0, `${operation}: ${result.stderr}${result.stdout}`)
  return result.stdout
}

/** Includes every directory, file mode and byte, and symlink target without following links. */
export function snapshotTree(root: string) {
  const entries: Record<string, { mode: number; contents?: string; target?: string }> = {}
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name)
      const stat = fs.lstatSync(file)
      const mode = stat.mode
      entries[path.relative(root, file)] = stat.isSymbolicLink() ? { mode, target: fs.readlinkSync(file) }
        : stat.isDirectory() ? { mode } : { mode, contents: fs.readFileSync(file).toString("base64") }
      if (stat.isDirectory()) walk(file)
    }
  }
  if (fs.existsSync(root)) walk(root)
  return entries
}

/** Check the actual plugin tree as well as the receipt, so extra skills or plugins fail a test. */
export function installed(project: string) {
  const agents = path.join(project, ".agents")
  const receipt = JSON.parse(fs.readFileSync(path.join(agents, "toolbox.receipt.json"), "utf8")) as Receipt
  const plugins = receipt.plugins.map(({ name, skills, servers }) => ({ name, skills, servers }))
  const files = Object.keys(snapshotTree(path.join(agents, "plugins")))
  assert.deepEqual(fs.readdirSync(path.join(agents, "plugins")).sort(), plugins.map((p) => p.name).sort())
  assert.deepEqual(files.filter((file) => file.endsWith("/SKILL.md")).sort(),
    plugins.flatMap((p) => p.skills.map((s) => `${p.name}/skills/${s}/SKILL.md`)).sort())
  return { toolboxes: receipt.toolboxes, plugins, servers: receipt.owned.mcp, leftOut: receipt.leftOut ?? [] }
}
