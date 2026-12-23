import type { Tone } from './format.js';

/**
 * The console side of credential requests (ADR 0048): an agent asked, with `api_credential_request`,
 * for the credential of one collection environment; the owner answers on
 * `/console/api-vault/credential-requests/{id}`. These helpers read the request at run time (the
 * API Vault routes answer 404 on a gateway without the flag) and build the one body the page sends.
 * The secret is built only when sending and never kept.
 */

export type CredentialRequestStatus = 'pending' | 'fulfilled' | 'declined' | 'expired';

export interface CredentialRequestRow {
  id: string;
  status: CredentialRequestStatus;
  fulfillment: 'sealed' | 'vault_reference' | null;
  collection: { id: string; name: string };
  environment: { id: string; name: string; baseUrl: string; hasCredential: boolean };
  runtime: 'cloud' | 'device';
  credentialType: 'bearer' | 'basic' | 'api_key' | null;
  header: string | null;
  reason: string | null;
  requestedBy: string;
  expiresAt: string;
  decidedAt: string | null;
}

const STATUSES: readonly CredentialRequestStatus[] = ['pending', 'fulfilled', 'declined', 'expired'];
const TYPES = ['bearer', 'basic', 'api_key'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The request of a `{request}` answer, or null when the answer is not one. */
export function readCredentialRequest(data: unknown): CredentialRequestRow | null {
  const request = isRecord(data) ? data.request : undefined;
  if (!isRecord(request)) return null;
  const { collection, environment } = request;
  const id = text(request.id);
  const status = text(request.status) as CredentialRequestStatus | null;
  if (!id || !status || !STATUSES.includes(status) || !isRecord(collection) || !isRecord(environment)) return null;
  const type = text(request.credentialType);
  const fulfillment = text(request.fulfillment);
  return {
    id,
    status,
    fulfillment: fulfillment === 'sealed' || fulfillment === 'vault_reference' ? fulfillment : null,
    collection: { id: text(collection.id) ?? '', name: text(collection.name) ?? '' },
    environment: {
      id: text(environment.id) ?? '',
      name: text(environment.name) ?? '',
      baseUrl: text(environment.baseUrl) ?? '',
      hasCredential: environment.hasCredential === true,
    },
    runtime: request.runtime === 'device' ? 'device' : 'cloud',
    credentialType: TYPES.find((choice) => choice === type) ?? null,
    header: text(request.header),
    reason: text(request.reason),
    requestedBy: text(request.requestedBy) ?? '',
    expiresAt: text(request.expiresAt) ?? '',
    decidedAt: text(request.decidedAt),
  };
}

export const credentialRequestTone = (status: CredentialRequestStatus): Tone =>
  status === 'pending' ? 'warn' : status === 'fulfilled' ? 'ok' : status === 'declined' ? 'unknown' : 'error';

export type RequestCredentialType = (typeof TYPES)[number];
export const REQUEST_CREDENTIAL_TYPES: readonly RequestCredentialType[] = TYPES;

export const requestCredentialLabel = (type: RequestCredentialType) =>
  type === 'bearer' ? 'Bearer token' : type === 'basic' ? 'Username and password' : 'API key header';

const HEADER = /^[A-Za-z0-9-]{1,64}$/;

/** The body that seals a typed credential, or the problem to show; the value is trimmed, never echoed. */
export function typedCredentialBody(
  type: RequestCredentialType,
  value: string,
  options: { header?: string; username?: string } = {},
): { body: { credential: Record<string, unknown> } } | { problem: string } {
  if (type === 'basic') {
    // A password is sent exactly as typed: leading or trailing spaces may be part of it.
    if (value.length === 0) return { problem: 'Enter the password.' };
    const username = (options.username ?? '').trim();
    if (username.length === 0 || username.includes(':')) return { problem: 'Enter a username without ":".' };
    return { body: { credential: { type: 'basic', username, password: value } } };
  }
  const secret = value.trim();
  if (secret.length === 0) return { problem: 'Enter the credential value.' };
  if (/\s/.test(secret)) return { problem: 'A credential value cannot contain spaces or line breaks.' };
  if (type === 'bearer') return { body: { credential: { type: 'bearer', token: secret } } };
  const name = (options.header ?? '').trim();
  if (!HEADER.test(name)) return { problem: 'Enter a header name of letters, digits and dashes.' };
  return { body: { credential: { type: 'api_key', headers: { [name]: secret } } } };
}

/**
 * The answer as it is sent: with the base URL the person was shown, so the gateway refuses it when the
 * environment has gone to another host meanwhile, for a typed credential and an AK Vault name alike.
 */
export function answerFor<T extends object>(row: Pick<CredentialRequestRow, 'environment'>, body: T) {
  return { ...body, baseUrl: row.environment.baseUrl };
}

const VAULT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,199}$/;

/**
 * The body that points the environment at an AK Vault secret on the device: `NAME` or
 * `akvault://NAME` (the name `ak secrets list` shows), never a value.
 */
export function vaultReferenceBody(
  name: string,
  type: RequestCredentialType,
  header = '',
):
  | { body: { vaultReference: { secretRef: string; credential: { type: RequestCredentialType; header?: string } } } }
  | { problem: string } {
  const bare = name.trim().replace(/^akvault:\/\//, '');
  if (!VAULT_NAME.test(bare) || bare.includes('..') || bare.endsWith('/') || bare.includes('//')) {
    return { problem: 'Enter the AK Vault secret name, such as billing/token.' };
  }
  // An `api_key` names its header, except on an environment that sends its key in a query parameter,
  // where the header is left empty (the route refuses either mismatch with `invalid_route`).
  const named = header.trim();
  if (type === 'api_key' && named !== '') {
    if (!HEADER.test(named)) return { problem: 'Enter a header name of letters, digits and dashes.' };
    return { body: { vaultReference: { secretRef: `akvault://${bare}`, credential: { type, header: named } } } };
  }
  return { body: { vaultReference: { secretRef: `akvault://${bare}`, credential: { type } } } };
}
