import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { ConfigProvider, Effect, Option } from "effect"
import { DraftCatalog } from "../../src/draft/catalog.ts"
import { executeDraft } from "../../src/draft/operations.ts"
import { DraftFault } from "../../src/draft/schema.ts"
import type { Actor } from "../../src/draft/schema.ts"
import { DraftStorage, localStorage } from "../../src/draft/storage.ts"
import { Store } from "../../src/store/store.ts"
import type { CurationFixture } from "./curation-journey.ts"
import { TBX } from "./helpers.ts"

export type Body = Readonly<Record<string, unknown>>
export const draftDir = (f: CurationFixture) => path.join(f.env.XDG_STATE_HOME, "toolbox", "drafts")

export function trustedClient(f: CurationFixture, actor: Actor, beforeReplace?: () => void) {
  return (input: Body) => Effect.runPromise(executeDraft({ v: 1, ...input }, actor, () => "a".repeat(64)).pipe(
    Effect.provideService(DraftStorage, localStorage(draftDir(f), beforeReplace ? { beforeReplace } : {})),
    Effect.provide(DraftCatalog.layer),
    Effect.provide(Store.layer(Option.some(f.collection))),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: f.env }))),
    Effect.provide(NodeServices.layer),
    Effect.catch((error) => error instanceof DraftFault ? Effect.succeed(error.reply()) : Effect.die(error))
  ))
}

const args = (input: Body) => ["draft", JSON.stringify({ v: 1, ...input }), "--json"]
export const command = (f: CurationFixture, input: Body, ...flags: string[]) => f.run([...args(input), ...flags])

/** Every simulated agent call starts a new process and uses the public JSON command. */
export function simulatedAgent(f: CurationFixture) {
  return <A>(input: Body) => JSON.parse(command(f, input).stdout) as A
}

const run = promisify(execFile)
export async function agentProcess<A>(f: CurationFixture, input: Body) {
  const stdout = await run(process.execPath, [TBX, ...args(input), "--store", f.collection], {
    env: { ...process.env, ...f.env }
  }).then((result) => result.stdout, (failure: { stdout: string }) => failure.stdout)
  return JSON.parse(stdout) as A
}
