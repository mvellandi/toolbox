// The draft view's files, embedded in the bundle as text (build.mjs: imports ending in `?text`).
import app from "./view/app.js?text"
import page from "./view/index.html?text"
import style from "./view/style.css?text"
import type { ViewAssets } from "./server.ts"

export const viewAssets: ViewAssets = new Map([
  ["/", [page, "text/html; charset=utf-8"]],
  ["/app.js", [app, "text/javascript; charset=utf-8"]],
  ["/style.css", [style, "text/css; charset=utf-8"]]
])
