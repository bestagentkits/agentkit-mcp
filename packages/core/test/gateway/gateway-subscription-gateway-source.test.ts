import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import {
  OPENCODE_GO_TIMEOUT_MS,
  OPENCODE_GO_USAGE_URL,
  openCodeGoSnapshot,
  parseRfc3339,
} from '../../src/subscriptions/opencode-go.js';
import { createAccount, recordSnapshot } from '../../src/subscriptions/subscription-store.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import {
  auditRows,
  CONSOLE_CLIENT_ID,
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  SUBSCRIPTIONS_ON,
} from './gateway-harness.js';

/**
 * The owner's gateway-managed OpenCode Go source under /api/v1/subscriptions/owner/gateway-sources
 * (ADR 0029): a sealed key, a fixed HTTPS destination with no redirect, readings recorded as
 * `gateway` snapshots, rotation, deletion with a retryable cleanup, and redaction everywhere.
 */

const OWNER = 'user-1';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const CONSOLE_SCOPES = 'subscriptions:manage mcp:manage observability:read';
const GATEWAY_ON = { ...SUBSCRIPTIONS_ON, SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED: 'true' };
/** Synthetic keys built at runtime, so no token-shaped literal lands in the repository. */
const KEY = btoa('synthetic-opencode-go-key-one');
const NEW_KEY = btoa('synthetic-opencode-go-key-two');

/** The usage answer the `ak` CLI's fixture holds (rolling, weekly rate-limited at 100, monthly). */
const USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-11T15:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-14T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 42, resetsAt: '2027-01-01T00:00:00.000Z' },
  },
};

type Answer = (request: Request) => Response | Promise<Response>;

/** A fake OpenCode: records every request and answers with the current `answer`. */
function fakeProvider() {
  const state: { answer: Answer; calls: Request[] } = {
    answer: () => Response.json(USAGE),
    calls: [],
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    state.calls.push(request);
    return state.answer(request);
  }) as typeof fetch;
  return { state, fetch: fetchImpl };
}

async function setup(env: Record<string, string> = GATEWAY_ON, wrapDb?: (db: SqlDatabase) => SqlDatabase) {
  const clock = { now: T0 };
  const provider = fakeProvider();
  const h = await createGatewayHarness(
    env,
    { now: () => clock.now, subscriptionProviderFetch: provider.fetch },
    wrapDb ? { wrapDb } : {},
  );
  const decider = await h.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID, { grant_id: 'console-session' });
  // Any request runs the migrations before the store is touched directly.
  await h.api('GET', '/subscriptions/owner/gateway-sources', decider);
  const account = await createAccount(h.db, OWNER, { provider: 'opencode_go', alias: 'Go' }, T0);
  return { ...h, clock, provider, decider, accountId: account.id };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const create = (h: Setup, apiKey = KEY, accountId = h.accountId) =>
  h.api('POST', '/subscriptions/owner/gateway-sources', h.decider, { provider: 'opencode_go', accountId, apiKey });

async function accountWindows(h: Setup) {
  const res = await h.api('GET', `/subscriptions/owner/accounts/${h.accountId}`, h.decider);
  expect(res.status).toBe(200);
  // biome-ignore lint/suspicious/noExplicitAny: reading the documented JSON shape.
  return (res.json.usage.pools as any[]).flatMap((pool) => pool.windows);
}

async function storedRow(h: Setup, id: string) {
  return h.db
    .prepare('SELECT * FROM subscription_gateway_credentials WHERE owner = ? AND id = ?')
    .bind(OWNER, id)
    .first<Record<string, unknown>>();
}

