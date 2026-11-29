// Known collections by name (docs/design/sharing-collections.md, B1): the names tbx ships, and
// the user's own under "collections" in $XDG_CONFIG_HOME/toolbox/config.json. A config name never
// overrides a shipped one.
import { Config, Effect, FileSystem, Option, Path } from "effect"

/** The collections tbx knows by name. */
export const SHIPPED_COLLECTIONS: Readonly<Record<string, string>> = {
  tbx: "https://github.com/mvellandi/toolbox-public"
}

/** The user's config file. */
export const configFile = Effect.gen(function*() {
  const path = yield* Path.Path
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""))
  const xdg = Option.filter(yield* Config.option(Config.String("XDG_CONFIG_HOME")), (x) => x.startsWith("/"))
  return path.join(Option.getOrElse(xdg, () => path.join(home, ".config")), "toolbox", "config.json")
})

const configNames = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* configFile).pipe(Effect.orElseSucceed(() => ""))
  try {
    const c = (JSON.parse(text) as { collections?: unknown }).collections
    return c && typeof c === "object" ? Object.fromEntries(Object.entries(c).filter(([, v]) => typeof v === "string")) as Record<string, string> : {}
  } catch {
    return {} as Record<string, string>
  }
})

/** The URL a collection name stands for, and whether the name came from the user's config. */
export const collectionName = Effect.fnUntraced(function*(name: string) {
  const shipped = SHIPPED_COLLECTIONS[name]
  if (shipped) return Option.some({ url: shipped, fromConfig: false })
  const own = (yield* configNames)[name]
  return own ? Option.some({ url: own, fromConfig: true }) : Option.none<{ url: string; fromConfig: boolean }>()
})

/** Every collection name: shipped and configured. */
export const collectionNames = Effect.gen(function*() {
  return [...new Set([...Object.keys(SHIPPED_COLLECTIONS), ...Object.keys(yield* configNames)])]
})
