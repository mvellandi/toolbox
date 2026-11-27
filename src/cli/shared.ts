import { Flag } from "effect/cli"

export const store = Flag.String("store").pipe(
  Flag.withDescription("Store folder (default: TOOLBOX_STORE, else ~/toolboxes)"),
  Flag.optional
)

export const project = Flag.String("project").pipe(
  Flag.withDescription("Project folder (default: the current folder)"),
  Flag.withDefault(".")
)

export const json = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false))