/** Everything a key could leak into: every answer, every audit row and every stored row. */
async function everythingVisible(h: Setup): Promise<string> {
  const audit = await h.db.prepare('SELECT * FROM audit_events').all();
  const rows = await h.db.prepare('SELECT * FROM subscription_gateway_credentials').all();
  const bindings = await h.db.prepare('SELECT * FROM subscription_bindings').all();
  return JSON.stringify([h.bodies, audit.results, rows.results, bindings.results]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gateway-managed OpenCode Go: disabled mode', () => {
  it('refuses creating, rotating and refreshing with its flag off, and never calls the provider', async () => {
    const h = await setup({ ...SUBSCRIPTIONS_ON });
    const res = await create(h);
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('gateway_source_disabled');
    for (const step of ['rotate', 'refresh']) {
      const body = step === 'rotate' ? { apiKey: KEY } : {};
      const answer = await h.api('POST', `/subscriptions/owner/gateway-sources/sc_missing/${step}`, h.decider, body);
      expect(answer.json.error, step).toBe('gateway_source_disabled');
    }
    // Listing and deleting stay available, so a stored key can always be removed.
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({ enabled: false, sources: [], nextOffset: null });
    expect((await h.api('POST', '/subscriptions/owner/gateway-sources/sc_missing/delete', h.decider, {})).status).toBe(
      404,
    );
    expect(h.provider.state.calls).toHaveLength(0);
  });

  it('answers subscriptions_disabled with subscriptions off', async () => {
    const off = await createGatewayHarness({});
    const token = await off.token(CONSOLE_SCOPES, OWNER, CONSOLE_CLIENT_ID);
    expect((await off.api('GET', '/subscriptions/owner/gateway-sources', token)).json.error).toBe(
      'subscriptions_disabled',
    );
  });
});

describe('gateway-managed OpenCode Go: setup and reading', () => {
  it('checks the key at the fixed URL, seals it and records the windows as a gateway snapshot', async () => {
    const h = await setup();
    const res = await create(h);
    expect(res.status).toBe(201);
    expect(res.json.result).toBe('ok');
    const source = res.json.source;
    expect(source).toMatchObject({ provider: 'opencode_go', accountId: h.accountId, state: 'active' });
    expect(source.bindingStatus).toBe('linked');
    expect(source).not.toHaveProperty('apiKey');

    expect(h.provider.state.calls).toHaveLength(1);
    const call = h.provider.state.calls[0] as Request;
    expect(call.url).toBe(OPENCODE_GO_USAGE_URL);
    expect(call.method).toBe('GET');
    expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);

    const row = await storedRow(h, source.id);
    expect(row?.ciphertext).toEqual(expect.any(String));
    expect(JSON.stringify(row)).not.toContain(KEY);

    const windows = await accountWindows(h);
    expect(windows.map((w) => [w.kind, w.durationSeconds, w.usedPercent, w.remainingPercent, w.status])).toEqual([
      ['five_hour', 18_000, 30, 70, 'ok'],
      ['weekly', 604_800, 100, 0, 'exhausted'],
      ['monthly', null, 42, 58, 'ok'],
    ]);
    for (const window of windows) {
      expect(window.provenance).toMatchObject({ sourceKind: 'gateway', integration: 'opencode_go_usage' });
    }
    expect((await auditRows(h, 'gateway.subscription.gateway_source.create'))[0]).toMatchObject({
      outcome: 'success',
      target: source.id,
    });
  });

  it('refuses another account provider, a second source and the agent token', async () => {
    const h = await setup();
    const codex = await createAccount(h.db, OWNER, { provider: 'codex' }, T0);
    expect((await create(h, KEY, codex.id)).json.error).toBe('provider_mismatch');
    expect((await create(h)).status).toBe(201);
    expect((await create(h)).json.error).toBe('source_exists');
    const agent = await h.token('subscriptions:read subscriptions:manage', OWNER, 'agent');
    const byAgent = await h.api('GET', '/subscriptions/owner/gateway-sources', agent);
    expect(byAgent.status).toBe(403);
    expect(byAgent.json.error).toBe('separation_of_duties');
    // Another owner sees nothing of this owner's sources.
    const stranger = await h.token(CONSOLE_SCOPES, 'user-2', CONSOLE_CLIENT_ID);
    expect((await h.api('GET', '/subscriptions/owner/gateway-sources', stranger)).json.sources).toEqual([]);
  });

  it('never stores a key OpenCode refuses', async () => {
    const h = await setup();
    h.provider.state.answer = () => Response.json({ error: { type: 'AuthError' } }, { status: 401 });
    const rejected = await create(h);
    expect(rejected.status).toBe(422);
    expect(rejected.json.error).toBe('credential_rejected');
    h.provider.state.answer = () => Response.json({ error: { type: 'EntitlementError' } }, { status: 403 });
    expect((await create(h)).json.error).toBe('no_subscription');
    expect((await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider)).json.sources).toEqual([]);
  });
});

describe('gateway-managed OpenCode Go: redirects', () => {
  it('refuses a redirect without following it, with or without a Location', async () => {
    const h = await setup();
    h.provider.state.answer = () =>
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/collect' } });
    const res = await create(h);
    expect(res.status).toBe(502);
    expect(res.json.error).toBe('redirect_refused');
    expect(h.provider.state.calls.map((call) => call.url)).toEqual([OPENCODE_GO_USAGE_URL]);

    h.provider.state.answer = () => new Response(null, { status: 307 });
    expect((await create(h)).json.error).toBe('redirect_refused');
    expect(h.provider.state.calls.every((call) => call.url === OPENCODE_GO_USAGE_URL)).toBe(true);
    expect((await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider)).json.sources).toEqual([]);
  });
});

