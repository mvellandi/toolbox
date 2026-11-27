import { Flag } from "effect/cli"

export const store = Flag.String("store").pipe(
  Flag.withDescription("Collection folder (default: TOOLBOX_COLLECTION, the config file, ~/toolbox-collection, else ~/toolboxes)"),
  Flag.optional
)

export const project = Flag.String("project").pipe(
  Flag.withDescription("Project folder (default: the current folder)"),
  Flag.withDefault(".")
)

export const json = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false))
