// Bundles the CLI into one file with no runtime npm dependencies: dist/tbx.mjs.
import { build } from "esbuild"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

// `import x from "./file.js?text"`: the file's contents as a string (the draft view's assets).
const asText = {
  name: "text-suffix",
  setup(b) {
    b.onResolve({ filter: /\?text$/ }, (args) => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -5)), namespace: "text" }))
    b.onLoad({ filter: /.*/, namespace: "text" }, (args) => ({ contents: readFileSync(args.path, "utf8"), loader: "text" }))
  }
}

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const result = await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/tbx.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.19",
  minify: true,
  legalComments: "eof",
  metafile: true,
  loader: { ".md": "text" },
  plugins: [asText],
  define: { TBX_VERSION: JSON.stringify(pkg.version) },
  banner: {
    js: [
      "#!/usr/bin/env node",
      // Some bundled CommonJS code calls require() for Node built-ins.
      'import { createRequire as __tbxCreateRequire } from "node:module"; const require = __tbxCreateRequire(import.meta.url);'
    ].join("\n")
  }
})
// The model reviewer's provider, loaded only by `upgrade --review` with a configured provider
// (src/curation/reviewer.ts): too large for the main bundle's budget, and no other command needs it.
const review = await build({
  entryPoints: ["src/review/model.ts"],
  outfile: "dist/tbx-review.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.19",
  minify: true,
  legalComments: "eof",
  metafile: true,
  banner: { js: 'import { createRequire as __tbxCreateRequire } from "node:module"; const require = __tbxCreateRequire(import.meta.url);' }
})
// Licenses of the npm packages inside the bundles, shipped next to them.
const packages = new Set()
for (const input of [...Object.keys(result.metafile.inputs), ...Object.keys(review.metafile.inputs)]) {
  const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//)
  if (m) packages.add(m[1])
}
const notices = [...packages].sort().map((name) => {
  const dir = `node_modules/${name}`
  const meta = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"))
  const file = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"].find((f) => existsSync(`${dir}/${f}`))
  const extra = existsSync(`${dir}/THIRD_PARTY_NOTICES.md`) ? `\n${readFileSync(`${dir}/THIRD_PARTY_NOTICES.md`, "utf8")}` : ""
  return `${name}@${meta.version} (${meta.license})\n\n${file ? readFileSync(`${dir}/${file}`, "utf8").trim() : "(no license file)"}${extra}`
})
writeFileSync("dist/THIRD_PARTY_LICENSES.txt", `The bundles dist/tbx.mjs and dist/tbx-review.mjs include these packages.\n\n${notices.join(`\n\n${"-".repeat(72)}\n\n`)}\n`)

if (process.argv.includes("--analyze")) {
  const { analyzeMetafile } = await import("esbuild")
  console.log(await analyzeMetafile(result.metafile, { verbose: false }))
}
