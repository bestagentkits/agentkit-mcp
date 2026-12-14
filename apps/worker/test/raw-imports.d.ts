/** Vite's `?raw` imports: a file's text as the default export (used to read wrangler.jsonc). */
declare module '*?raw' {
  const text: string;
  export default text;
}
