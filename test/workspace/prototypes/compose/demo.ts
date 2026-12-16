// Exercise the same library reader and draft operations without opening the configured collections.
import { rmSync } from "node:fs"
import { Effect, Option } from "effect"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Store } from "../../../../src/store/store.ts"
import { storeFiles, tree } from "../../../support/helpers.ts"
import { snapshot } from "./library.ts"
import { initial, openDraft } from "./draft.ts"

export async function demo() {
  const root = tree(storeFiles("https://example.test/words", "test"))
  try {
    const library = await Effect.runPromise(snapshot.pipe(Effect.provide(Store.layer(Option.some(root))), Effect.provide(NodeServices.layer)))
    const draft = await Effect.runPromise(openDraft(library, initial, () => Effect.void))
    const { revision } = await Effect.runPromise(draft.read)
    await Effect.runPromise(draft.edit({ revision, action: "start", base: "writing" }, false))
    return { library, draft }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
