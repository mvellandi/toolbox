// Markdown files imported as text (esbuild's text loader, build.mjs): the agent skills.
declare module "*.md" {
  const text: string
  export default text
}
