// `tbx reviewer`: the model reviewer `upgrade --review` uses (src/curation/reviewer.ts): which one
// is configured, where each kind of source may be sent, and the provider's API key.
import { Config, Console, Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { cleanToken, Secrets, secretService } from "../acquisition/secrets.ts"
import { EditRefused } from "../curation/edit.ts"
import { mayReceive } from "../curation/review-packet.ts"
import { providerSecret, reviewerSetup } from "../curation/reviewer.ts"
import { configFile } from "../store/names.ts"
import { readSecretLine, secretPlace } from "./source.ts"

const PROVIDERS = ["openrouter"]

const show = Command.make(
  "show",
  {},
  Effect.fn("reviewer show")(function*() {
    const file = yield* configFile
    const setup = yield* reviewerSetup(file)
    yield* Console.log(`Reviewer: ${setup.label} (settings in ${file})`)
    for (const access of ["public", "premium", "private"] as const) {
      const ok = setup.destinations.every((d) => mayReceive(access, d, setup.send))
      yield* Console.log(`  ${access} sources: ${ok ? `sent to ${setup.destinations.join(", then ")}` : "held, not sent"}`)
    }
    if (setup.kind === "model") {
      const env = Option.isSome(yield* Config.option(Config.String("OPENROUTER_API_KEY")))
      const stored = env || (yield* (yield* Secrets).has(providerSecret(setup.destination)).pipe(Effect.orElseSucceed(() => false)))
      yield* Console.log(`  API key: ${env ? "from OPENROUTER_API_KEY" : stored ? `stored in ${secretPlace}` : `none: \`tbx reviewer token ${setup.destination}\``}`)
    }
  }, Effect.provide(Secrets.layer))
).pipe(Command.withDescription("Which reviewer `upgrade --review` uses, and where each kind of source may be sent"))

const token = Command.make(
  "token",
  { provider: Argument.String("provider") },
  Effect.fn("reviewer token")(function*({ provider }) {
    if (!PROVIDERS.includes(provider)) return yield* new EditRefused({ reason: `unknown provider ${provider}: one of ${PROVIDERS.join(", ")}` })
    const t = cleanToken(yield* readSecretLine(`API key for ${provider} (input hidden): `))
    if (typeof t !== "string") return yield* new EditRefused({ reason: t.problem })
    yield* (yield* Secrets).store(providerSecret(provider), t)
    yield* Console.log(`Stored the API key for ${provider} in ${secretPlace} (service ${secretService(providerSecret(provider))}).`)
  }, Effect.provide(Secrets.layer))
).pipe(Command.withDescription("Store a model provider's API key in the system's credential store (read hidden, or from a pipe)"))

export const reviewer = Command.make("reviewer").pipe(
  Command.withDescription("The model reviewer of `tbx upgrade --review`: show, token"),
  Command.withSubcommands([show, token])
)
