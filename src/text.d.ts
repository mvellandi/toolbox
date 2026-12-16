// Markdown files imported as text (esbuild's text loader, build.mjs): the agent skills.
declare module "*.md" {
  const text: string
  export default text
}

// Any file imported as text with a `?text` suffix (build.mjs): the draft view's assets.
declare module "*?text" {
  const text: string
  export default text
}

// A browser entry bundled and imported as text with a `?browser` suffix (build.mjs): the draft view.
declare module "*?browser" {
  const text: string
  export default text
}
