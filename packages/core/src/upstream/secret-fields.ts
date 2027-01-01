// Matched against the name in snake_case. A convenience for the preset, not a boundary.
const sensitive = new RegExp(
  [
    'pass(word|wd|phrase|code|port)|(^|_)(pass|pw)(_|$)|pwd|secret|credential|hash|salt|mnemonic|seed_?phrase',
    'token(?!s)|^tokens$|(api|access|refresh|auth|session|bearer|reset|push|device|recovery|id|verify|invitation)_?tokens',
    '(api|access|auth|signing|encryption|session|master|license|private)_?key|private_?pem|session_?id',
    '(^|_)(keys?|otps?|totp|mfa|cvv|cvc|ssn|pins?|sid|jwt|dsn|iban|pan|pem|cookie|bearer|authorization)(_|$)',
    'bank_?account|account_?number|routing_?number|credit_?card|cc_?number|tax_?id|security_?answer',
    '(recovery|backup|reset|verification|invite)_?codes?|magic_?link|card_?number|national_?id',
    'conn(ection)?_?(str|string|url|uri)|(database|db)_?url|webhook_?url',
  ].join('|'),
);
/** Whether a column name looks like it holds a password, token or key. */
export const isSecretField = (name: string) =>
  sensitive.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
