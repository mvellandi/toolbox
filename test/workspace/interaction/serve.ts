import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { curationFixture } from "../../support/curation-journey.ts"
import { tmpDir } from "../../support/helpers.ts"
import { interactionServer } from "./server.ts"
import type { Fixture } from "./server.ts"

const mode = process.argv[2]
const local = mode === "--local" || mode === "--store"
if (mode === "--store" && !process.argv[3]) throw new Error("Pass a collection directory after --store")
const previous = local ? undefined : mode
const root = previous ? path.resolve(previous) : tmpDir("tbx-interaction-")
const metadata = path.join(root, "fixture.json")
function newFixture(): Fixture {
  const fixture: Fixture = mode === "--store" ? { collection: path.resolve(process.argv[3]!) }
    : local ? {} : curationFixture(root)
  const { collection, env } = fixture
  writeFileSync(metadata, JSON.stringify({ collection, env }), { mode: 0o600, flag: "wx" })
  return fixture
}
const fixture = previous ? JSON.parse(readFileSync(metadata, "utf8")) as Fixture : newFixture()
const session = await interactionServer(fixture, root)
console.log(`Human view  ${session.humanURL}`)
console.log(`Agent       node test/workspace/interaction/agent.ts '${root}'`)
console.log(`Restart     node test/workspace/interaction/serve.ts '${root}'`)
console.log(`Metrics     ${session.metrics}`)
