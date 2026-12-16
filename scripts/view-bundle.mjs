// The draft view's browser bundle (src/draft/view/main.ts), as text: embedded in dist/tbx.mjs by build.mjs,
// and served from source by the testing workspace.
import { build } from "esbuild"

export async function bundleView(entry = new URL("../src/draft/view/main.ts", import.meta.url).pathname) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, metafile: true,
    platform: "browser", format: "esm", target: "es2023", minify: true, legalComments: "none"
  })
  return { code: result.outputFiles[0].text, metafile: result.metafile }
}
