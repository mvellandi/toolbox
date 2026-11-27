// Vendor adapters (docs/design/adapters.md): one vendor's member API as data. The CLI's own
// adapters are bundled from adapters/; a collection's adapters/<id>.json wins for its id.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { CliError } from "effect/cli"
import aiforui from "../../adapters/aiforui.json" with { type: "json" }
import interfacecraft from "../../adapters/interfacecraft.json" with { type: "json" }

const Encoding = Schema.Literals(["utf8", "base64"])

export const Adapter = Schema.Struct({
  format: Schema.Literal(1),
  id: Schema.String,
  vendor: Schema.Struct({ name: Schema.String, home: Schema.String }),
  installer: Schema.optionalKey(Schema.Struct({ package: Schema.String, version: Schema.String, read: Schema.String })),
  request: Schema.Struct({
    url: Schema.String,
    query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  }),
  response: Schema.Struct({
    skills: Schema.String,
    name: Schema.String,
    files: Schema.String,
    path: Schema.String,
    content: Schema.String,
    encoding: Schema.Union([Encoding, Schema.Struct({ field: Schema.String, default: Encoding })]),
    unavailable: Schema.optionalKey(Schema.Struct({ list: Schema.String, text: Schema.String }))
  })
})
export type Adapter = typeof Adapter.Type

export class AdapterInvalid extends Schema.TaggedError<AdapterInvalid>()("AdapterInvalid", {
  id: Schema.String,
  origin: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `adapter ${this.id} (${this.origin}): ${this.reason}`
  }
}

export class UnknownAdapter extends Schema.TaggedError<UnknownAdapter>()("UnknownAdapter", {
  id: Schema.String,
  known: Schema.Array(Schema.String)
}) {
  override get [CliError.userMessage]() {
    return `unknown adapter ${this.id} (known: ${this.known.join(", ")})`
  }
}

const TOKEN = "{token}"
const count = (s: string) => s.split(TOKEN).length - 1

/** Rules a schema cannot say: https, a fixed host, `{token}` exactly once in a header or query value. */
export const adapterProblems = (a: Adapter): Array<string> => {
  const problems: Array<string> = []
  let url: URL | undefined
  try {
    url = new URL(a.request.url)
  } catch {
    problems.push("request.url is not a URL")
  }
  if (url && url.protocol !== "https:") problems.push("request.url must use https")
  if (a.request.url.includes(TOKEN)) problems.push("{token} may not be in request.url (put it in a header or query value)")
  if (url && (url.search || url.hash)) problems.push("request.url may not carry a query or fragment (use request.query)")
  const values = [...Object.values(a.request.query ?? {}), ...Object.values(a.request.headers ?? {})]
  const n = values.reduce((sum, v) => sum + count(v), 0) + Object.keys({ ...a.request.query, ...a.request.headers }).reduce((s, k) => s + count(k), 0)
  if (n !== 1) problems.push(`{token} must appear exactly once in a header or query value (found ${n})`)
  try {
    if (new URL(a.vendor.home).protocol !== "https:") problems.push("vendor.home must use https")
  } catch {
    problems.push("vendor.home is not a URL")
  }
  return problems
}

const decode = (id: string, origin: string, value: unknown) =>
  Schema.decodeUnknownEffect(Adapter, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError((e) => new AdapterInvalid({ id, origin, reason: e.message })),
    Effect.flatMap((a) => {
      const problems = [...adapterProblems(a), ...(a.id === id ? [] : [`its id is ${a.id}`])]
      return problems.length ? Effect.fail(new AdapterInvalid({ id, origin, reason: problems.join("; ") })) : Effect.succeed(a)
    })
  )

const BUNDLED: Readonly<Record<string, unknown>> = { aiforui, interfacecraft }

/** The adapter for `id`: the collection's own when it has one (`collectionRoot`), else the CLI's. */
export const loadAdapter = Effect.fnUntraced(function*(id: string, collectionRoot: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (Option.isSome(collectionRoot) && /^[a-z0-9][a-z0-9-]*$/.test(id)) {
    const file = path.join(collectionRoot.value, "adapters", `${id}.json`)
    if (yield* fs.exists(file)) {
      const text = yield* fs.readFileString(file).pipe(Effect.mapError((e) => new AdapterInvalid({ id, origin: "collection", reason: e.message })))
      const json = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => new AdapterInvalid({ id, origin: "collection", reason: "not JSON" }) })
      return { adapter: yield* decode(id, "collection", json), origin: "collection" as const }
    }
  }
  const bundled = BUNDLED[id]
  if (bundled === undefined) return yield* new UnknownAdapter({ id, known: Object.keys(BUNDLED) })
  return { adapter: yield* decode(id, "tbx", bundled), origin: "tbx" as const }
})

export const bundledAdapterIds = Object.keys(BUNDLED)

/** The lines `tbx` prints about a vendor: at `source add --api` and when a token is refused. */
export const vendorLines = (a: Adapter) => [
  `Vendor: ${a.vendor.name}, ${a.vendor.home}`,
  "This adapter is an unofficial convenience, not affiliated with the vendor. Buy your own membership there and use",
  "your own token: tbx keeps it in your credential store and sends it only to the host you approve."
]
