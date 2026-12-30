import { VENDOR_KEY } from './credentials.js';
import { ESCAPED_WORD_START, withoutEscapedSecrets } from './secrets.js';

const SECRET = '[secret removed]';
const VENDOR = new RegExp(`${ESCAPED_WORD_START}(?:${VENDOR_KEY})`, 'g');

/**
 * A terminal control sequence: colours and cursor moves (CSI), titles and links (OSC), and the short ones. Every
 * part is bounded, so that a long unfinished one costs no more than other text.
 */
const ANSI = new RegExp(
  String.raw`\u001b(?:\[[0-?]{0,64}[ -/]{0,8}[@-~]|\][^\u0007\u001b]{0,2048}(?:\u0007|\u001b\\)|[ -/]{0,8}[0-~])`,
  'g',
);

/** The password in a URL. */
export function withoutUrlPasswords(text: string): string {
  return text.includes('://') ? text.replace(/(:\/\/[^\s/:]*:)[^\s/]*@/g, `$1${SECRET}@`) : text;
}

/** A JSON Web Token in one run of word characters. By hand, as a pattern for it takes far too long on text that nearly matches. */
export function withoutJwt(run: string): string {
  for (let at = run.indexOf('eyJ'); at >= 0; at = run.indexOf('eyJ', at + 1)) {
    const dot = run.indexOf('.', at);
    if (dot < 0 || run.length - dot <= 10) return run;
    if (dot - at >= 10) return run.slice(0, at) + SECRET;
  }
  return run;
}

/**
 * Text without terminal control sequences, which could hide where a secret begins, and without the credentials
 * that are known by their shape: private keys, keys and tokens of known prefixes, JSON Web Tokens and passwords
 * in URLs. A secret without such a shape stays. Clip only
 * afterwards, so that no secret is cut in half and missed. A secret right after a JSON or percent escape is
 * found too, so the text may be encoded.
 */
export function redactSecrets(text: string): string {
  const plain = text.includes('\u001b') ? text.replace(ANSI, '') : text;
  const clean = withoutEscapedSecrets(withoutUrlPasswords(plain)).replace(VENDOR, SECRET);
  return clean.includes('eyJ') ? clean.replace(/[\w.-]+/g, withoutJwt) : clean;
}

/**
 * A value as JSON with every string in it cleaned before it is encoded, and the whole cleaned again for what
 * spans more than one string, as object keys or a private key do.
 */
export function redactedJson(value: unknown, clean: (text: string) => string): string {
  const json = JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? clean(item) : item));
  return clean(json ?? '');
}

/** Cleans a text that may hold JSON. It keeps its own layout unless one of its strings had a secret. */
export function redactedText(text: string, clean: (text: string) => string): string {
  if (/^\s*[[{]/.test(text)) {
    try {
      let found = false;
      const json = JSON.stringify(JSON.parse(text), (_key, item: unknown) => {
        if (typeof item !== 'string') return item;
        const cleaned = clean(item);
        found ||= cleaned !== item;
        return cleaned;
      });
      if (found) return clean(json);
    } catch {
      // Not JSON after all.
    }
  }
  return clean(text);
}
