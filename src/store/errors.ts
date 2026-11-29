import { Schema } from "effect"
import { CliError } from "effect/cli"

export class StoreNotFound extends Schema.TaggedError<StoreNotFound>()("StoreNotFound", {
  tried: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `No collection yet (looked in ${this.tried}). A curated one is available: \`tbx import tbx\`. Or start empty with \`tbx collection init --dir <dir>\`. (Elsewhere: --store <dir>, or TOOLBOX_COLLECTION.)`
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

export class FormatUnsupported extends Schema.TaggedError<FormatUnsupported>()("FormatUnsupported", {
  root: Schema.String,
  format: Schema.Unknown
}) {
  override get [CliError.userMessage]() {
    return `${this.root}: collection format ${String(this.format)}; this tbx reads format 1 (update tbx)`
  }
}

/** A plugin made from a recipe whose current build is not in the cache. */
export class PluginNotBuilt extends Schema.TaggedError<PluginNotBuilt>()("PluginNotBuilt", {
  name: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `plugin ${this.name} is not built for its current recipe; run \`tbx build\``
  }
}
