import { describe, expect, it } from 'vitest';
import { TITLES } from '../src/app/app.js';
import {
  answerFor,
  credentialRequestTone,
  readCredentialRequest,
  typedCredentialBody,
  vaultReferenceBody,
} from '../src/app/credential-requests.js';
import { parseRoute } from '../src/app/router.js';

describe('credential request page', () => {
  it('routes the url an agent hands out, and nothing else below it', () => {
    expect(parseRoute('/console/api-vault/credential-requests/cr_abc')).toEqual({
      page: 'api_credential_request',
      id: 'cr_abc',
    });
    expect(parseRoute('/console/api-vault/credential-requests')).toEqual({
      page: 'api_collection',
      id: 'credential-requests',
    });
    expect(parseRoute('/console/api-vault/credential-requests/cr_abc/x')).toEqual({ page: 'not_found' });
    expect(TITLES.api_credential_request).toBe('Credential request');
  });

  it('reads a request answer, and refuses anything else', () => {
    const row = readCredentialRequest({
      request: {
        id: 'cr_1',
        status: 'pending',
        fulfillment: null,
        collection: { id: 'c1', name: 'billing' },
        environment: { id: 'e1', name: 'prod', baseUrl: 'https://api.example.com', hasCredential: false },
        runtime: 'device',
        credentialType: 'api_key',
        header: 'X-API-Key',
        reason: 'needs a key',
        requestedBy: 'agent-7',
        expiresAt: '2026-12-18T12:00:00.000Z',
        decidedAt: null,
      },
    });
    expect(row).toMatchObject({ id: 'cr_1', runtime: 'device', credentialType: 'api_key', header: 'X-API-Key' });
    expect(readCredentialRequest({ request: { id: 'cr_1', status: 'weird' } })).toBeNull();
    expect(readCredentialRequest(null)).toBeNull();
    expect(credentialRequestTone('pending')).toBe('warn');
    expect(credentialRequestTone('fulfilled')).toBe('ok');
  });

  it('builds a typed credential body, refusing empty or malformed input', () => {
    expect(typedCredentialBody('bearer', ' tok ')).toEqual({ body: { credential: { type: 'bearer', token: 'tok' } } });
    expect(typedCredentialBody('api_key', 'k', { header: 'X-Key' })).toEqual({
      body: { credential: { type: 'api_key', headers: { 'X-Key': 'k' } } },
    });
    expect(typedCredentialBody('basic', 'pw', { username: 'ada' })).toEqual({
      body: { credential: { type: 'basic', username: 'ada', password: 'pw' } },
    });
    expect(typedCredentialBody('basic', 'pw', { username: 'a:b' })).toHaveProperty('problem');
    expect(typedCredentialBody('bearer', '')).toHaveProperty('problem');
    expect(typedCredentialBody('bearer', 'a b')).toHaveProperty('problem');
    expect(typedCredentialBody('api_key', 'k', { header: 'bad header' })).toHaveProperty('problem');
  });

  it('builds an AK Vault reference from a name, never from a value', () => {
    expect(vaultReferenceBody('billing/token', 'bearer')).toEqual({
      body: { vaultReference: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
    });
    expect(vaultReferenceBody('akvault://billing/token', 'api_key', 'X-Key')).toEqual({
      body: {
        vaultReference: { secretRef: 'akvault://billing/token', credential: { type: 'api_key', header: 'X-Key' } },
      },
    });
    expect(vaultReferenceBody('billing/token', 'api_key', '')).toEqual({
      body: { vaultReference: { secretRef: 'akvault://billing/token', credential: { type: 'api_key' } } },
    });
    // Every answer carries the host the page showed, a reference as well as a typed value.
    const shown = { environment: { id: 'e1', name: 'prod', baseUrl: 'https://api.example.com', hasCredential: false } };
    expect(answerFor(shown, { vaultReference: {} })).toEqual({
      vaultReference: {},
      baseUrl: 'https://api.example.com',
    });
    for (const bad of ['', '../etc', 'a//b', 'trailing/', 'has space', 'sk live value!']) {
      expect(vaultReferenceBody(bad, 'bearer')).toHaveProperty('problem');
    }
  });
});
