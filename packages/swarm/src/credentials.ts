import { holdsSecret } from './secrets.js';

/** Shortest JWT segment after the `eyJ` header prefix, and of the payload and signature. */
export const MIN_JWT_SEGMENT = 4;

/**
 * API keys and tokens recognisable by their prefix: this gateway's own (`akgw_` verification tokens,
 * `akema_` access tokens, `akemacs_` client secrets, `akemalc_` link codes) and common vendors'
 * (`sk-`/`sk_live_` style, GitHub, GitLab, Slack, AWS access key ids, Google API keys).
 */
export const VENDOR_KEY =
  '(?:akgw|akema|akemacs|akemalc)_[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}';

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;

/*
 * The check below reads whole files, up to the largest one stored here, that may be one unbroken run.
 * An unbounded repetition over such a run overflows the stack of the regular expression engine, so
 * every repetition is bounded: the shortest key is enough to find one.
 */
const VENDOR_KEY_START = new RegExp(`\\b(?:${VENDOR_KEY.replaceAll(',}', '}')})`);
/** Longest piece after `sk-` looked at in one go, and how much of it is looked at again after that. */
const MAX_SK_PIECE = 256;
const SK_OVERLAP = 64;

/**
 * An `sk-` key. Class names and other words start with `sk-` too, so what follows must look random:
 * digits with both cases, or 24 letters and digits in a row.
 */
function holdsSkKey(text: string): boolean {
  const pattern = new RegExp(`\\bsk-([A-Za-z0-9_-]{16,${MAX_SK_PIECE}})`, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const piece = match[1] ?? '';
    if (/[0-9]/.test(piece) && /[a-z]/.test(piece) && /[A-Z]/.test(piece)) return true;
    if (piece.split(/[_-]/).some((part) => part.length >= 24 && /[0-9]/.test(part))) return true;
    if (piece.length === MAX_SK_PIECE) pattern.lastIndex -= SK_OVERLAP;
  }
  return false;
}

/** Where the run of base64url characters starting at `at` ends. */
function segmentEnd(text: string, at: number, longest = Number.POSITIVE_INFINITY): number {
  let end = at;
  while (end < text.length && end - at < longest && /[A-Za-z0-9_-]/.test(text[end] ?? '')) end += 1;
  return end;
}

/** The tokens the gateway redacts, found in one pass over text of any length. */
function holdsJwt(text: string): boolean {
  for (let at = text.indexOf('eyJ'); at >= 0; ) {
    if (at > 0 && /[A-Za-z0-9_]/.test(text[at - 1] ?? '')) {
      at = text.indexOf('eyJ', at + 1);
      continue;
    }
    // The earliest start has the longest header, so nothing else in this segment can match either.
    const header = segmentEnd(text, at);
    if (header - at >= 3 + MIN_JWT_SEGMENT && text[header] === '.') {
      const payload = segmentEnd(text, header + 1);
      if (payload - header > MIN_JWT_SEGMENT && text[payload] === '.') {
        if (segmentEnd(text, payload + 1, MIN_JWT_SEGMENT) - payload > MIN_JWT_SEGMENT) return true;
      }
    }
    at = text.indexOf('eyJ', header);
  }
  return false;
}

/**
 * Whether text holds something that is a credential by its very shape: a private key, a vendor's
 * prefixed key or a JSON Web Token. It cannot find a password or a key without a known shape. The
 * work grows with the length of the text and nothing else.
 */
export function holdsObviousSecret(text: string): boolean {
  return PRIVATE_KEY.test(text) || VENDOR_KEY_START.test(text) || holdsSkKey(text) || holdsJwt(text);
}

/** Check the whole diff before splitting it up. Changing even one byte would break recovery. */
export function canKeepPatch(bytes: Uint8Array): boolean {
  try {
    const patch = new TextDecoder().decode(bytes);
    return !holdsObviousSecret(patch) && !holdsSecret(patch);
  } catch {
    return false;
  }
}
