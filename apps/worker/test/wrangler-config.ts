// Vite's raw import: the file's text, as wrangler reads it.
import wranglerText from '../wrangler.jsonc?raw';

/** Strips JSONC comments and trailing commas outside string literals, then parses. */
function parseJsonc(text: string): Record<string, unknown> {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export type Vars = Record<string, string>;
export const wrangler = parseJsonc(wranglerText) as {
  vars: Vars;
  env: Record<string, { vars: Vars }>;
};
export const staging = wrangler.env.staging?.vars as Vars;
export const production = wrangler.env.production?.vars as Vars;
