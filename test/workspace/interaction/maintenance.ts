import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Option } from "effect"
import { Git } from "../../../src/acquisition/git.ts"
import { Secrets } from "../../../src/acquisition/secrets.ts"
import { maintenanceFailure, previewMaintenance } from "../../../src/draft/maintenance.ts"
import { Store } from "../../../src/store/store.ts"

const [request, flag, collection, ...extra] = process.argv.slice(2)
if (!request || extra.length || (flag !== undefined && (flag !== "--store" || !collection))) {
  console.error("Use a version 1 maintenance JSON request followed by an optional --store directory.")
  process.exitCode = 1
} else {
  let input: unknown
  try { input = JSON.parse(request) } catch { /* The request decoder handles malformed JSON. */ }
  const result = await Effect.runPromise(previewMaintenance(input).pipe(
    Effect.provide(Store.layer(Option.fromNullishOr(collection))), Effect.provide(Git.layer), Effect.provide(Secrets.layer),
    Effect.provide(NodeServices.layer), Effect.catch((error) => Effect.succeed(maintenanceFailure(error)))
  ))
  console.log(JSON.stringify(result))
  if ("error" in result) process.exitCode = 1
}
