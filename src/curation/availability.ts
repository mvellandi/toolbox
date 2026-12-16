// What this user can install (docs/design/sharing-collections.md, section A): access belongs to
// sources; availability is a local fact, checked offline. A premium part is available when its
// source's token is stored; a private part when the source cache has its revision. Public parts
// are always available: when one cannot be fetched, the build fails, as before.
import { Effect, FileSystem, Option, Path } from "effect"
import { loadAdapter } from "../acquisition/adapter.ts"
import { cacheDir } from "../acquisition/cache.ts"
import { originIs, resolveCommit } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import type { Recipe } from "../store/recipe.ts"
import type { Access, Source } from "../store/schema.ts"
import { accessOf } from "../store/schema.ts"
import { collectionRoot, Store } from "../store/store.ts"

/** A recipe part this user cannot install. */
export interface LeftOut {
  readonly plugin: string
  /** Where the part goes in the plugin (the recipe's `to`). */
  readonly to: string
  readonly source: string
  readonly access: Exclude<Access, "public">
  readonly reason: string
}

/** A plugin's access: the set of its parts' access; an authored plugin is public. */
export const pluginAccess = (recipe: Option.Option<Recipe>, sources: Readonly<Record<string, Source>>): ReadonlyArray<Access> => {
  if (Option.isNone(recipe)) return ["public"]
  const set = new Set(recipe.value.parts.map((p) => (sources[p.source] ? accessOf(sources[p.source]!) : "public")))
  return (["public", "premium", "private"] as const).filter((a) => set.has(a))
}

/**
 * The parts of these plugins' recipes that this user cannot install, offline. With `wanted`, only
 * the parts it accepts are checked: a part a toolbox leaves out on purpose never asks for a token.
 */
export const unavailableParts = Effect.fnUntraced(function*(plugins: Iterable<string>, known?: Readonly<Record<string, Source>>, wanted?: (plugin: string, to: string) => boolean) {
  const store = yield* Store
  const secrets = yield* Secrets
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sources = known ?? (yield* store.sources)
  const cache = yield* cacheDir
  const tokens = new Map<string, string | undefined>()
  const premiumReason = Effect.fnUntraced(function*(id: string) {
    if (tokens.has(id)) return tokens.get(id)
    const reason = yield* secrets.has(id).pipe(
      Effect.map((ok) => (ok ? undefined : "no token")),
      Effect.catch((e) => Effect.succeed(e.reason))
    )
    tokens.set(id, reason)
    return reason
  })
  const named = new Set(plugins)
  const out: Array<LeftOut> = []
  for (const { plugin, recipe } of yield* store.recipes) {
    if (!named.has(plugin)) continue
    for (const part of recipe.parts) {
      if (wanted && !wanted(plugin, part.to)) continue
      const src = sources[part.source]
      if (!src) continue
      const access = accessOf(src)
      if (access === "premium") {
        const reason = yield* premiumReason(part.source)
        if (reason) out.push({ plugin, to: part.to, source: part.source, access, reason })
      } else if (access === "private") {
        const repo = path.join(cache, src.api ? `${part.source}.snapshots` : `${part.source}.git`)
        const here = (yield* fs.exists(repo).pipe(Effect.orElseSucceed(() => false)))
          && (!src.url || (yield* originIs(repo, src.url).pipe(Effect.orElseSucceed(() => false))))
          && Option.isSome(yield* resolveCommit(repo, part.revision).pipe(Effect.orElseSucceed(() => Option.none<string>())))
        if (!here) out.push({ plugin, to: part.to, source: part.source, access, reason: `not in the source cache; run \`tbx source fetch ${part.source}\`` })
      }
    }
  }
  return out
})

/** Where to get access to a premium source: its vendor's home page, when its adapter loads. */
export const vendorHome = Effect.fnUntraced(function*(source: string) {
  const store = yield* Store
  const src = (yield* store.sources)[source]
  if (!src?.api) return Option.none<string>()
  const holder = Option.getOrElse(yield* store.memberOf("source", source), () => store)
  return yield* loadAdapter(src.api, collectionRoot(holder)).pipe(
    Effect.map((a) => Option.some(a.adapter.vendor.home)),
    Effect.orElseSucceed(() => Option.none<string>())
  )
})

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The polite report of what an install left out, grouped by source. */
export const leftOutLines = Effect.fnUntraced(function*(left: ReadonlyArray<LeftOut>, skipped: ReadonlyArray<{ readonly plugin: string; readonly reason: string }>, emptyToolboxes: ReadonlyArray<string>) {
  const lines: Array<string> = []
  const bySource = new Map<string, Array<LeftOut>>()
  for (const l of left) bySource.set(l.source, [...(bySource.get(l.source) ?? []), l])
  for (const [source, parts] of bySource) {
    const { access, reason } = parts[0]!
    const skills = parts.every((p) => p.to.startsWith("skills/"))
    const what = `${plural(parts.length, `${access} ${skills ? "skill" : "part"}`, `${access} ${skills ? "skills" : "parts"}`)} from ${source} ${parts.length === 1 ? "was" : "were"} left out (${reason})`
    if (access === "premium") {
      const home = yield* vendorHome(source)
      const get = Option.match(home, { onNone: () => "Get access from the vendor", onSome: (h) => `Get access at ${h}` })
      lines.push(`${what}. ${get}, then \`tbx source token ${source}\` and \`tbx sync\`.`)
    } else lines.push(`${what}.`)
  }
  for (const s of skipped) lines.push(`Plugin ${s.plugin} was not installed: ${s.reason}.`)
  for (const t of emptyToolboxes) lines.push(`Toolbox ${t}: nothing in it is available.`)
  if (lines.length) lines.push("See everything in the collection with `tbx list`.")
  return lines
})
