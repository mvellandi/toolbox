// Fixed Git dates, so the fixture's commits (and the hashes recordings show) are the same on every capture.
// Imported before test/fixtures.ts, which reads the environment when it loads.
process.env.GIT_AUTHOR_DATE = "2026-11-01T12:00:00Z"
process.env.GIT_COMMITTER_DATE = "2026-11-01T12:00:00Z"
