/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import {
  type AuditCursorCodecs,
  type CursorCodec,
  createObservabilityService,
  createTraceQueryService,
  createTraceStore,
  createUsageService,
  sqlAuditSink,
  type UsageToolsCursor,
} from '@agentkit-mcp/core';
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

  it('stores and queries owner-bound traces over the schema the Worker migrates', async () => {
    const db = openNodeSqlite();
    const env = { ...baseEnv, OBSERVABILITY_ENABLED: 'true', DB: db };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
    log.mockRestore();
    const { results: tables } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trace_summaries'")
      .all<{ name: string }>();
    expect(tables).toHaveLength(1);

    const now = Date.now();
    const store = createTraceStore({ db, now: () => now, random: () => 0.99 });
    const traceId = 'ab'.repeat(16);
    for (const [owner, spanId] of [
      ['user-1', '1'.repeat(16)],
      ['user-2', '2'.repeat(16)],
    ] as const) {
      await store.record({
        owner,
        outcome: 'tool_error',
        invocationIds: [`inv-${owner}`],
        connectionIds: ['conn-1'],
        droppedSpans: 0,
        spans: [
          {
            traceId,
            spanId,
            name: 'POST /mcp',
            kind: 'server',
            startMs: now - 1000,
            endMs: now - 900,
            status: 'ok',
            attributes: { 'mcp.method.name': 'tools/call' },
          },
        ],
      });
    }
    expect(store.stats()).toMatchObject({ stored: 2, failed: 0 });
    const traces = createTraceQueryService({ db, now: () => now + 1000, cursors: plainCodec() });
    const page = await traces.searchTraces('user-1', { connectionId: 'conn-1', error: true });
    expect(page.items.map((item) => item.spanId)).toEqual(['1'.repeat(16)]);
    const view = await traces.getTrace('user-1', traceId);
    expect(view?.requests.map((request) => request.spanId)).toEqual(['1'.repeat(16)]);
    expect(await traces.getTrace('user-3', traceId)).toBeNull();

    // Usage reads the same records on the same schema, owner-bound and with every source on.
    await sqlAuditSink(db).record(
      { subject: 'user-1', clientId: 'client-1', scopes: [], expiresAt: 0, kind: 'user' },
      {
        action: 'gateway.tool.invoke',
        outcome: 'success',
        detail: { connectionId: 'conn-1', tool: 'echo', durationMs: 4 },
      },
    );
    const usage = createUsageService({
      db,
      now: () => now + 1000,
      cursors: plainCodec<UsageToolsCursor>(),
      retentionDays: 90,
      diagnosticRetentionDays: 7,
      eventsEnabled: true,
      localTraces: true,
      // The controls view is not read here; this test checks the SQL on the Worker schema.
      telemetryStatus: () => {
        throw new Error('not read');
      },
      productAnalytics: () => {
        throw new Error('not read');
      },
      diagnosticSettings: [],
    });
    const report = await usage.report('user-1', { compare: 'previous' });
    const value = (measure: string) => report.figures.find((entry) => entry.measure === measure)?.value;
    expect(value('tools.invoke.attempted')).toBe(1);
    expect(value('requests.stored_traces')).toBe(1);
    expect(value('events.deliveries.delivered')).toBe(0);
    expect((await usage.tools('user-1', {})).items.map((row) => row.tool)).toEqual(['echo']);
    expect(value('cost.attributed')).toBeNull();
    const other = await usage.report('user-3', {});
    expect(other.figures.find((entry) => entry.measure === 'requests.stored_traces')?.value).toBe(0);
  });
});
