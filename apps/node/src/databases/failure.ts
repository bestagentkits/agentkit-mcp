/** Why a connection failed, as a fixed word. Driver messages can carry hosts and logins: they stay here. */
export type FailureReason = 'dns' | 'network' | 'tls' | 'auth' | 'database_missing' | 'permission';

const byCode: Record<string, FailureReason> = {
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  ECONNREFUSED: 'network',
  ECONNRESET: 'network',
  ETIMEDOUT: 'network',
  EHOSTUNREACH: 'network',
  ENETUNREACH: 'network',
  EGRESS_BLOCKED: 'network',
  PROTOCOL_CONNECTION_LOST: 'network',
  HANDSHAKE_NO_SSL_SUPPORT: 'tls',
  HANDSHAKE_SSL_ERROR: 'tls',
  '28P01': 'auth',
  '28000': 'auth',
  ER_ACCESS_DENIED_ERROR: 'auth',
  '18': 'auth',
  '3D000': 'database_missing',
  ER_BAD_DB_ERROR: 'database_missing',
  '42501': 'permission',
  ER_DBACCESS_DENIED_ERROR: 'permission',
  '13': 'permission',
};

/** Node, Workers and the three drivers word the same failures differently and often without a code. */
const byMessage: [RegExp, FailureReason][] = [
  [/certificate|self[- ]signed|\bssl\b|\btls\b|handshake/i, 'tls'],
  // Workers report a certificate they reject only as this.
  [/^internal error; reference/i, 'tls'],
  [/ENOTFOUND|getaddrinfo|dns lookup|resolve host/i, 'dns'],
  [/password|authentication/i, 'auth'],
  [/ECONNREFUSED|connect|network|socket|stream|terminated|closed/i, 'network'],
];

export function failureReason(error: unknown): { reason?: FailureReason; driverCode?: string } {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof code === 'string' || typeof code === 'number' ? String(code) : '';
  // Only a short constant-looking code may be recorded. Anything else could be a value.
  const driverCode = /^[A-Z0-9_]{1,48}$/.test(text) ? text : undefined;
  const reason =
    (Object.hasOwn(byCode, text) ? byCode[text] : undefined) ??
    byMessage.find(([pattern]) => pattern.test(String(message ?? '')))?.[1];
  return { ...(reason ? { reason } : {}), ...(driverCode ? { driverCode } : {}) };
}
