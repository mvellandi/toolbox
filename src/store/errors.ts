import { Schema } from "effect"
import { CliError } from "effect/cli"

export class StoreNotFound extends Schema.TaggedError<StoreNotFound>()("StoreNotFound", {
  tried: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `no toolbox store found (${this.tried}); pass --store <dir> or set TOOLBOX_STORE`
  }
}

/** A store file exists but cannot be read or does not have the expected shape. */
export class StoreFileInvalid extends Schema.TaggedError<StoreFileInvalid>()("StoreFileInvalid", {
  file: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `${this.file}: ${this.reason}`
  }
}

export class UnknownToolbox extends Schema.TaggedError<UnknownToolbox>()("UnknownToolbox", {
  name: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `unknown toolbox: ${this.name} (see \`tbx list\`)`
  }
}

export class CatalogMissing extends Schema.TaggedError<CatalogMissing>()("CatalogMissing", {}) {
  override get [CliError.userMessage]() {
    return "no CATALOG.md in the store"
  }
}
