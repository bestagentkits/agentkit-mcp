/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { type AuditCursorCodecs, type CursorCodec, createObservabilityService, sqlAuditSink } from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const ORIGIN = 'https://staging.mcp.agentkit.best';

const baseEnv: Env = {
  MCP_RESOURCE_URL: `${ORIGIN}/mcp`,
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
};

/** Cursors are not under test here; a plain codec keeps the fixture independent of the keyring. */
const plainCursors: CursorCodec = {
  seal: async (_owner, cursor) => btoa(JSON.stringify(cursor)),
  open: async (_owner, token) => JSON.parse(atob(token)),
};

const plainCodec = <T>() => ({
  seal: async (_owner: string, cursor: T) => btoa(JSON.stringify(cursor)),
  open: async (_owner: string, token: string) => JSON.parse(atob(token)) as T,
});
const plainAuditCursors: AuditCursorCodecs = { page: plainCodec(), poll: plainCodec() };

describe('worker observability', () => {
  it('serves the surface only with OBSERVABILITY_ENABLED, as staging sets it', async () => {
    const on = { ...baseEnv, OBSERVABILITY_ENABLED: 'true', DB: openNodeSqlite() };
    const capabilities = await (await worker.fetch(new Request(`${ORIGIN}/api/v1/capabilities`), on)).json();
    expect(capabilities.observability).toMatchObject({ api: '/api/v1/observability', scope: 'observability:read' });
    const prm = await (
      await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), on)
    ).json();
    expect(prm.scopes_supported).toContain('observability:read');
    const anonymous = await worker.fetch(new Request(`${ORIGIN}/api/v1/observability/overview`), on);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('no-store');

    const off = { ...baseEnv, DB: openNodeSqlite() };
    const prmOff = await (
      await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), off)
    ).json();
    expect(prmOff.scopes_supported).not.toContain('observability:read');
    const disabled = await worker.fetch(new Request(`${ORIGIN}/api/v1/observability/overview`), off);
    expect(disabled.status).toBe(404);
    expect((await disabled.json()).error).toBe('observability_disabled');
  });

  it('runs every query over the schema the Worker migrates on its D1 binding', async () => {
    const db = openNodeSqlite();
    const env = { ...baseEnv, OBSERVABILITY_ENABLED: 'true', DB: db };
    // The scheduled handler migrates the schema, as the first run on a fresh D1 database does.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
    log.mockRestore();
    const { results: indexes } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_events'")
      .all<{ name: string }>();
    expect(indexes.map((row) => row.name)).toEqual(
      expect.arrayContaining(['audit_events_invocation', 'audit_events_diagnostic_at']),
    );

    const principal = { subject: 'user-1', clientId: 'client-1', scopes: [], expiresAt: 0, kind: 'user' as const };
    const sink = sqlAuditSink(db);
    await sink.record(principal, {
      action: 'gateway.tool.invoke',
      outcome: 'error',
      target: 'conn-1/echo',
      detail: { invocationId: 'inv-1', connectionId: 'conn-1', code: 'timeout' },
    });
    await sink.record(principal, {
      action: 'gateway.tool.invoke',
      outcome: 'success',
      detail: { invocationId: 'inv-1' },
    });
    const service = createObservabilityService({
      db,
      now: () => Date.now() + 1000,
      cursors: plainCursors,
      auditCursors: plainAuditCursors,
      retentionDays: 90,
      telemetry: undefined,
      eventsEnabled: true,
    });
    const overview = await service.overview('user-1', {});
    expect(overview.outcomes).toMatchObject({ total: 2, error: 1, success: 1 });
    expect(overview.eventDeliveries).toEqual({});
    expect((await service.errors('user-1', {})).groups).toEqual([
      expect.objectContaining({ errorCode: 'timeout', count: 1 }),
    ]);
    const page = await service.searchLogs('user-1', { connectionId: 'conn-1', action: 'gateway.tool.*', limit: 1 });
    expect(page.items).toHaveLength(1);
    const invocation = await service.getInvocation('user-1', 'inv-1');
    expect(invocation?.records).toHaveLength(2);
    expect(await service.getInvocation('user-2', 'inv-1')).toBeNull();
    const audit = await service.searchAudit('user-1', { tool: 'echo', connectionId: 'conn-1', severity: 'error' });
    expect(audit.items).toHaveLength(0);
    const errors = await service.searchAudit('user-1', { errorCode: 'timeout', connectionId: 'conn-1' });
    expect(errors.items.map((item) => item.errorCode)).toEqual(['timeout']);
    expect((await service.searchAudit('user-2', {})).items).toEqual([]);
  });
});
