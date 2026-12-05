import { describe, expect, it } from 'vitest';
import {
  type ArtifactIntent,
  intentNonce,
  openIntent,
  principalDigest,
  sealIntent,
} from '../../src/artifacts/artifact-intents.js';
import { newArtifactId } from '../../src/artifacts/artifact-store.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const NOW = Date.UTC(2026, 11, 5, 12);

async function sealed(overrides: Partial<ArtifactIntent> = {}) {
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const intent: ArtifactIntent = {
    v: 2,
    action: 'download',
    artifactId: newArtifactId(),
    principal: await principalDigest({ owner: 'user-1', clientId: 'client-1', grantId: 'grant-1' }),
    aud: 'https://gw.test',
    exp: NOW + 60_000,
    nonce: intentNonce(),
    ...overrides,
  };
  return { vault, intent, token: await sealIntent(vault, intent) };
}

describe('artifact transfer intents', () => {
  it('opens only for the audience, action, artifact and time it was issued for', async () => {
    const { vault, intent, token } = await sealed();
    const expected = { action: intent.action, artifactId: intent.artifactId, aud: intent.aud, now: NOW };
    expect(await openIntent(vault, token, expected)).toEqual(intent);
    // Issued by one instance, presented to another that shares its keyring.
    expect(await openIntent(vault, token, { ...expected, aud: 'https://other-gw.test' })).toBeNull();
    expect(await openIntent(vault, token, { ...expected, action: 'upload' })).toBeNull();
    expect(await openIntent(vault, token, { ...expected, artifactId: newArtifactId() })).toBeNull();
    expect(await openIntent(vault, token, { ...expected, now: intent.exp })).toBeNull();
  });

  it('binds principals by a digest that tells apart values a naive join would confuse', async () => {
    const a = await principalDigest({ owner: 'user', clientId: '1client', grantId: null });
    const b = await principalDigest({ owner: 'user1', clientId: 'client', grantId: null });
    const c = await principalDigest({ owner: 'user', clientId: '1client', grantId: 'null' });
    expect(new Set([a, b, c]).size).toBe(3);
    const long = await principalDigest({ owner: 'u'.repeat(10_000), clientId: 'c'.repeat(10_000), grantId: 'g' });
    expect(long).toHaveLength(43);
  });
});