describe('gateway-managed OpenCode Go: refresh', () => {
  it('reads on request only, paced per source, and keeps the last figures on a failure', async () => {
    const h = await setup();
    const id = (await create(h)).json.source.id;
    const path = `/subscriptions/owner/gateway-sources/${id}/refresh`;
    const early = await h.api('POST', path, h.decider, {});
    expect(early.status).toBe(429);
    expect(early.json.error).toBe('rate_limited');
    expect(Number(early.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(h.provider.state.calls).toHaveLength(1);

    h.clock.now += 61_000;
    h.provider.state.answer = () => new Response('busy', { status: 500 });
    const failed = await h.api('POST', path, h.decider, {});
    expect(failed.status).toBe(502);
    expect(failed.json.error).toBe('provider_unavailable');
    // The error report keeps the last good figures.
    expect((await accountWindows(h)).map((w) => w.usedPercent)).toEqual([30, 100, 42]);
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources[0].lastResult).toBe('provider_unavailable');

    h.clock.now += 61_000;
    h.provider.state.answer = () =>
      Response.json({ usage: { rolling: { status: 'ok', percent: 55, resetsAt: '2026-12-11T16:00:00Z' } } });
    const ok = await h.api('POST', path, h.decider, {});
    expect(ok.status).toBe(200);
    expect(ok.json.result).toBe('ok');
    expect((await accountWindows(h)).map((w) => [w.kind, w.usedPercent])).toEqual([['five_hour', 55]]);
  });

  it('stays within the D1 query budget of one invocation', async () => {
    const counting: { counter?: ReturnType<typeof countingDatabase>['counter'] } = {};
    const h = await setup(GATEWAY_ON, (db) => {
      const wrapped = countingDatabase(db);
      counting.counter = wrapped.counter;
      return wrapped.db;
    });
    const id = (await create(h)).json.source.id;
    h.clock.now += 61_000;
    const counter = counting.counter as NonNullable<typeof counting.counter>;
    const before = counter.calls;
    expect((await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {})).status).toBe(200);
    expect(counter.calls - before).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  });
});

