// Fails when the bundle outgrows its budget (decision of 2026-11-27: measure, then budget; raised 2026-12-16 for the draft view).
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"

const BUDGET = { minified: 1_100_000, gzip: 380_000 }
const bytes = readFileSync(new URL("../dist/tbx.mjs", import.meta.url))
const size = { minified: bytes.length, gzip: gzipSync(bytes).length }
console.log(`dist/tbx.mjs: ${size.minified} bytes minified (budget ${BUDGET.minified}), ${size.gzip} gzipped (budget ${BUDGET.gzip})`)
if (size.minified > BUDGET.minified || size.gzip > BUDGET.gzip) {
  console.error("over budget")
  process.exit(1)
}
