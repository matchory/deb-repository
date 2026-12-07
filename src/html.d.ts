// .html files are bundled as text (wrangler.jsonc rules; the test runner's loader in vitest.config.ts).
declare module "*.html" {
  const text: string;
  export default text;
}
