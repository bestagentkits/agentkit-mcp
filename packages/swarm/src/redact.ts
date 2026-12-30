import { VENDOR_KEY } from './credentials.js';
import { withoutSecrets } from './secrets.js';

const SECRET = '[secret removed]';
const VENDOR = new RegExp(`\\b(?:${VENDOR_KEY})`, 'g');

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
 * Text without the credentials that are known by their shape: private keys, keys and tokens of known
 * prefixes, JSON Web Tokens and passwords in URLs. A secret without such a shape stays. Clip only
 * afterwards, so that no secret is cut in half and missed.
 */
export function redactSecrets(text: string): string {
  const clean = withoutSecrets(withoutUrlPasswords(text)).replace(VENDOR, SECRET);
  return clean.includes('eyJ') ? clean.replace(/[\w.-]+/g, withoutJwt) : clean;
}
