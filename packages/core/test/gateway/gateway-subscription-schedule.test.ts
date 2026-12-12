import { describe, expect, it } from 'vitest';
import { SCHEDULING_TOOL_NAME } from '../../src/modules/gateway/subscription-schedule.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { MAX_SCHEDULING_ACCOUNTS } from '../../src/subscriptions/scheduling-store.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import { grantAccess, recordSnapshot, registerBinding } from '../../src/subscriptions/subscription-store.js';
import {
  auditRows,
  CONSOLE_CLIENT_ID,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  payload,
  SUBSCRIPTIONS_ON,
} from './gateway-harness.js';

/**
 * The advisory scheduling surface over HTTP and MCP (ADR 0028): `subscription_schedule`, its REST
 * twin and the owner's scheduling policy routes, served only with SUBSCRIPTIONS_ENABLED and
 * SUBSCRIPTION_SCHEDULING_ENABLED.
 */

const OWNER = 'user-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const MINUTE = 60_000;
const SESSION = { grant_id: 'runtime-session-1' };
const SCHEDULER = 'subscriptions:schedule subscriptions:read';
const SCHEDULING_ON = { ...SUBSCRIPTIONS_ON, SUBSCRIPTION_SCHEDULING_ENABLED: 'true' };

const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;

/** An account reported by one device at `at`, granted `read` to the runtime's session; `online` pairs a device seen at `at`. */
async function account(db: SqlDatabase, seed: string, at: number, online: boolean) {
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
    at,
  );
  const snapshot = validateSnapshot({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(at).toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'gpt-5',
        windows: [
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: 30,
            remainingPercent: 70,
            resetAt: '2026-12-15T00:00:00Z',
            status: 'ok',
          },
        ],
      },
    ],
  });
  expect((await recordSnapshot(db, OWNER, binding.id, binding.generation, snapshot, at)).ok).toBe(true);
  const accountId = binding.accountId as string;
  await grantAccess(db, OWNER, { accountId, clientId: 'runtime', access: 'read', sessionId: SESSION.grant_id }, at);
  if (online) {
    // A paired device that polled at `at`, as the device routes record it.
    await db
      .prepare(
        `INSERT INTO subscription_device_grants (owner, id, client_id, session_id, device_id, provider, integration,
           binding_id, status, created_at, expires_at, decided_at, last_seen_at)
         VALUES (?, ?, 'ak-cli', ?, ?, 'codex', 'codex_app_server', ?, 'active', ?, ?, ?, ?)`,
      )
      .bind(OWNER, `sd_${seed}`, `s-${seed}`, `dev-${seed}`, binding.id, at, at, at, at)
      .run();
  }
  return accountId;
}

async function setup(env: Record<string, string> = SCHEDULING_ON, wrap = false) {
  const clock = { now: T0 };
  let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
  const h = await createGatewayHarness(
    env,
    { now: () => clock.now },
    wrap
      ? {
          wrapDb: (db) => {
            const counted = countingDatabase(db);
            counter = counted.counter;
            return counted.db;
          },
        }
      : {},
  );
  await ensureSchema(h.db);
  const runtime = await h.token(SCHEDULER, OWNER, 'runtime', SESSION);
  const consoleToken = await h.token('subscriptions:manage', OWNER, CONSOLE_CLIENT_ID);
  return { ...h, clock, runtime, consoleToken, counter: () => counter };
}

async function toolNames(h: Awaited<ReturnType<typeof setup>>, token: string) {
  const client = await h.mcp(token);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  return names.filter((name) => name.startsWith('subscription_')).sort();
}

