import { Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { descriptionChars } from "../curation/contents.ts"
import { Store } from "../store/store.ts"
import { store } from "./shared.ts"

/** Above this, a toolbox is too big to combine with another in one project. */
const TOOLBOX_DESCRIPTION_TARGET = 7000

export const list = Command.make(
  "list",
  { store },
  Effect.fn("list")(function*(_: { readonly store: Option.Option<string> }) {
    const s = yield* Store
    const defs = yield* Effect.forEach(yield* s.toolboxNames, (n) => s.toolbox(n))
    for (const d of defs) {
      const chars = yield* descriptionChars(d.plugins)
      const over = chars > TOOLBOX_DESCRIPTION_TARGET ? ` (above ${TOOLBOX_DESCRIPTION_TARGET}: too big to combine)` : ""
      yield* Console.log(`${d.name}\t${d.plugins.join(", ")}\t${chars} chars${over}\t${d.description ?? ""}`)
    }
    const used = new Set(defs.flatMap((d) => d.plugins))
    const orphans = (yield* s.pluginNames).filter((p) => !used.has(p))
    if (orphans.length) {
      yield* Console.log(`\nWARN  plugins in no toolbox: ${orphans.join(", ")}. Add each to a toolbox (\`tbx add-plugin\`) or drop it.`)
    }
  }, (effect, { store }) => Effect.provide(effect, Store.layer(store)))
).pipe(Command.withDescription("Toolboxes with the size of their skill descriptions; plugins in no toolbox"))
