/** How a connection URL asks for transport security. `undefined` keeps the verified default. */
export type TlsMode = 'disable' | 'prefer' | 'unverified' | 'verify-ca' | 'verify-full';

const modes: Record<string, TlsMode> = {
  disable: 'disable',
  disabled: 'disable',
  allow: 'prefer',
  prefer: 'prefer',
  preferred: 'prefer',
  // Encrypted without a certificate check, and never retried in plain text.
  'no-verify': 'unverified',
  // `require` stays verified, as node-postgres reads it and as stored connections rely on.
  require: 'verify-full',
  required: 'verify-full',
  'verify-full': 'verify-full',
  verify_identity: 'verify-full',
  'verify-ca': 'verify-ca',
  verify_ca: 'verify-ca',
};

/**
 * Reads the spellings providers put in SQL URLs: `sslmode` (libpq), `ssl-mode` (MySQL),
 * `ssl` and `sslaccept`. Other options are ignored: nothing from the URL reaches a driver.
 * Returns null for a mode name that does not exist.
 */
export function sqlTlsMode(url: URL): TlsMode | null | undefined {
  const named = url.searchParams.get('sslmode') ?? url.searchParams.get('ssl-mode');
  if (named !== null) return Object.hasOwn(modes, named.toLowerCase()) ? modes[named.toLowerCase()] : null;
  const ssl = url.searchParams.get('ssl')?.toLowerCase();
  if (ssl === 'false' || ssl === '0') return 'disable';
  if (url.searchParams.get('sslaccept') === 'accept_invalid_certs') return 'unverified';
  return ssl === undefined ? undefined : 'verify-full';
}
