// The committed pin, `.agents/toolbox.json`. Decoded tolerantly: unknown fields are ignored.
import { Schema } from "effect"

const Names = Schema.Array(Schema.String)

/** One toolbox (`toolbox`) or several (`toolboxes`), project servers, and the AGENTS.md section. */
export const Pin = Schema.Struct({
  toolbox: Schema.optionalKey(Schema.String),
  toolboxes: Schema.optionalKey(Names),
  mcp: Schema.optionalKey(Names),
  agentsMd: Schema.optionalKey(Schema.Boolean)
})
export type Pin = typeof Pin.Type

/** A pin names one toolbox or several; both read as a list. */
export const toolboxList = (o: { readonly toolbox?: string; readonly toolboxes?: ReadonlyArray<string> } | null): ReadonlyArray<string> =>
  o?.toolboxes ?? (o?.toolbox ? [o.toolbox] : [])
