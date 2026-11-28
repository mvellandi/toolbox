import { Console, Effect, Path } from "effect"
import { Command, Flag } from "effect/cli"
import { initCollection } from "../store/init.ts"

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

export const collection = Command.make("collection").pipe(
  Command.withDescription("Create a collection"),
  Command.withSubcommands([init])
)
