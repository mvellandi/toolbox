import { readFileSync } from "node:fs"
import path from "node:path"
import { draftServer } from "../../../src/draft/server.ts"
import type { ViewAssets } from "../../../src/draft/server.ts"
import type { CurationFixture } from "../../support/curation-journey.ts"
import { bundleView } from "../../../scripts/view-bundle.mjs"

export { markers } from "../../../src/draft/server.ts"
export type Fixture = Partial<Pick<CurationFixture, "collection" | "env">>

const view = path.join(import.meta.dirname, "../../../src/draft/view")
const file = (name: string) => readFileSync(path.join(view, name), "utf8")

/** The shipped draft view with the trial's agent endpoint and metrics, reading the view from source. */
export async function interactionServer(fixture: Fixture, root: string) {
  const assets: ViewAssets = new Map([
    ["/", [file("index.html"), "text/html; charset=utf-8"]],
    ["/app.js", [(await bundleView()).code, "text/javascript; charset=utf-8"]],
    ["/style.css", [file("style.css"), "text/css; charset=utf-8"]]
  ])
  const session = await draftServer({ collection: fixture.collection, env: fixture.env, assets, trial: { root } })
  return { ...session, metrics: session.metrics! }
}
