import { describe, expect, it } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { historyStatement } from '../../src/subscriptions/history-store.js';
import { MAX_ALERT_WRITES } from '../../src/subscriptions/quota-alerts.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import { recordSnapshot, registerBinding } from '../../src/subscriptions/subscription-store.js';
import {
  CONSOLE_CLIENT_ID,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  SUBSCRIPTIONS_ON,
} from './gateway-harness.js';

/**
 * The owner's quota history, alerts and cost under /api/v1/subscriptions/owner (#80): the same
 * decider gate as the owner's other routes, documented bodies and queries, and the D1 budget.
 */

const OWNER = 'user-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;
const CONSOLE_SCOPES = 'subscriptions:manage mcp:manage observability:read';

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

async function reportedAccount(db: SqlDatabase, seed: string, remaining = 5) {
  const key = digest(seed);
  const binding = await registerBinding(
    db,
    OWNER,
    {
      deviceId: `dev-${seed}`,
      provider: 'codex',
      integration: 'codex_app_server',
      sourceKind: 'device',
      identityKey: key,
    },
    T0,
  );
  const snapshot = validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(T0).toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'default',
        windows: [
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: 100 - remaining,
            remainingPercent: remaining,
            resetAt: '2026-12-15T00:00:00Z',
            status: 'ok',
          },
        ],
      },
    ],
  });
  expect((await recordSnapshot(db, OWNER, binding.id, binding.generation, snapshot, T0)).ok).toBe(true);
  const accountId = binding.accountId as string;
  const insert = historyStatement(db, OWNER, accountId, snapshot);
  if (insert) await db.batch([insert]);
  return accountId;
}

async function setup(app: Parameters<typeof createGatewayHarness>[2] = {}, options: GatewayModuleOptions = {}) {
  const clock = { now: T0 + 5 * MINUTE };
  const h = await createGatewayHarness({ ...SUBSCRIPTIONS_ON }, { now: () => clock.now, ...options }, app);
  await ensureSchema(h.db);
  const decider = await h.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID, { grant_id: 'console-session' });
  const agent = await h.token('subscriptions:read subscriptions:manage', OWNER, 'agent', { grant_id: 'agent-1' });
  return { ...h, clock, decider, agent };
}

