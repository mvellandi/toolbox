// `tbx check`: the consistency of each listed collection, as problems (text, or JSON with --json).
import { Console, Effect, Schema } from "effect"
import { CliError, Command } from "effect/cli"
import { checkCollection } from "../curation/check.ts"
import type { Problem } from "../packages/problem.ts"
import { error, errors, render, warnings } from "../packages/problem.ts"
import { emptyCatalog } from "../store/catalog-schema.ts"
import { toolboxPluginName } from "../store/schema.ts"
import { Store } from "../store/store.ts"
import type { ItemKind } from "../store/store.ts"
import { inCollection, json, store, withCollection } from "./shared.ts"

export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", { errors: Schema.Number }) {
  override get [CliError.userMessage]() {
    return `the collection has ${this.errors} error(s)`
  }
}

export const check = Command.make(
  "check",
  { json, store },
  Effect.fn("check")(function*({ json: asJson }) {
    const u = yield* Store
    const results: Array<{ collection: string; problems: ReadonlyArray<Problem> }> = []
    if (u.members.length === 1) results.push({ collection: u.root, problems: yield* checkCollection() })
    else {
      // Names are unique across the listed collections (the first one wins at install).
      const clashes: Array<Problem> = []
      const where = new Map<string, string>()
      const names = (kind: ItemKind | "catalog entry", ns: ReadonlyArray<string>, root: string) => {
        for (const n of ns) {
          const k = `${kind} ${n}`
          if (where.has(k)) clashes.push(error(root, `${kind} ${n} is also in ${where.get(k)}; names must be unique across the listed collections`))
          else where.set(k, root)
        }
      }
      const plugins = new Map<string, ReadonlyArray<string>>(), used = new Map<string, ReadonlyArray<string>>()
      for (const m of u.members) {
        const ps = yield* m.pluginNames
        plugins.set(m.root, ps)
        const tbs = yield* m.toolboxNames
        const defs = yield* Effect.forEach(tbs, (t) => m.toolbox(t).pipe(Effect.orElseSucceed(() => ({ plugins: [] as ReadonlyArray<string> }))))
        used.set(m.root, defs.flatMap((d) => d.plugins.map(toolboxPluginName)))
        names("toolbox", tbs, m.root)
        names("plugin", ps, m.root)
        names("source", Object.keys(yield* m.sources.pipe(Effect.orElseSucceed(() => ({})))), m.root)
        names("server", (yield* m.servers).map((d) => d.name), m.root)
        // A source lives in one of the collections the user edits; a followed one's catalog is the publisher's.
        if (!m.followed) names("catalog entry", [...(yield* m.catalog.pipe(Effect.orElseSucceed(() => emptyCatalog))).entries.keys()], m.root)
      }
      for (const m of u.members) {
        const others = [...plugins].filter(([r]) => r !== m.root)
        const problems = yield* inCollection(m)(checkCollection({
          union: u,
          plugins: new Set(others.flatMap(([, ps]) => ps)),
          used: new Set([...used].filter(([r]) => r !== m.root).flatMap(([, ps]) => ps))
        }))
        results.push({ collection: m.root, problems: [...problems, ...clashes.filter((c) => c.path === m.root).map((c) => ({ ...c, path: "" }))] })
      }
    }
    if (asJson) yield* Console.log(JSON.stringify(results.length === 1 ? results[0]!.problems : results, null, 2))
    else {
      for (const r of results) {
        for (const p of r.problems) yield* Console.log(render(p))
        const e = errors(r.problems).length, w = warnings(r.problems).length
        yield* Console.log(r.problems.length ? `${r.collection}: ${e} error(s), ${w} warning(s).\n` : `${r.collection}: no problems.`)
      }
    }
    const e = results.reduce((n, r) => n + errors(r.problems).length, 0)
    if (e) return yield* new CheckFailed({ errors: e })
  }, withCollection)
).pipe(Command.withDescription("Check each listed collection offline: files, references, builds, the package check, description budgets, names unique across collections (writes only the build cache)"))
