// Flags and the wrapper that every collection command shares.
import { Effect } from "effect"
import type { Option } from "effect"
import { Flag } from "effect/cli"
import { Git } from "../acquisition/git.ts"
import { Secrets } from "../acquisition/secrets.ts"
import { Store } from "../store/store.ts"

export const store = Flag.String("store").pipe(
  Flag.withDescription("Collection folder (default: TOOLBOX_COLLECTION, the config file, ~/toolbox-collection, else ~/toolboxes)"),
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
