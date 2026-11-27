// A problem found in a folder, a file or a collection: the one type that every check returns, so
// that every command reports problems the same way (as text, or as JSON with --json).
import type { SchemaError } from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"

export interface Problem {
  readonly severity: "error" | "warning"
  /** Where, relative to what was checked (a folder, or the collection); empty for the thing itself. */
  readonly path: string
  readonly message: string
}

export const error = (path: string, message: string): Problem => ({ severity: "error", path, message })
export const warning = (path: string, message: string): Problem => ({ severity: "warning", path, message })

export const errors = (ps: ReadonlyArray<Problem>) => ps.filter((p) => p.severity === "error")
export const warnings = (ps: ReadonlyArray<Problem>) => ps.filter((p) => p.severity === "warning")

/** Problems of something inside `prefix`, with their paths made relative to the outer folder. */
export const under = (prefix: string, ps: ReadonlyArray<Problem>): Array<Problem> =>
  ps.map((p) => ({ ...p, path: p.path ? `${prefix}/${p.path}` : prefix }))

/** One line: `error: skills/x/SKILL.md: description: must not be empty`. */
export const render = (p: Problem) => `${p.severity}: ${p.path ? `${p.path}: ` : ""}${p.message}`

const standard = SchemaIssue.makeFormatterStandardSchemaV1()

/** A schema decoding failure as problems, one per failed field (`name: ...`). */
export const fromSchemaError = (e: SchemaError, path: string, severity: Problem["severity"] = "error"): Array<Problem> =>
  standard(e.issue).issues.map((i) => {
    const at = (i.path ?? []).map((k) => String(typeof k === "object" && k !== null && "key" in k ? k.key : k)).join(".")
    const message = i.message === "Missing key" ? "missing" : i.message === "Expected no excess property" ? "not allowed here" : i.message
    return { severity, path, message: at ? `${at}: ${message}` : message }
  })