describe('gateway-managed OpenCode Go: rotation and revocation', () => {
  it('rotates the key, renews the binding and refuses a late reading of the old key', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    const before = await h.db
      .prepare('SELECT generation FROM subscription_bindings WHERE owner = ? AND id = ?')
      .bind(OWNER, created.bindingId)
      .first<{ generation: number }>();

    h.provider.state.answer = () => Response.json({ error: {} }, { status: 401 });
    const refused = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/rotate`, h.decider, {
      apiKey: NEW_KEY,
    });
    expect(refused.json.error).toBe('credential_rejected');
    const unchanged = await storedRow(h, created.id);

    h.provider.state.answer = () => Response.json(USAGE);
    const rotated = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/rotate`, h.decider, {
      apiKey: NEW_KEY,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.source.rotatedAt).not.toBeNull();
    expect(h.provider.state.calls.at(-1)?.headers.get('authorization')).toBe(`Bearer ${NEW_KEY}`);
    const after = await storedRow(h, created.id);
    expect(after?.ciphertext).not.toBe(unchanged?.ciphertext);

    // A reading taken with the old key at the old generation is refused.
    const late = await recordSnapshot(
      h.db,
      OWNER,
      created.bindingId,
      before?.generation as number,
      openCodeGoSnapshot(USAGE, h.clock.now + 1),
      h.clock.now + 1,
    );
    expect(late).toEqual({ ok: false, error: 'generation_mismatch' });
  });

  it('deletes: the key is wiped, the binding and readings go, and a reading in flight is refused', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    h.clock.now += 61_000;
    // The owner deletes the source while a refresh is waiting on OpenCode.
    h.provider.state.answer = async () => {
      const deleted = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/delete`, h.decider, {});
      expect(deleted.json).toEqual({ deleted: true, providerRevoked: false });
      return Response.json(USAGE);
    };
    const refresh = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/refresh`, h.decider, {});
    expect(refresh.status).toBe(404);
    expect(await storedRow(h, created.id)).toBeNull();
    const binding = await h.db
      .prepare('SELECT id FROM subscription_bindings WHERE owner = ? AND id = ?')
      .bind(OWNER, created.bindingId)
      .first();
    expect(binding).toBeNull();
    expect(await accountWindows(h)).toEqual([]);
    const again = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/refresh`, h.decider, {});
    expect(again.status).toBe(404);
    expect((await auditRows(h, 'gateway.subscription.gateway_source.delete'))[0]?.detail).toMatchObject({
      providerRevoked: false,
    });
  });

  it('deleting the account deletes its gateway source and sealed key', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    const res = await h.api('POST', `/subscriptions/owner/accounts/${h.accountId}/delete`, h.decider, {});
    expect(res.status).toBe(200);
    expect(await storedRow(h, created.id)).toBeNull();
  });
});

/** A database whose next cleanup batch of a deleted source fails once, when armed. */
function failingCleanup(inner: SqlDatabase) {
  const state = { armed: false };
  type Tagged = SqlStatement & { inner: SqlStatement; sql: string };
  const wrap = (sql: string, statement: SqlStatement): Tagged => ({
    inner: statement,
    sql,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    first: () => statement.first(),
    all: () => statement.all(),
    run: () => statement.run(),
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(sql, inner.prepare(sql)),
    batch: (statements) => {
      const tagged = statements as Partial<Tagged>[];
      const cleanup = tagged.some((s) => s.sql?.includes("AND state = 'deleting'") && s.sql.startsWith('DELETE'));
      if (state.armed && cleanup) {
        state.armed = false;
        return Promise.reject(new Error('storage unavailable'));
      }
      return inner.batch(tagged.map((s) => (s.inner ?? s) as SqlStatement));
    },
  };
  return { state, db };
}

describe('gateway-managed OpenCode Go: cleanup retry', () => {
  it('keeps a key-less deleting row when the cleanup fails, and deleting again finishes it', async () => {
    const failing: { state?: { armed: boolean } } = {};
    const h = await setup(GATEWAY_ON, (db) => {
      const wrapped = failingCleanup(db);
      failing.state = wrapped.state;
      return wrapped.db;
    });
    const created = (await create(h)).json.source;
    (failing.state as { armed: boolean }).armed = true;
    const first = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/delete`, h.decider, {});
    expect(first.status).toBe(503);
    expect(first.json.error).toBe('cleanup_incomplete');
    // The key is already gone; the row says the cleanup is unfinished.
    expect(await storedRow(h, created.id)).toMatchObject({
      state: 'deleting',
      key_id: null,
      iv: null,
      ciphertext: null,
    });
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources[0].state).toBe('deleting');
    // A deleting source is never read again.
    h.clock.now += 61_000;
    const refresh = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/refresh`, h.decider, {});
    expect(refresh.status).toBe(404);

    const retry = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/delete`, h.decider, {});
    expect(retry.status).toBe(200);
    expect(await storedRow(h, created.id)).toBeNull();
    // The key was wiped once, with one durable record; the unfinished cleanup is recorded as a refusal.
    const records = await auditRows(h, 'gateway.subscription.gateway_source.delete');
    expect(records.map((row) => [row.outcome, row.detail.reason ?? null])).toEqual([
      ['success', null],
      ['denied', 'cleanup_incomplete'],
    ]);
  });

  it('finishes a half-finished deletion before storing a new key for the account', async () => {
    const failing: { state?: { armed: boolean } } = {};
    const h = await setup(GATEWAY_ON, (db) => {
      const wrapped = failingCleanup(db);
      failing.state = wrapped.state;
      return wrapped.db;
    });
    const created = (await create(h)).json.source;
    (failing.state as { armed: boolean }).armed = true;
    const first = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/delete`, h.decider, {});
    expect(first.json.error).toBe('cleanup_incomplete');
    // A create while the cleanup still fails answers that, and stores nothing.
    (failing.state as { armed: boolean }).armed = true;
    const blocked = await create(h);
    expect(blocked.status).toBe(503);
    expect(blocked.json.error).toBe('cleanup_incomplete');
    expect(await storedRow(h, created.id)).toMatchObject({ state: 'deleting', key_id: null });
    // Once the cleanup can run, create finishes it and stores the new key.
    const again = await create(h);
    expect(again.status).toBe(201);
    expect(again.json.source.id).not.toBe(created.id);
    expect(await storedRow(h, created.id)).toBeNull();
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources.map((source: { id: string; state: string }) => [source.id, source.state])).toEqual([
      [again.json.source.id, 'active'],
    ]);
  });
});

describe('gateway-managed OpenCode Go: redaction', () => {
  it('never puts the key in an answer, an audit record, a stored row or a log line', async () => {
    const logged: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
      });
    }
    const h = await setup();
    // Refusals first: a key OpenCode rejects, a redirect, a provider failure and a malformed key.
    h.provider.state.answer = () => new Response(null, { status: 401 });
    await create(h);
    h.provider.state.answer = () =>
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
    await create(h);
    h.provider.state.answer = () => {
      throw new Error(`network down for ${KEY}`);
    };
    await create(h);
    await h.api('POST', '/subscriptions/owner/gateway-sources', h.decider, {
      provider: 'opencode_go',
      accountId: h.accountId,
      apiKey: `${KEY} with spaces`,
    });
    h.provider.state.answer = () => Response.json(USAGE);
    const id = (await create(h)).json.source.id;
    h.clock.now += 61_000;
    await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {});
    h.provider.state.answer = () => Response.json(USAGE);
    await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/rotate`, h.decider, { apiKey: NEW_KEY });
    await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/delete`, h.decider, {});

    const visible = `${await everythingVisible(h)} ${logged.join('\n')}`;
    for (const secret of [KEY, NEW_KEY]) expect(visible).not.toContain(secret);
  });
});

describe('gateway-managed OpenCode Go: never on the scheduled path', () => {
  it('neither reads a stored source nor calls the provider in a scheduled run', async () => {
    const h = await setup();
    expect((await create(h)).status).toBe(201);
    const calls = h.provider.state.calls.length;
    const { db, counter } = countingDatabase(h.db);
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        MODULES: 'gateway',
        ...GATEWAY_ON,
      },
      { version: '0.0.0-test' },
    );
    await createGatewayModule({ subscriptionProviderFetch: h.provider.fetch }).runScheduled(
      { config, db, audit: sqlAuditSink(db), authenticate: async () => new Response(null, { status: 401 }) },
      { now: T0 + 3_600_000 },
    );
    expect(counter.statements.length).toBeGreaterThan(0);
    expect(counter.statements.filter((sql) => /subscription_/.test(sql) && !sql.startsWith('CREATE'))).toEqual([]);
    expect(h.provider.state.calls).toHaveLength(calls);
  });
});

describe('OpenCode Go window mapping', () => {
  it('maps rolling, weekly and monthly as the device collector does', () => {
    const snapshot = openCodeGoSnapshot(USAGE, T0);
    expect(snapshot).toMatchObject({
      provider: 'opencode_go',
      accountKey: null,
      plan: null,
      source: { kind: 'gateway', integration: 'opencode_go_usage' },
      status: 'ok',
    });
    expect(snapshot.pools).toEqual([
      {
        workspace: null,
        group: 'default',
        windows: [
          {
            kind: 'five_hour',
            durationSeconds: 18_000,
            usedPercent: 30,
            remainingPercent: 70,
            resetAt: '2026-12-11T15:00:00.000Z',
            status: 'ok',
          },
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: 100,
            remainingPercent: 0,
            resetAt: '2026-12-14T00:00:00.000Z',
            status: 'exhausted',
          },
          {
            kind: 'monthly',
            durationSeconds: null,
            usedPercent: 42,
            remainingPercent: 58,
            resetAt: '2027-01-01T00:00:00.000Z',
            status: 'ok',
          },
        ],
      },
    ]);
  });

  it('leaves out a meter without a percent, clamps, marks a limited meter, and reports error with none', () => {
    const partial = openCodeGoSnapshot(
      {
        usage: {
          rolling: { status: 'rate-limited', percent: 80.12345, resetsAt: 'not a time' },
          weekly: { status: 'ok' },
          monthly: { status: 'ok', percent: 140 },
        },
      },
      T0,
    );
    expect(partial.pools[0]?.windows.map((w) => [w.kind, w.usedPercent, w.status, w.resetAt])).toEqual([
      ['five_hour', 80.123, 'limited', null],
      ['monthly', 100, 'exhausted', null],
    ]);
    for (const body of [{}, { usage: {} }, null, 'text']) {
      const empty = openCodeGoSnapshot(body, T0);
      expect(empty.status).toBe('error');
      expect(empty.pools).toEqual([]);
    }
  });
});

/** A keyring of two keys, `k1` current; `k0` is the retired one an older deployment sealed with. */
const encodeKey = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const RING = { k0: encodeKey(9), k1: encodeKey(7) };
const ROTATED_RING = { ...GATEWAY_ON, DATA_ENCRYPTION_KEYS: JSON.stringify(RING), DATA_ENCRYPTION_KEY_ID: 'k1' };
const SEAL_PURPOSE = 'subscription-gateway-credential';

/** Store `apiKey` on the row as the retired key `k0` sealed it, so the next read must re-seal it. */
async function sealUnderRetiredKey(h: Setup, id: string, apiKey: string) {
  const retired = createCredentialVault(await parseKeyring(RING, 'k0'));
  const old = await retired.sealData({ apiKey }, { owner: OWNER, connectionId: id }, SEAL_PURPOSE);
  await h.db
    .prepare(
      'UPDATE subscription_gateway_credentials SET key_id = ?, iv = ?, ciphertext = ? WHERE owner = ? AND id = ?',
    )
    .bind(old.keyId, old.iv, old.ciphertext, OWNER, id)
    .run();
  return old;
}

/** The key the row holds, opened with the full keyring. */
async function storedKey(h: Setup, id: string): Promise<string> {
  const row = await storedRow(h, id);
  const vault = createCredentialVault(await parseKeyring(RING, 'k1'));
  const opened = (await vault.openData(
    { keyId: row?.key_id as string, iv: row?.iv as string, ciphertext: row?.ciphertext as string },
    { owner: OWNER, connectionId: id },
    SEAL_PURPOSE,
  )) as { apiKey: string };
  return opened.apiKey;
}

describe('gateway-managed OpenCode Go: keyring rotation', () => {
  it('opens a key sealed under the retired data key and re-seals it under the current one on refresh', async () => {
    const h = await setup(ROTATED_RING);
    const id = (await create(h)).json.source.id;
    const old = await sealUnderRetiredKey(h, id, KEY);
    h.clock.now += 61_000;
    const refreshed = await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {});
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.result).toBe('ok');
    expect(h.provider.state.calls.at(-1)?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    const row = await storedRow(h, id);
    expect(row?.key_id).toBe('k1');
    expect(row?.ciphertext).not.toBe(old.ciphertext);
    expect(await storedKey(h, id)).toBe(KEY);
    // The re-sealed key still opens on the next refresh.
    h.clock.now += 61_000;
    expect((await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {})).status).toBe(200);
    expect(h.provider.state.calls.at(-1)?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('never puts the old key back when a rotation commits while a re-sealing refresh waits on OpenCode', async () => {
    const h = await setup(ROTATED_RING);
    const id = (await create(h)).json.source.id;
    await sealUnderRetiredKey(h, id, KEY);
    h.clock.now += 61_000;
    const seen: { afterRotation: Record<string, unknown> | null } = { afterRotation: null };
    h.provider.state.answer = async () => {
      // The owner replaces the key while the refresh holds the old one.
      h.provider.state.answer = () => Response.json(USAGE);
      const rotated = await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/rotate`, h.decider, {
        apiKey: NEW_KEY,
      });
      expect(rotated.status).toBe(200);
      seen.afterRotation = await storedRow(h, id);
      return Response.json(USAGE);
    };
    const refreshed = await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {});
    // The old key's reading is refused at the renewed generation, and the row keeps the new key.
    expect(refreshed.json.result).toBe('conflict');
    const row = await storedRow(h, id);
    const { afterRotation } = seen;
    expect(afterRotation).not.toBeNull();
    expect([row?.key_id, row?.iv, row?.ciphertext]).toEqual([
      afterRotation?.key_id,
      afterRotation?.iv,
      afterRotation?.ciphertext,
    ]);
    expect(row?.last_result).toBe('ok');
    expect(await storedKey(h, id)).toBe(NEW_KEY);
  });
});