describe('subscription owner surface: quota history, alerts and cost', () => {
  it('refuses an agent token and the flag off on every route', async () => {
    const h = await setup();
    const accountId = await reportedAccount(h.db, 'acct1');
    const routes: [string, string, Record<string, unknown>?][] = [
      ['GET', '/subscriptions/owner/history/settings'],
      ['POST', '/subscriptions/owner/history/settings', { historyEnabled: true }],
      ['POST', '/subscriptions/owner/history/delete', {}],
      ['GET', `/subscriptions/owner/accounts/${accountId}/history`],
      ['POST', `/subscriptions/owner/accounts/${accountId}/cost`, { cost: null }],
      ['GET', '/subscriptions/owner/alerts'],
    ];
    for (const [method, path, body] of routes) {
      const res = await h.api(method, path, h.agent, body);
      expect(res.status, path).toBe(403);
      expect(res.json.error, path).toBe('separation_of_duties');
    }
    const off = await createGatewayHarness({});
    const offToken = await off.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID);
    for (const [method, path, body] of routes) {
      expect((await off.api(method, path, offToken, body)).json.error, path).toBe('subscriptions_disabled');
    }
  });

  it('turns history and alerts on, reads them and the cost, and deletes the history', async () => {
    const h = await setup();
    const settings = await h.api('POST', '/subscriptions/owner/history/settings', h.decider, {
      historyEnabled: true,
      alertsEnabled: true,
      retentionDays: 14,
    });
    expect(settings.status).toBe(200);
    expect(settings.json).toMatchObject({ historyEnabled: true, alertsEnabled: true, retentionDays: 14 });
    expect((await h.api('GET', '/subscriptions/owner/history/settings', h.decider)).json).toEqual(settings.json);
    expect(
      (await h.api('POST', '/subscriptions/owner/history/settings', h.decider, { retentionDays: 365 })).json.error,
    ).toBe('invalid_request');
    expect(
      (await h.api('POST', '/subscriptions/owner/history/settings', h.decider, { owner: 'user-2' })).json.error,
    ).toBe('invalid_request');

    const accountId = await reportedAccount(h.db, 'acct1');
    const cost = await h.api('POST', `/subscriptions/owner/accounts/${accountId}/cost`, h.decider, {
      cost: { amount: 20, currency: 'USD', period: 'monthly' },
    });
    expect(cost.json.subscriptionCost).toMatchObject({ amount: 20, currency: 'USD', period: 'monthly' });

    const read = await h.api('GET', `/subscriptions/owner/accounts/${accountId}/history?days=7`, h.decider);
    expect(read.status).toBe(200);
    expect(read.json.providerReported.series).toMatchObject([
      { group: 'default', kind: 'weekly', points: [{ remainingPercent: 5, sourceKind: 'device' }] },
    ]);
    expect(read.json.subscriptionCost).toMatchObject({ amount: 20 });
    expect(read.json.localEstimate).toMatchObject({ available: false });
    expect(JSON.stringify(read.json)).not.toContain('dev-acct1');
    expect((await h.api('GET', `/subscriptions/owner/accounts/${accountId}/history?days=0`, h.decider)).status).toBe(
      400,
    );
    expect((await h.api('GET', '/subscriptions/owner/accounts/%2E%2E/history', h.decider)).status).toBe(404);
    expect((await h.api('GET', '/subscriptions/owner/accounts/sa_missing/history', h.decider)).status).toBe(404);

    const alerts = await h.api('GET', '/subscriptions/owner/alerts', h.decider);
    expect(alerts.status).toBe(200);
    expect(alerts.json).toMatchObject({ enabled: true, alerts: [{ rule: 'low_quota', accountId }], nextOffset: null });
    expect((await h.api('GET', '/subscriptions/owner/alerts?status=resolved', h.decider)).json.alerts).toEqual([]);
    expect((await h.api('GET', '/subscriptions/owner/alerts?status=bogus', h.decider)).status).toBe(400);

    const deleted = await h.api('POST', '/subscriptions/owner/history/delete', h.decider, { accountId });
    expect(deleted.json).toEqual({ deleted: 1 });
    const after = await h.api('GET', `/subscriptions/owner/accounts/${accountId}/history`, h.decider);
    expect(after.json.providerReported.series).toEqual([]);
  });

  it('keeps an alert read at its most writes and a history read inside the D1 query budget of one invocation', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const h = await setup({
      wrapDb: (db) => {
        const counted = countingDatabase(db);
        counter = counted.counter;
        return counted.db;
      },
    });
    await h.api('POST', '/subscriptions/owner/history/settings', h.decider, {
      historyEnabled: true,
      alertsEnabled: true,
    });
    // The worst case: more low accounts than one evaluation may write, so it writes the most it can.
    const ids: string[] = [];
    for (let i = 0; i < MAX_ALERT_WRITES + 5; i++) ids.push(await reportedAccount(h.db, `acct${i}`));
    if (!counter) throw new Error('no counter');
    let before = counter.executed;
    const alerts = await h.api('GET', '/subscriptions/owner/alerts', h.decider);
    expect(alerts.status).toBe(200);
    expect(alerts.json.alerts).toHaveLength(MAX_ALERT_WRITES);
    expect(counter.executed - before).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
    // A read within the minute lists what is stored and evaluates nothing.
    before = counter.executed;
    expect((await h.api('GET', '/subscriptions/owner/alerts', h.decider)).json.alerts).toHaveLength(MAX_ALERT_WRITES);
    const listed = counter.executed - before;
    // The next evaluation writes the rest.
    h.clock.now += MINUTE;
    before = counter.executed;
    expect((await h.api('GET', '/subscriptions/owner/alerts?limit=100', h.decider)).json.alerts).toHaveLength(
      MAX_ALERT_WRITES + 5,
    );
    expect(counter.executed - before).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
    expect(counter.executed - before).toBeGreaterThan(listed);
    before = counter.executed;
    const read = await h.api('GET', `/subscriptions/owner/accounts/${ids[0]}/history`, h.decider);
    expect(read.status).toBe(200);
    expect(counter.executed - before).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
  });
});
