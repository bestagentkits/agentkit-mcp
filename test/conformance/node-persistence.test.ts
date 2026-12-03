import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNodeServer } from '@agentkit-mcp/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEYRING, RESOURCE } from './conformance-suite.js';
import { startTestIssuer, type TestIssuer } from './test-issuer.js';

describe('Node adapter storage', () => {
  let issuer: TestIssuer;
  let dir: string;
  beforeAll(async () => {
    issuer = await startTestIssuer();
    dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-conformance-'));
  });
  afterAll(async () => {
    await issuer?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps gateway state in the SQLite file across a restart', async () => {
    const env = {
      MCP_RESOURCE_URL: RESOURCE,
      OAUTH_ISSUER: issuer.issuer,
      OAUTH_JWKS_URL: issuer.jwksUrl,
      AUTH_MODE: 'required',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      AGENTKIT_MCP_HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_PATH: join(dir, 'data', 'gateway.db'),
    };
    const authorization = `Bearer ${await issuer.sign({ scope: 'mcp:manage' }, RESOURCE)}`;
    const headers = { authorization, 'content-type': 'application/json' };

    const first = await startNodeServer(env);
    let id: string;
    try {
      const created = await fetch(`${first.url}/api/v1/policies`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'invoke', effect: 'deny' }),
      });
      expect(created.status).toBe(201);
      id = ((await created.json()) as { policy: { id: string } }).policy.id;
    } finally {
      await first.close();
    }

    const second = await startNodeServer(env);
    try {
      const listed = await fetch(`${second.url}/api/v1/policies`, { headers });
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as { items: { id: string }[] };
      expect(body.items.map((policy) => policy.id)).toEqual([id]);
    } finally {
      await second.close();
    }
  });
});
