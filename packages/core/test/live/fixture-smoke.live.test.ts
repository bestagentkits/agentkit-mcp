import { describe, expect, it } from 'vitest';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { payload } from '../gateway/gateway-harness.js';
import { connectClient, createTestApp } from '../helpers.js';

/**
 * Live smoke against a deployed fixture upstream over the real network: real DNS-over-HTTPS check,
 * SSRF-safe fetch and the upstream's API-key auth. Skipped unless LIVE_FIXTURE_URL and
 * LIVE_FIXTURE_KEY are set. The key is never printed.
 */
declare const process: { env: Record<string, string | undefined> };
const url = process.env.LIVE_FIXTURE_URL;
const fixtureKey = process.env.LIVE_FIXTURE_KEY;

describe.skipIf(!url || !fixtureKey)('live fixture upstream', () => {
  it('adds a connection, discovers, searches, calls and runs the approval flow', async () => {
    const key = fixtureKey as string;
    const keyring = JSON.stringify({ k1: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))) });
    const db = openNodeSqlite();
    const { issuer, fetchApp } = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: keyring },
      { db, modules: [createGatewayModule()] },
    );
    const manager = await issuer.sign({ scope: 'mcp:manage', sub: 'owner', client_id: 'console' });
    const agentToken = await issuer.sign({ scope: 'mcp:discover mcp:invoke', sub: 'owner', client_id: 'agent' });
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetchApp(`https://gw.test/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${manager}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(text).not.toContain(key);
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };

    const bad = await api('POST', '/connections', {
      name: 'wrongkey',
      url,
      credential: { type: 'api_key', headers: { 'X-Api-Key': 'wrong' } },
    });
    expect(bad.json.connection.status).toBe('auth_required');

    const added = await api('POST', '/connections', {
      name: 'fixture',
      url,
      credential: { type: 'api_key', headers: { 'X-Api-Key': key } },
    });
    expect(added.status).toBe(201);
    expect(added.json.connection.status).toBe('connected');

    const agent = await connectClient(fetchApp, agentToken);
    const search = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo text' } }));
    expect(JSON.stringify(search)).toContain('echo');
    // A successful call passes the upstream result through unchanged.
    const echo = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'fixture', tool: 'echo', arguments: { text: 'live-smoke' } },
    });
    expect(echo.isError).toBeFalsy();
    expect(JSON.stringify(echo.content)).toContain('live-smoke');

    const call = (approvalId?: string) =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: {
          server: 'fixture',
          tool: 'send_note',
          arguments: { note: 'hi' },
          ...(approvalId ? { approvalId } : {}),
        },
      });
    const pending = payload(await call());
    expect(pending.status).toBe('approval_required');
    const decided = await api('POST', `/approvals/${pending.approvalId}/decision`, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const done = await call(pending.approvalId as string);
    expect(done.isError).toBeFalsy();
    expect(payload(await call(pending.approvalId as string)).error.code).toBe('approval_invalid');
    await agent.close();

    const { results } = await db.prepare('SELECT detail FROM audit_events').all<{ detail: string }>();
    expect(JSON.stringify(results)).not.toContain(key);
  }, 60_000);
});
