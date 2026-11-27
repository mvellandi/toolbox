import { Console, Effect, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { catalogEntries } from "../curation/catalog.ts"
import type { CatalogEntry } from "../curation/catalog.ts"
import { CatalogMissing } from "../store/errors.ts"
import { Store } from "../store/store.ts"
import { json, store } from "./shared.ts"

const short = (sha: string) => sha.slice(0, 7)
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1)

interface StoreUse {
  readonly plugins: Record<string, Array<{ path: string; local: string; commit: string }>>
  readonly server: string | null
  readonly source: boolean
}

/** What the store holds from a catalog source: derived from upstream.json, servers and sources (docs/sources.md). */
const storeUse = Effect.fnUntraced(function*(id: string) {
  const s = yield* Store
  const plugins: StoreUse["plugins"] = {}
  for (const plugin of yield* s.pluginNames) {
    for (const p of (yield* s.upstream(plugin)).parts) {
      if (p.source === id) (plugins[plugin] ??= []).push({ path: p.path, local: basename(p.local), commit: short(p.commit) })
    }
  }
  const server = (yield* s.hasServer(id)) ? `servers/${id}.json` : null
  return { plugins, server, source: Boolean((yield* s.sources)[id]) } satisfies StoreUse
})

const storeUseLabel = (e: CatalogEntry, u: StoreUse) => {
  if (e.verdict === "skip") return "skip"
  const out = Object.entries(u.plugins).map(([plugin, parts]) => {
    const names = parts.map((p) => (basename(p.path) === p.local ? p.local : `${basename(p.path)} as ${p.local}`))
    return names.length > 4 ? `${plugin} (${names.length} skills)` : `${plugin}: ${names.join(", ")}`
  })
  if (u.server) out.push(u.server)
  return out.length ? `in ${out.join("; ")}` : u.source ? "source added, nothing imported" : e.kind === "tool" ? "a tool; toolbox installs none" : "not in the store"
}

export const catalog = Command.make(
  "catalog",
  {
    words: Argument.String("words").pipe(Argument.withDescription("Words that every entry shown contains"), Argument.variadic()),
    full: Flag.Boolean("full").pipe(Flag.withDescription("Whole entries, with what the collection holds per part"), Flag.withDefault(false)),
    json,
    store
  },
  Effect.fn("catalog")(function*({ words, full, json }) {
    const s = yield* Store
    const path = yield* Path.Path
    const markdown = yield* s.catalog
    if (Option.isNone(markdown)) return yield* new CatalogMissing()
    const all = catalogEntries(markdown.value)
    const terms = words.map((w) => w.toLowerCase())
    const hits = all.filter((e) => terms.every((t) => e.text.toLowerCase().includes(t)))

    // Skills in the store by local name, for marking overlap lines.
    const pluginNames = yield* s.pluginNames
    const skills = new Map<string, Array<string>>()
    for (const name of pluginNames) {
      const p = yield* s.plugin(name)
      if (Option.isSome(p)) for (const sk of p.value.skills) skills.set(sk.name, [...(skills.get(sk.name) ?? []), name])
    }
    const plugins = new Set(pluginNames)
    const inStoreOf = (text: string) =>
      [...new Set([...text.matchAll(/`([a-z0-9][a-z0-9-]*)`/g)].map((m) => m[1]!))]
        .flatMap((n) => skills.has(n) ? [`${n} (${skills.get(n)!.join(", ")})`] : plugins.has(n) ? [`plugin ${n}`] : [])

    // Same fields, in the same order, as the legacy JSON.
    const rows: Array<CatalogEntry & { inStore?: StoreUse | Array<string>; storeLabel?: string }> = []
    for (const e of hits) {
      if (e.overlap) rows.push({ ...e, inStore: inStoreOf(e.text) })
      else if (e.id) {
        const inStore = yield* storeUse(e.id)
        rows.push({ ...e, inStore, storeLabel: storeUseLabel(e, inStore) })
      } else rows.push(e)
    }

    if (json) {
      yield* Console.log(JSON.stringify(rows.map(({ lines: _, ...e }) => e), null, 2))
      return
    }
    if (!rows.length) {
      yield* Console.log(`No catalog entry matches: ${words.join(" ")}`)
      return
    }
    for (const e of rows) {
      if (e.overlap) {
        const inStore = e.inStore as Array<string>
        if (full) yield* Console.log(e.text)
        else yield* Console.log(`overlap: ${e.title}\n    ${e.text.replace(/^- \*\*.+?:\*\* /, "")}`)
        yield* Console.log(`    in the store: ${inStore.length ? inStore.join(", ") : "none"}${full ? "\n" : ""}`)
      } else if (full) {
        // Part lines get their place in the store, matched by upstream path.
        const use = e.inStore as StoreUse | undefined
        const where = new Map(Object.entries(use?.plugins ?? {}).flatMap(([plugin, parts]) =>
          parts.map((p) => [p.path, `${plugin}${basename(p.path) === p.local ? "" : ` as ${p.local}`}`] as const)
        ))
        yield* Console.log(e.lines.map((l) => {
          const m = l.match(/^ {2}- `([^`]+)`/)
          return m && where.has(m[1]!) ? `${l} [in ${where.get(m[1]!)}]` : l
        }).join("\n").trim())
        if (e.storeLabel) yield* Console.log(`- **in the store (derived):** ${e.storeLabel}`)
        yield* Console.log("")
      } else {
        yield* Console.log(`${e.id ?? "?"}  [${e.kind}; ${e.storeLabel ?? "?"}]  ${e.category} › ${e.title}\n    ${e.summary ?? ""}`)
      }
    }
    if (!full) {
      const matching = words.length ? ` match "${words.join(" ")}"` : ""
      yield* Console.log(`\n${rows.length} of ${all.length} entries${matching}. Whole entries: add --full. File: ${path.join(s.root, "CATALOG.md")}`)
    }
  }, (effect, { store }) => Effect.provide(effect, Store.layer(store)))
).pipe(Command.withDescription("Search CATALOG.md: sources, skills, tools and overlaps, with what the collection took from each"))
