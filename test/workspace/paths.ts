// Where the testing workspace reads and writes (docs/design/testing-workspace.md). Results are never committed.
import path from "node:path"

export const repo = path.resolve(import.meta.dirname, "../..")
export const workspace = import.meta.dirname
export const results = path.join(repo, "test/.results")
export const journeys = { candidate: path.join(results, "journeys/candidate"), baseline: path.join(results, "journeys/baseline") }
export const agents = path.join(results, "agents")
/** The workstation's bundled page, built by its server. */
export const workstationBuild = path.join(results, "workstation")
