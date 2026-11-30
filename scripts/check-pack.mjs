// The npm package must hold exactly these files: the bundles (the CLI and the model reviewer), its licenses, the docs a user
// needs, the vendor adapters' notes and the demo collection. Anything else fails the check.
import { execFileSync } from "node:child_process"

const allowed = [
  /^LICENSE$/, /^README\.md$/, /^package\.json$/,
  /^dist\/tbx\.mjs$/, /^dist\/tbx-review\.mjs$/, /^dist\/THIRD_PARTY_LICENSES\.txt$/,
  /^adapters\/[a-z0-9-]+\.json$/, /^adapters\/README\.md$/,
  /^demo\/(README\.md|toolbox-collection\.json|toolboxes\/demo\.json|catalog\/categories\.json)$/,
  /^demo\/plugins\/demo-tools\/(plugin\.json|mcp\.json|mcp\/server\.mjs|skills\/word-count\/SKILL\.md|skills\/word-count\/scripts\/word-count\.mjs)$/
]
const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }))
const files = pack.files.map((f) => f.path)
const extra = files.filter((f) => !allowed.some((re) => re.test(f)))
if (extra.length) {
  console.error(`npm pack would publish files outside the allowlist:\n  ${extra.join("\n  ")}`)
  process.exit(1)
}
console.log(`npm pack: ${files.length} files, all on the allowlist (${(pack.size / 1024).toFixed(0)} KB packed)`)
