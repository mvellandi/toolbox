// Writes schemas/<kind>.schema.json from the Effect schemas of the collection files, so that an
// editor completes and checks a hand edit. With --check, fails when a written file is out of date.
import fs from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { Recipe } from "../src/store/recipe.ts"
import { schemaUrl, ServerDefinition, SourcesFile, ToolboxDefinition } from "../src/store/schema.ts"
import type { CollectionFileKind } from "../src/store/schema.ts"
import { CollectionFile } from "../src/store/store.ts"
import { CatalogCategories, CatalogEntry, CatalogOverlap, CatalogUpstream } from "../src/store/catalog-schema.ts"

// Closed objects catch a misspelled key, except in server files, whose server entry tbx models only in part.
const files: Array<[CollectionFileKind, Schema.Top, string]> = [
  ["collection", CollectionFile, "toolbox-collection.json: the collection's format, id and name"],
  ["toolbox", ToolboxDefinition, "toolboxes/<name>.json: a toolbox, a named list of plugins"],
  ["recipe", Recipe, "plugins/<name>/recipe.json: which upstream folders a plugin takes, and its adjustments"],
  ["sources", SourcesFile, "sources.json: the sources a collection takes parts from"],
  ["server", ServerDefinition, "servers/<id>.json: a project-level MCP server"],
  ["catalog-entry", CatalogEntry, "catalog/<id>/entry.json: a cataloged source, its parts, reviews and decisions"],
  ["catalog-upstream", CatalogUpstream, "catalog/<id>/upstream.json: what tbx observed of a source at a commit (written by tbx only)"],
  ["catalog-categories", CatalogCategories, "catalog/categories.json: the catalog's categories"],
  ["catalog-overlap", CatalogOverlap, "catalog/overlaps/<job>.json: one comparison across parts of several entries"]
]
const dir = path.resolve(import.meta.dirname, "..", "schemas")
const check = process.argv.includes("--check")
const stale: Array<string> = []
for (const [kind, schema, title] of files) {
  const doc = Schema.toJsonSchemaDocument(schema, { onExcessProperty: kind === "server" ? "ignore" : "error" })
  const out = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: schemaUrl(kind),
    title,
    ...doc.schema,
    ...(Object.keys(doc.definitions).length && { $defs: doc.definitions })
  }
  const text = JSON.stringify(out, null, 2) + "\n"
  const file = path.join(dir, `${kind}.schema.json`)
  if (check) {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) stale.push(path.relative(process.cwd(), file))
  } else fs.writeFileSync(file, text)
}
if (stale.length) {
  console.error(`JSON Schemas out of date (run \`npm run schemas\`):\n  ${stale.join("\n  ")}`)
  process.exit(1)
}
console.log(check ? `JSON Schemas: ${files.length} up to date` : `Wrote ${files.length} JSON Schemas to schemas/`)
