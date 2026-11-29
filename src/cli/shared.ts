// Flags and the wrapper that every collection command shares.
import nodePath from "node:path"
import { Console, Effect, Exit, Option, Schema } from "effect"
import { CliError, Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { Store } from "../store/store.ts"
import type { ItemKind, StoreApi } from "../store/store.ts"

export const store = Flag.String("store").pipe(
  Flag.withDescription("Collection folder (default: TOOLBOX_COLLECTION, the collections listed in the config file, else ~/toolbox-collection)"),
  Flag.optional
)

export const project = Flag.String("project").pipe(
  Flag.withDescription("Project folder (default: the current folder)"),
  Flag.withDefault(".")
)

export const json = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false))

/**
 * Gives a command the services it may need: the collection (from --store and the lookup order),
 * git, and the credential store. Use it as the second argument of `Effect.fn`: `Effect.fn("x")(handler, withCollection)`.
 */
export const withCollection = <A, E, R>(effect: Effect.Effect<A, E, R>, input: { readonly store: Option.Option<string> }) =>
  effect.pipe(Effect.provide(Store.layer(input.store)), Effect.provide(Git.layer), Effect.provide(Secrets.layer))

/** The collection, for a command that needs it only on some paths (`report`). */
export const loadCollection = (store: Option.Option<string>) => Effect.gen(function*() {
  return yield* Store
}).pipe(Effect.provide(Store.layer(store)))

/** When several collections are listed: the one that gets a new item. */
export const inFlag = Flag.String("in").pipe(
  Flag.withDescription("When the config lists several collections: the one for a new item (its folder, or the folder's name; default: the first you edit)"),
  Flag.optional
)

export class CollectionChoice extends Schema.TaggedError<CollectionChoice>()("CollectionChoice", { reason: Schema.String }) {
  override get [CliError.userMessage]() {
    return this.reason
  }
}

const label = (m: StoreApi) => (m.followed ? Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url }) : m.root)

/** The collection `--in` names, else the first one the user edits (not followed). */
export const targetCollection = Effect.fnUntraced(function*(inName: Option.Option<string>) {
  const s = yield* Store
  if (Option.isSome(inName)) {
    const want = nodePath.resolve(inName.value.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
    const m = s.members.find((x) => x.root === want || nodePath.basename(x.root) === inName.value)
    if (!m) return yield* new CollectionChoice({ reason: `--in ${inName.value}: no listed collection matches; they are ${s.members.map(label).join(", ")}` })
    if (m.followed) return yield* new CollectionChoice({ reason: `${label(m)} is a collection you follow: it is read-only here` })
    return m
  }
  const m = s.members.find((x) => !x.followed)
  if (!m) return yield* new CollectionChoice({ reason: "every listed collection is followed (read-only); add a folder of your own to the config's collections" })
  return m
})

/**
 * The collection to change for an item (docs/design/sharing-collections.md, F3): the one that holds
 * it, else the one `--in` names, else the first one the user edits. A followed collection is refused.
 */
export const collectionFor = Effect.fnUntraced(function*(kind: ItemKind, name: string, inName: Option.Option<string> = Option.none()) {
  const s = yield* Store
  const holder = yield* s.memberOf(kind, name)
  if (Option.isNone(holder)) return yield* targetCollection(inName)
  if (holder.value.followed) {
    return yield* new CollectionChoice({ reason: `${kind} ${name} is in a collection you follow (${label(holder.value)}): change it upstream, or make an editable copy with \`tbx import\`` })
  }
  return holder.value
})

/** Runs an effect against one collection of the list. */
export const inCollection = (m: StoreApi) => <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(Store, m))

/**
 * Like `withCollection`, for a command that works on one collection at a time (`check`,
 * `outdated`, `build`, `upgrade`, `update`): it runs once per listed collection (with a heading
 * when there are several), followed ones too unless `writable`. All run; the first failure is
 * returned at the end.
 */
export const perCollection = (o: { readonly writable: boolean }) => <A, E, R>(effect: Effect.Effect<A, E, R>, input: { readonly store: Option.Option<string> }) =>
  Effect.gen(function*() {
    const all = yield* Store
    const members = all.members.filter((m) => !o.writable || !m.followed)
    let failed: Exit.Exit<A, E> | undefined
    for (const m of members) {
      if (all.members.length > 1) yield* Console.log(`\n== ${label(m)}${m.followed ? " (followed)" : ""}`)
      const exit = yield* Effect.exit(effect.pipe(Effect.provideService(Store, m)))
      if (Exit.isFailure(exit)) failed ??= exit
    }
    if (failed) return yield* failed
  }).pipe(Effect.provide(Store.layer(input.store)), Effect.provide(Git.layer), Effect.provide(Secrets.layer))
