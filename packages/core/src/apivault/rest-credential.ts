import { CredentialError, parseCredential, type UpstreamCredential } from '../upstream/credential.js';
import {
  isProtocolCredentialType,
  ProtocolCredentialError,
  parseProtocolCredential,
  protocolsOf,
} from './protocols/credential.js';
import { type ApiProtocol, protocolDisabledMessage } from './protocols/protocol-flags.js';

/**
 * Credential input for a REST connection (ADR 0033): every shape `parseCredential` takes (`none`,
 * `api_key`, `headers`), plus two conveniences that are stored as an `api_key` credential with an
 * `Authorization` header, so the vault, scrubbing and audit treat them like any other:
 *
 * - `{ "type": "bearer", "token": "..." }` becomes `Authorization: Bearer <token>`;
 * - `{ "type": "basic", "username": "...", "password": "..." }` becomes `Authorization: Basic
 *   <base64(username:password)>` (a username may not contain `:`).
 *
 * An API key sent in a query parameter is an `api_key` credential (its single header value is the
 * key) on an environment that names `credentialQuery`. An `oauth` credential is refused, as for any
 * connection. Messages never contain a submitted value.
 *
 * With a protocol staged in `protocols` (`API_VAULT_PROTOCOLS`, ADR 0044) its credential shapes are
 * accepted too (`oauth2_client_credentials`, `login`, `cookie`, `hmac`, `aws_sigv4`), stored as a
 * `protocol` credential with a fresh session id; one whose protocol is not staged is refused
 * (`protocol_disabled`).
 */
export function parseRestCredential(raw: unknown, protocols: readonly ApiProtocol[] = []): UpstreamCredential {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const { type, ...rest } = raw as Record<string, unknown>;
    if (isProtocolCredentialType(type)) {
      let protocol: ReturnType<typeof parseProtocolCredential>;
      try {
        protocol = parseProtocolCredential(raw, true);
      } catch (error) {
        if (error instanceof ProtocolCredentialError) throw invalid(error.message);
        throw error;
      }
      const missing = protocolsOf(protocol).find((name) => !protocols.includes(name));
      if (missing) throw new CredentialError('protocol_disabled', protocolDisabledMessage(missing));
      return { type: 'protocol', protocol };
    }
    if (type === 'bearer') {
      const { token, ...extra } = rest;
      if (Object.keys(extra).length > 0) throw invalid('a "bearer" credential holds only token');
      if (typeof token !== 'string' || !/^[\x21-\x7e]{1,4000}$/.test(token)) {
        throw invalid('a "bearer" credential needs a token of visible ASCII without spaces');
      }
      return parseCredential({ type: 'api_key', headers: { Authorization: `Bearer ${token}` } });
    }
    if (type === 'basic') {
      const { username, password, ...extra } = rest;
      if (Object.keys(extra).length > 0) throw invalid('a "basic" credential holds only username and password');
      if (typeof username !== 'string' || typeof password !== 'string' || username.includes(':')) {
        throw invalid('a "basic" credential needs a username without ":" and a password');
      }
      if (username.length + password.length === 0 || username.length + password.length > 2000) {
        throw invalid('a "basic" credential needs a username and password of at most 2000 characters together');
      }
      const encoded = base64Utf8(`${username}:${password}`);
      return parseCredential({ type: 'api_key', headers: { Authorization: `Basic ${encoded}` } });
    }
  }
  return parseCredential(raw);
}

function invalid(message: string): CredentialError {
  return new CredentialError('invalid_credential', message);
}

function base64Utf8(value: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
