import { Schema } from "effect"
import { CliError } from "effect/cli"

/** A project file exists but cannot be read or does not have the expected shape. */
export class ProjectFileInvalid extends Schema.TaggedError<ProjectFileInvalid>()("ProjectFileInvalid", {
  file: Schema.String,
  reason: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `${this.file}: ${this.reason}`
  }
}

/** The --project folder does not exist. */
export class ProjectMissing extends Schema.TaggedError<ProjectMissing>()("ProjectMissing", {
  project: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `project directory does not exist: ${this.project}`
  }
}

export class NoPin extends Schema.TaggedError<NoPin>()("NoPin", {
  project: Schema.String
}) {
  override get [CliError.userMessage]() {
    return `no toolbox pin in ${this.project}; \`tbx skills --toolbox <name>\` shows a toolbox from the store`
  }
}
