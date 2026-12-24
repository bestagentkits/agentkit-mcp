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
