// Matched against the name in snake_case. It unticks fields in the setup preset, and hides them
// from a connection that shares every table, where no person reviews the columns. A name filter is
// not a guarantee: the database login is the boundary.
const sensitive = new RegExp(
  [
    'pass(word|wd|phrase|code|port|key)|(^|_)(pass|pw)(_|$)|pwd|pswd|secret|credential|hash|salt|mnemonic',
    '(seed|recovery)_?phrase|(user|login|oauth|csrf|verification|remember|personal)_?tokens',
    '(security|auth|oauth|otp|pin)_?code|(^|_)(cvv2|cvc2|pat|cookies)(_|$)|social_?security|card_?(no|num)(_|$)|cc_?num',
    'token(?!s)|^tokens$|(api|access|refresh|auth|session|bearer|reset|push|device|recovery|id|verify|invitation)_?tokens',
    '(api|access|auth|signing|encryption|session|master|license|private)_?key|private_?pem|session_?id',
    '(^|_)(keys?|otps?|totp|mfa|cvv|cvc|ssn|pins?|sid|jwt|dsn|iban|pan|pem|cookie|bearer|authorization)(_|$)',
    'bank_?account|account_?number|routing_?number|credit_?card|cc_?number|tax_?id|security_?answer',
    '(recovery|backup|reset|verification|invite)_?codes?|magic_?link|card_?number|national_?id',
    'conn(ection)?_?(str|string|url|uri)|(database|db|redis|mongo(db)?|amqp)_?ur[il]|webhook_?url',
  ].join('|'),
);
/** Whether a column name looks like it holds a password, token or key. */
export const isSecretField = (name: string) =>
  sensitive.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