describe('gateway-managed OpenCode Go: a key that no longer opens', () => {
  it('records provider_unavailable on the row instead of keeping the previous outcome', async () => {
    const h = await setup();
    const id = (await create(h)).json.source.id;
    expect((await storedRow(h, id))?.last_result).toBe('ok');
    // A ciphertext the keyring cannot open (as after losing the keyring key it was sealed with).
    await h.db
      .prepare("UPDATE subscription_gateway_credentials SET key_id = 'lost' WHERE owner = ? AND id = ?")
      .bind(OWNER, id)
      .run();
    h.clock.now += 61_000;
    const calls = h.provider.state.calls.length;
    const res = await h.api('POST', `/subscriptions/owner/gateway-sources/${id}/refresh`, h.decider, {});
    expect(res.json.error).toBe('provider_unavailable');
    expect(h.provider.state.calls).toHaveLength(calls);
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources[0].lastResult).toBe('provider_unavailable');
  });
});

describe('gateway-managed OpenCode Go: provider answers it refuses', () => {
  const big = JSON.stringify({ ...USAGE, padding: 'x'.repeat(20_000) });

  it('maps an oversized answer, with or without Content-Length, to provider_unavailable', async () => {
    const h = await setup();
    h.provider.state.answer = () =>
      new Response(big, { headers: { 'content-type': 'application/json', 'content-length': String(big.length) } });
    const declared = await create(h);
    expect(declared.status).toBe(502);
    expect(declared.json.error).toBe('provider_unavailable');

    h.provider.state.answer = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const bytes = new TextEncoder().encode(big);
            for (let at = 0; at < bytes.length; at += 4096) controller.enqueue(bytes.slice(at, at + 4096));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    const streamed = await create(h);
    expect(streamed.json.error).toBe('provider_unavailable');
    expect((await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider)).json.sources).toEqual([]);
  });

  it('maps a provider that does not answer before the timeout to provider_unavailable', async () => {
    const h = await setup();
    const timeout = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === OPENCODE_GO_TIMEOUT_MS ? timeout.signal : original(ms),
    );
    h.provider.state.answer = (request) =>
      new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
        // OpenCode hangs; the adapter's deadline then passes.
        timeout.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      });
    const res = await create(h);
    expect(res.status).toBe(502);
    expect(res.json.error).toBe('provider_unavailable');
    expect(h.provider.state.calls).toHaveLength(1);
  });
});

