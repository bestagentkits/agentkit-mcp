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

/** A Workers execution context that records every promise handed to `waitUntil`. */
function executionContext() {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: vi.fn((promise: Promise<unknown>) => void pending.push(promise)) };
}

afterEach(() => vi.restoreAllMocks());

describe('worker scheduled handler', () => {
  it('runs maintenance under waitUntil and purges expired audit events', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = openNodeSqlite();
    // Create the schema the way a first request would, then seed an expired and a recent event.
    const ctx = executionContext();
    await worker.scheduled({ scheduledTime: NOW, cron: '*/15 * * * *' }, { ...baseEnv, DB: db }, ctx);
    await Promise.all(ctx.pending);
    await db.batch([
      db
        .prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES ('old', ?, 'test', 'success')")
        .bind(NOW - 400 * DAY),
      db.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES ('new', ?, 'test', 'success')").bind(NOW),
    ]);

    const run = executionContext();
    await worker.scheduled({ scheduledTime: NOW, cron: '*/15 * * * *' }, { ...baseEnv, DB: db }, run);

    expect(run.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(run.pending);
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

  it('skips quietly without a database binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctx = executionContext();
    await worker.scheduled({ scheduledTime: NOW, cron: '*/15 * * * *' }, baseEnv, ctx);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await expect(Promise.all(ctx.pending)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith('scheduled maintenance skipped: no DB binding');
  });

  it('fails the invocation without leaking values when the configuration is invalid', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = executionContext();
    await worker.scheduled(
      { scheduledTime: NOW, cron: '*/15 * * * *' },
      { ...baseEnv, MCP_RESOURCE_URL: 'not a url', DB: openNodeSqlite() },
      ctx,
    );
    await expect(Promise.all(ctx.pending)).rejects.toThrow('could not parse the configuration');
    expect(JSON.stringify(error.mock.calls)).not.toContain('not a url');
  });

  it('fails the invocation without echoing an invalid SCHEDULED_REFRESH_LIMIT', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = executionContext();
    await worker.scheduled(
      { scheduledTime: NOW, cron: '*/15 * * * *' },
      { ...baseEnv, SCHEDULED_REFRESH_LIMIT: '7777', DB: openNodeSqlite() },
      ctx,
    );
    await expect(Promise.all(ctx.pending)).rejects.toThrow('could not parse the configuration');
    expect(JSON.stringify(error.mock.calls)).toContain('SCHEDULED_REFRESH_LIMIT');
    expect(JSON.stringify(error.mock.calls)).not.toContain('7777');
  });
});
