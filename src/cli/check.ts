// `tbx check`: the collection's consistency, as problems (text, or JSON with --json).
import { Console, Effect, Schema } from "effect"
import { CliError, Command } from "effect/cli"
import { checkCollection } from "../curation/check.ts"
import { errors, render, warnings } from "../packages/problem.ts"
import { Store } from "../store/store.ts"
import { json, store, withCollection } from "./shared.ts"

export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { errors: Schema.Number }) {
  override get [CliError.userMessage]() {
    return `the collection has ${this.errors} error(s)`
  }
}

export const check = Command.make(
  "check",
  { json, store },
  Effect.fn("check")(function*({ json: asJson }) {
    const problems = yield* checkCollection()
    if (asJson) yield* Console.log(JSON.stringify(problems, null, 2))
    else {
      for (const p of problems) yield* Console.log(render(p))
      const e = errors(problems).length, w = warnings(problems).length
      yield* Console.log(problems.length ? `\n${(yield* Store).root}: ${e} error(s), ${w} warning(s).` : `${(yield* Store).root}: no problems.`)
    }
    const e = errors(problems).length
    if (e) return yield* new CheckFailed({ errors: e })
  }, withCollection)
).pipe(Command.withDescription("Check the collection offline: files, references, builds, the package check, description budgets (writes only the build cache)"))
