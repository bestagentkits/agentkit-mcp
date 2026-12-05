/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12);

const baseEnv: Env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
};

const EVENT = { scheduledTime: NOW, cron: '*/15 * * * *' };

afterEach(() => vi.restoreAllMocks());

describe('worker scheduled handler', () => {
  it('runs maintenance before the handler resolves and purges expired audit events', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = openNodeSqlite();
    // Create the schema the way a first request would, then seed an expired and a recent event.
    await worker.scheduled(EVENT, { ...baseEnv, DB: db });
    await db.batch([
      db
        .prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES ('old', ?, 'test', 'success')")
        .bind(NOW - 400 * DAY),
      db.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES ('new', ?, 'test', 'success')").bind(NOW),
    ]);

    await worker.scheduled(EVENT, { ...baseEnv, DB: db });

    const { results } = await db
      .prepare("SELECT id FROM audit_events WHERE action = 'test' ORDER BY id")
      .all<{ id: string }>();
    expect(results.map((row) => row.id)).toEqual(['new']);
    // Nothing was due, so the run left no summary audit event behind.
    const summary = await db
      .prepare("SELECT outcome FROM audit_events WHERE action = 'gateway.catalog.scheduled_refresh'")
      .all<{ outcome: string }>();
    expect(summary.results).toEqual([]);
  });

  it('runs the MCP Events delivery step only with MCP_EVENTS_ENABLED and logs its summary', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const summaries = () =>
      log.mock.calls.map(([line]) => JSON.parse(String(line)) as { type: string; events?: unknown });
    await worker.scheduled(EVENT, { ...baseEnv, DB: openNodeSqlite() });
    expect(summaries().at(-1)).toMatchObject({ type: 'scheduled_maintenance', events: null });
    await worker.scheduled(EVENT, { ...baseEnv, MCP_EVENTS_ENABLED: 'true', DB: openNodeSqlite() });
    expect(summaries().at(-1)).toMatchObject({
      type: 'scheduled_maintenance',
      events: { claimed: 0, delivered: 0 },
      failed: [],
    });
  });

  it('skips quietly without a database binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(worker.scheduled(EVENT, baseEnv)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('scheduled maintenance skipped: no DB binding');
  });

  it('fails the invocation without leaking values when the configuration is invalid', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The handler itself rejects, so the invocation is marked failed.
    await expect(
      worker.scheduled(EVENT, { ...baseEnv, MCP_RESOURCE_URL: 'not a url', DB: openNodeSqlite() }),
    ).rejects.toThrow('could not parse the configuration');
    expect(JSON.stringify(error.mock.calls)).not.toContain('not a url');
  });

  it('fails the invocation without echoing an invalid SCHEDULED_REFRESH_LIMIT', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      worker.scheduled(EVENT, { ...baseEnv, SCHEDULED_REFRESH_LIMIT: '7777', DB: openNodeSqlite() }),
    ).rejects.toThrow('could not parse the configuration');
    expect(JSON.stringify(error.mock.calls)).toContain('SCHEDULED_REFRESH_LIMIT');
    expect(JSON.stringify(error.mock.calls)).not.toContain('7777');
  });

  it('fails the invocation without echoing an unknown SCHEDULED_RUN_BUDGET', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      worker.scheduled(EVENT, { ...baseEnv, SCHEDULED_RUN_BUDGET: 'enterprise', DB: openNodeSqlite() }),
    ).rejects.toThrow('could not parse the configuration');
    expect(JSON.stringify(error.mock.calls)).toContain('SCHEDULED_RUN_BUDGET');
    expect(JSON.stringify(error.mock.calls)).not.toContain('enterprise');
  });
});
