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

/** Set just before the request that makes a write permanent: a later failure leaves its fate unknown. */
export interface WriteState {
  sent: boolean;
}

/** Why a database refused a write. These are answers, so nothing changed. */
export type Refusal =
  | 'unique'
  | 'required'
  | 'foreign_key'
  | 'check'
  | 'permission'
  | 'value'
  | 'locked'
  | 'read_only'
  | 'not_a_table'
  | 'rejected';

const refusals: Record<string, Refusal> = {
  '23505': 'unique',
  ER_DUP_ENTRY: 'unique',
  '11000': 'unique',
  '23502': 'required',
  ER_BAD_NULL_ERROR: 'required',
  ER_NO_DEFAULT_FOR_FIELD: 'required',
  '23503': 'foreign_key',
  ER_NO_REFERENCED_ROW_2: 'foreign_key',
  ER_ROW_IS_REFERENCED_2: 'foreign_key',
  '23514': 'check',
  '23P01': 'check',
  ER_CHECK_CONSTRAINT_VIOLATED: 'check',
  '121': 'check',
  '42501': 'permission',
  '13': 'permission',
  ER_TABLEACCESS_DENIED_ERROR: 'permission',
  ER_COLUMNACCESS_DENIED_ERROR: 'permission',
  ER_DBACCESS_DENIED_ERROR: 'permission',
  '22001': 'value',
  '22003': 'value',
  '22007': 'value',
  '22008': 'value',
  '22P02': 'value',
  ER_DATA_TOO_LONG: 'value',
  ER_TRUNCATED_WRONG_VALUE: 'value',
  ER_TRUNCATED_WRONG_VALUE_FOR_FIELD: 'value',
  ER_WARN_DATA_OUT_OF_RANGE: 'value',
  '55P03': 'locked',
  ER_LOCK_WAIT_TIMEOUT: 'locked',
  ER_LOCK_DEADLOCK: 'locked',
  '40001': 'locked',
  '40P01': 'locked',
  '25006': 'read_only',
  ER_OPTION_PREVENTS_STATEMENT: 'read_only',
};

const refusalMessages: [RegExp, Refusal][] = [
  [/UNIQUE constraint failed/i, 'unique'],
  [/NOT NULL constraint failed/i, 'required'],
  [/FOREIGN KEY constraint failed/i, 'foreign_key'],
  [/CHECK constraint failed/i, 'check'],
];

export function refusalOf(error: unknown): Refusal | undefined {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const key = typeof code === 'string' || typeof code === 'number' ? String(code) : '';
  return (
    (Object.hasOwn(refusals, key) ? refusals[key] : undefined) ??
    refusalMessages.find(([pattern]) => pattern.test(String(message ?? '')))?.[1]
  );
}