describe('subscription scheduling surface', () => {
  it('serves no tool, scope or route without SUBSCRIPTION_SCHEDULING_ENABLED', async () => {
    const h = await setup({ ...SUBSCRIPTIONS_ON });
    expect(await toolNames(h, h.runtime)).not.toContain(SCHEDULING_TOOL_NAME);
    const metadata = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata.scopes_supported).not.toContain('subscriptions:schedule');
    const res = await h.api('GET', '/subscriptions/schedule?provider=codex', h.runtime);
    expect([res.status, res.json.error]).toEqual([404, 'scheduling_disabled']);
    const policy = await h.api('GET', '/subscriptions/owner/scheduling-policy', h.consoleToken);
    expect([policy.status, policy.json.error]).toEqual([404, 'scheduling_disabled']);
    // Nothing is recorded for a feature that is off.
    expect(await auditRows(h, 'gateway.subscription.schedule')).toEqual([]);
  });

  it('registers the tool only for a caller holding both its scopes, and advertises the scope', async () => {
    const h = await setup();
    expect(await toolNames(h, h.runtime)).toContain(SCHEDULING_TOOL_NAME);
    expect(await toolNames(h, await h.token('subscriptions:read', OWNER, 'runtime'))).not.toContain(
      SCHEDULING_TOOL_NAME,
    );
    expect(await toolNames(h, await h.token('subscriptions:schedule', OWNER, 'runtime'))).toEqual([]);
    const metadata = await (await h.fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp')).json();
    expect(metadata.scopes_supported).toContain('subscriptions:schedule');
    const missing = await h.api(
      'GET',
      '/subscriptions/schedule?provider=codex',
      await h.token('subscriptions:read', OWNER, 'runtime'),
    );
    expect([missing.status, missing.json.error]).toEqual([403, 'insufficient_scope']);
    expect(missing.headers.get('www-authenticate')).toContain('subscriptions:schedule');
  });

  it('answers advisory recommendations over MCP and REST once the owner opts in on the console', async () => {
    const h = await setup();
    const online = await account(h.db, 'on', T0, true);
    const offline = await account(h.db, 'off', T0, false);
    const before = await h.api('GET', '/subscriptions/schedule?provider=codex&model=gpt-5', h.runtime);
    expect(before.status).toBe(200);
    expect(before.json).toMatchObject({ mode: 'advisory', policy: { optedIn: false }, recommendations: [] });
    // The runtime's own token cannot opt in: the policy is the owner's, on the trusted surface.
    const self = await h.api('POST', '/subscriptions/owner/scheduling-policy', h.runtime, {
      optedIn: true,
      excludedAccountIds: [],
    });
    expect(self.status).toBe(403);
    const set = await h.api('POST', '/subscriptions/owner/scheduling-policy', h.consoleToken, {
      optedIn: true,
      excludedAccountIds: [],
    });
    expect([set.status, set.json.optedIn]).toEqual([200, true]);
    expect((await h.api('GET', '/subscriptions/owner/scheduling-policy', h.consoleToken)).json).toMatchObject({
      optedIn: true,
      excludedAccountIds: [],
    });
    const rest = await h.api('GET', '/subscriptions/schedule?provider=codex&model=gpt-5', h.runtime);
    expect(rest.status).toBe(200);
    expect(rest.json).toMatchObject({ mode: 'advisory', dispatch: 'not_enabled', policy: { optedIn: true } });
    expect((rest.json.recommendations as { accountId: string }[]).map((item) => item.accountId)).toEqual([online]);
    expect(rest.json.excluded).toEqual([
      {
        accountId: offline,
        workspace: null,
        group: 'gpt-5',
        reasons: [{ code: 'devices_offline', message: 'No paired device that reports this pool polled within 180 s' }],
      },
    ]);
    const client = await h.mcp(h.runtime);
    const result = await client.callTool({
      name: SCHEDULING_TOOL_NAME,
      arguments: { provider: 'codex', model: 'gpt-5' },
    });
    await client.close();
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toEqual(rest.json);
    const unknownField = await h.api('GET', '/subscriptions/schedule?provider=codex&accountIds=a', h.runtime);
    expect([unknownField.status, unknownField.json.error]).toEqual([400, 'invalid_request']);
  });

  it(`keeps a full answer over ${MAX_SCHEDULING_ACCOUNTS} accounts within the D1 queries of one Workers Free invocation`, async () => {
    const h = await setup(SCHEDULING_ON, true);
    for (let i = 0; i < MAX_SCHEDULING_ACCOUNTS + 1; i += 1) await account(h.db, `acct${i}`, T0, i % 2 === 0);
    expect(
      (
        await h.api('POST', '/subscriptions/owner/scheduling-policy', h.consoleToken, {
          optedIn: true,
          excludedAccountIds: [],
        })
      ).status,
    ).toBe(200);
    h.clock.now = T0 + MINUTE;
    const counter = h.counter();
    if (!counter) throw new Error('no counter');
    const before = counter.executed;
    const res = await h.api('GET', '/subscriptions/schedule?provider=codex', h.runtime);
    expect(res.status).toBe(200);
    expect(res.json.truncated).toBe(true);
    expect(counter.executed - before).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
  });
});