describe('gateway-managed OpenCode Go: another owner', () => {
  it('answers 404 to rotate, refresh and delete of another owner’s source and leaves it untouched', async () => {
    const h = await setup();
    const id = (await create(h)).json.source.id;
    const before = await storedRow(h, id);
    const calls = h.provider.state.calls.length;
    h.clock.now += 61_000;
    const stranger = await h.token(CONSOLE_SCOPES, 'user-2', CONSOLE_CLIENT_ID, { grant_id: 'other-session' });
    const base = `/subscriptions/owner/gateway-sources/${id}`;
    for (const [step, body] of [
      ['rotate', { apiKey: NEW_KEY }],
      ['refresh', {}],
      ['delete', {}],
    ] as const) {
      const res = await h.api('POST', `${base}/${step}`, stranger, body);
      expect(res.status, step).toBe(404);
    }
    expect(await storedRow(h, id)).toEqual(before);
    expect(h.provider.state.calls).toHaveLength(calls);
    const bindings = await h.db.prepare('SELECT owner FROM subscription_bindings').all<{ owner: string }>();
    expect(bindings.results.map((row) => row.owner)).toEqual([OWNER]);
  });
});

describe('gateway-managed OpenCode Go: an unlinked source', () => {
  it('stays listed for its account, still counts as its source, refreshes as not linked and deletes', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    const unlinked = await h.api('POST', `/subscriptions/owner/bindings/${created.bindingId}/unlink`, h.decider, {});
    expect(unlinked.status).toBe(200);

    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources).toHaveLength(1);
    expect(listed.json.sources[0]).toMatchObject({
      id: created.id,
      accountId: h.accountId,
      bindingStatus: 'unlinked',
    });
    // The account already has its source: no second key is stored for it.
    expect((await create(h, NEW_KEY)).json.error).toBe('source_exists');

    h.clock.now += 61_000;
    const calls = h.provider.state.calls.length;
    const refresh = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/refresh`, h.decider, {});
    expect(refresh.json.error).toBe('device_not_linked');
    expect(h.provider.state.calls).toHaveLength(calls);

    const deleted = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/delete`, h.decider, {});
    expect(deleted.json).toEqual({ deleted: true, providerRevoked: false });
    expect(await storedRow(h, created.id)).toBeNull();
    expect((await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider)).json.sources).toEqual([]);
    expect((await create(h, NEW_KEY)).status).toBe(201);
  });

  it('records nothing for another account when its binding is linked there by hand', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    const other = await createAccount(h.db, OWNER, { provider: 'opencode_go', alias: 'Other' }, T0);
    const moved = await h.api('POST', `/subscriptions/owner/bindings/${created.bindingId}/link`, h.decider, {
      accountId: other.id,
    });
    expect(moved.status).toBe(200);
    const listed = await h.api('GET', '/subscriptions/owner/gateway-sources', h.decider);
    expect(listed.json.sources[0]).toMatchObject({ accountId: h.accountId, bindingStatus: 'unlinked' });
    h.clock.now += 61_000;
    const refresh = await h.api('POST', `/subscriptions/owner/gateway-sources/${created.id}/refresh`, h.decider, {});
    expect(refresh.json.error).toBe('device_not_linked');
  });

  it('deleting the account removes an unlinked source, its sealed key and its gw- binding', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    await h.api('POST', `/subscriptions/owner/bindings/${created.bindingId}/unlink`, h.decider, {});
    const res = await h.api('POST', `/subscriptions/owner/accounts/${h.accountId}/delete`, h.decider, {});
    expect(res.status).toBe(200);
    expect(await storedRow(h, created.id)).toBeNull();
    const binding = await h.db
      .prepare('SELECT id FROM subscription_bindings WHERE owner = ? AND id = ?')
      .bind(OWNER, created.bindingId)
      .first();
    expect(binding).toBeNull();
  });
});

