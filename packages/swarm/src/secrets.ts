/**
 * Credentials of well-known shape. A secret without such a shape is not found. `live-output.ts` also lists how
 * each of these begins.
 */
const SECRETS = [
  // With the key itself, up to its end or to the end of the text.
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{35}/,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/,
  /\bsk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{20,}/,
  /\bsk-[A-Za-z0-9]{32,}/,
  /\bnpm_[A-Za-z0-9]{36}/,
  /\bakgw_[A-Za-z0-9_-]{20,}/,
];

export function holdsSecret(text: string): boolean {
  return SECRETS.some((pattern) => pattern.test(text));
}

export function withoutSecrets(text: string): string {
  return SECRETS.reduce((left, pattern) => left.replace(new RegExp(pattern, 'g'), '[secret removed]'), text);
}

/**
 * Where a word starts in text that still carries its escapes: after a JSON escape such as `\n`, or after a
 * percent escape such as `%3D`, also an escaped one. A plain `\b` sees the escape's last letter as part of the word.
 */
export const ESCAPED_WORD_START = String.raw`(?:\b|(?<=\\[bfnrt]|\\u[0-9a-fA-F]{4}|%(?:25){0,4}[0-9a-fA-F]{2}))`;
const ESCAPED = SECRETS.map(
  ({ source }) =>
    new RegExp(
      source.replace(/^\\b/, () => ESCAPED_WORD_START),
      'g',
    ),
);

/** `withoutSecrets`, also for a secret that directly follows an escape. */
export function withoutEscapedSecrets(text: string): string {
  return ESCAPED.reduce((left, pattern) => left.replace(pattern, '[secret removed]'), text);
}

/**
 * For text in which a secret may be joined to what stands around it, because something between them was removed.
 * It finds a shape in the middle of a word too, and removes the rest of the word, where a second secret may have
 * lost its beginning to the first. That is too much for a text in which nothing is missing.
 */
const JOINED = SECRETS.map(({ source }) => new RegExp(`(?:${source.replaceAll('\\b', '')})[\\w-]*`, 'g'));

export function withoutJoinedSecrets(text: string): string {
  return JOINED.reduce((left, pattern) => left.replace(pattern, '[secret removed]'), text);
}
