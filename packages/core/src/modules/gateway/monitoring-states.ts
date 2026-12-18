/** Connection monitoring states (ADR 0031), shared by the impact view and its OpenAPI schema. */

/**
 * How a connection stands, from what the gateway recorded:
 * - `healthy`: its last check answered and its credential is not about to lapse;
 * - `unchecked`: never checked yet, so neither healthy nor failed;
 * - `unreachable`: the upstream did not answer (timeout or transport failure), reported apart from
 *   a failure because the service may only be offline;
 * - `auth_failed`: the upstream rejected the stored credential or its authorization failed;
 * - `credential_expired` / `credential_expiring`: an OAuth grant that cannot renew itself has
 *   expired or expires within the owner's `auth_expiring` threshold;
 * - `service_failed`: the upstream answered but failed otherwise (protocol, size, internal error),
 *   or the gateway's destination policy refused its address (`blocked_destination`), which needs
 *   the owner's attention as a failure does;
 * - `unknown`: what the gateway recorded does not tell (for example a scheduled limit stopped the
 *   only checks since the connection was added, or the last check ended `renewal_busy` because
 *   another runtime held the OAuth renewal lease, or `cancelled`, neither of which says anything
 *   about the upstream);
 * - `disabled`: the owner turned it off.
 */
export const MONITORED_STATES = [
  'healthy',
  'unchecked',
  'unreachable',
  'auth_failed',
  'credential_expired',
  'credential_expiring',
  'service_failed',
  'unknown',
  'disabled',
] as const;
export type MonitoredState = (typeof MONITORED_STATES)[number];

/** The class of a state: failure is kept apart from offline, unknown and never-checked. */
export const MONITORED_CATEGORIES = ['healthy', 'warning', 'failing', 'offline', 'unknown', 'disabled'] as const;
export type MonitoredCategory = (typeof MONITORED_CATEGORIES)[number];

/** What the gateway knows of a connection's credential. */
export const CREDENTIAL_STATES = ['none', 'valid', 'expiring', 'expired', 'rejected', 'unknown'] as const;
export type CredentialState = (typeof CREDENTIAL_STATES)[number];