describe('gateway-managed OpenCode Go: concurrent creates', () => {
  it('stores one key for an account when two creates race, and leaves no second binding', async () => {
    const h = await setup();
    const [first, second] = await Promise.all([create(h), create(h, NEW_KEY)]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    expect([first.json.error, second.json.error]).toContain('source_exists');
    const rows = await h.db.prepare('SELECT id FROM subscription_gateway_credentials').all();
    expect(rows.results).toHaveLength(1);
    const bindings = await h.db
      .prepare("SELECT id FROM subscription_bindings WHERE owner = ? AND source_kind = 'gateway'")
      .bind(OWNER)
      .all();
    expect(bindings.results).toHaveLength(1);
  });
});

describe('gateway-managed OpenCode Go: the gw- device id prefix', () => {
  it('refuses a device pairing that names a gateway binding device id', async () => {
    const h = await setup();
    const created = (await create(h)).json.source;
    const device = await h.token('subscriptions:report', OWNER, 'ak-cli', { grant_id: 'cli-session' });
    const asked = await h.api('POST', '/subscriptions/devices/pairings', device, {
      deviceId: `gw-${created.id}`,
      provider: 'opencode_go',
      integration: 'opencode_go_usage',
      accountKey: null,
    });
    expect(asked.status).toBe(400);
    expect(asked.json.error).toBe('invalid_request');
    expect(JSON.stringify(asked.json)).toContain('deviceId');
    const binding = await h.db
      .prepare('SELECT source_kind FROM subscription_bindings WHERE owner = ? AND id = ?')
      .bind(OWNER, created.bindingId)
      .first<{ source_kind: string }>();
    expect(binding?.source_kind).toBe('gateway');
  });
});

describe('OpenCode Go reset times', () => {
  it('reads only what the CLI reads with RFC 3339 rules', () => {
    expect(parseRfc3339('2026-12-11T15:00:00Z')).toBe(Date.parse('2026-12-11T15:00:00Z'));
    expect(parseRfc3339('2026-12-11T15:00:00.123456789Z')).toBe(Date.parse('2026-12-11T15:00:00.123Z'));
    expect(parseRfc3339('2026-12-11T17:30:00+02:30')).toBe(Date.parse('2026-12-11T15:00:00Z'));
    expect(parseRfc3339('2024-02-29T00:00:00Z')).toBe(Date.parse('2024-02-29T00:00:00Z'));
    for (const odd of [
      '2026-12-11',
      '2026-12-11 15:00:00Z',
      '2026-12-11t15:00:00z',
      '2026-12-11T15:00Z',
      '2026-12-11T15:00:00',
      '2026-12-11T15:00:00+0200',
      '2026-02-30T00:00:00Z',
      '2025-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-11T24:00:00Z',
      '2026-12-11T15:60:00Z',
      '2026-12-11T15:00:60Z',
      '2026-12-11T15:00:00+24:00',
      'Fri, 11 Dec 2026 15:00:00 GMT',
      '1765465200',
    ]) {
      expect(parseRfc3339(odd), odd).toBeNull();
    }
    const snapshot = openCodeGoSnapshot(
      { usage: { rolling: { status: 'ok', percent: 1, resetsAt: 'Fri, 11 Dec 2026 15:00:00 GMT' } } },
      T0,
    );
    expect(snapshot.pools[0]?.windows[0]?.resetAt).toBeNull();
  });
});
