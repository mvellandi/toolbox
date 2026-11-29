import { Console, Effect, Option, Path } from "effect"
import { Command, Flag } from "effect/cli"
import { exportPublic } from "../curation/export.ts"
import { initCollection } from "../store/init.ts"
import { Store } from "../store/store.ts"
import { json, store, withCollection } from "./shared.ts"

const name = Flag.String("name").pipe(Flag.withDescription("The collection's name"), Flag.withDefault("Toolboxes"))

const init = Command.make(
  "init",
  { dir: Flag.String("dir").pipe(Flag.withDescription("Folder for the new collection (must not exist, or be empty)")), name },
  Effect.fn("collection init")(function*({ dir, name }) {
    const path = yield* Path.Path
    const target = path.resolve(dir)
    yield* initCollection(target, name)
    yield* Console.log(`Created collection ${name} in ${target}. Put it under git, then add sources (\`tbx source add\`).`)
  })
).pipe(Command.withDescription("Create an empty collection"))

const exportCommand = Command.make(
  "export",
  { dir: Flag.String("public").pipe(Flag.withDescription("Folder for the public copy: new, empty, or an earlier export of this collection (its .git stays)")), json, store },
  Effect.fn("collection export")(function*({ dir, json: asJson }: { readonly dir: string; readonly json: boolean; readonly store: Option.Option<string> }) {
    const s = yield* Store
    const r = yield* exportPublic(s.root, dir)
    if (asJson) {
      yield* Console.log(JSON.stringify(r, null, 2))
      return
    }
    const lines = [
      `Exported a public copy to ${r.dir} (collection ${r.id}): ${r.sources.length} sources, ${r.plugins.length} plugins, ${r.toolboxes.length} toolboxes.`,
      r.leftOut.sources.length ? `Left out as private: sources ${r.leftOut.sources.join(", ")} (${r.leftOut.parts} recipe parts)${r.leftOut.plugins.length ? `; plugins ${r.leftOut.plugins.join(", ")}` : ""}.` : "",
      r.leftOut.toolboxes.length ? `Left out because nothing in them is exported: toolboxes ${r.leftOut.toolboxes.join(", ")}.` : "",
      r.unpublished.length ? `Not published (add to "publish" in toolbox-collection.json to include): ${r.unpublished.join(", ")}.` : ""
    ].filter(Boolean)
    const review = [
      r.review.mentions.length ? `Still naming something private:\n    ${r.review.mentions.join("\n    ")}` : "",
      r.review.premiumEntries.length ? `CATALOG.md entries of premium sources (members-only details?): ${r.review.premiumEntries.join(", ")}` : "",
      r.review.premiumTexts.length ? `Recipe descriptions and summaries of premium skills (they paraphrase paid material):\n    ${r.review.premiumTexts.join("\n    ")}` : "",
      r.review.removed.length ? `Removed since the last export:\n    ${r.review.removed.join("\n    ")}` : ""
    ].filter(Boolean)
    for (const l of lines) yield* Console.log(l)
    if (review.length) yield* Console.log(`\nRead before publishing:\n  ${review.join("\n  ")}`)
    yield* Console.log("\nNothing was committed or pushed. Review the folder (git diff there), then commit and push it yourself.")
  }, withCollection)
).pipe(Command.withDescription("Write a public copy of the collection: no private sources, only the files tbx defines plus those under \"publish\""))

export const collection = Command.make("collection").pipe(
  Command.withDescription("Create a collection, or export a public copy of it"),
  Command.withSubcommands([init, exportCommand])
)
