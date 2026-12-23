import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialFits, keyFits, sameHost } from '../../src/apivault/key-host.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS } from '../../src/store/sql.js';
import { ALT_REST_HOST, CANARY, CANARY_ALT, CANARY_MEMBER, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { auditRows, type Payload } from './gateway-harness.js';
import { SHARING_ON, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * A key goes only to the host it was entered for (ADR 0034). The host is stored with the sealed key
 * and compared where the key is opened, so no sequence of moves, additions, replacements or
 * activations sends a key of an environment, the connection or a workspace member to another host.
 */

const ELSEWHERE = `https://${ALT_REST_HOST}/v1`;
const KEY = { type: 'bearer', token: CANARY };
const KEY_THERE = { type: 'bearer', token: CANARY_ALT };

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup(credential: unknown = { type: 'none' }, env?: Record<string, string>) {
  const h = await sharingSetup({ credential, ...(env ? { env } : {}) });
  const base = `/connections/${h.connectionId}`;
  const environments = async () =>
    (await h.api('GET', `${base}/environments`, h.owner)).json.items as (Payload & { id: string })[];
  const named = async (name: string) => (await environments()).find((item) => item.name === name) as Payload;
  const add = async (name: string, baseUrl: string, more: Payload = {}) => {
    const added = await h.api('POST', `${base}/environments`, h.owner, { name, baseUrl, ...more });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    return added.json.environment as Payload;
  };
  const patch = (id: string, body: Payload, query = '') =>
    h.api('PATCH', `${base}/environments/${id}${query}`, h.owner, body);
  const move = async (id: string, baseUrl: string) => {
    const moved = await patch(id, { baseUrl });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    return moved.json.environment as Payload;
  };
  const connectionKey = (key: unknown, baseUrl?: string) =>
    h.api('PATCH', base, h.owner, { credential: key, ...(baseUrl === undefined ? {} : { baseUrl }) });
  const ownKey = (id: string, key: unknown, baseUrl?: string) =>
    h.api('PUT', `${base}/environments/${id}/credential`, h.owner, {
      credential: key,
      ...(baseUrl === undefined ? {} : { baseUrl }),
    });
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'owner-1', 'agent-owner'));
  /** Approve every operation as another client of the owner. */
  const approveAll = async () => {
    const items = (await h.api('GET', `${base}/tools?limit=100`, h.ownerReview)).json.items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `${base}/tools/${item.name}`, h.ownerReview, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  /** Call `whoami` in one environment (the active one without a name); the requests it caused. */
  const callIn = async (environment?: string) => {
    const before = h.rest.requests.length;
    const result = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'whoami', arguments: {}, ...(environment ? { environment } : {}) },
    });
    return { result: JSON.stringify(result), sent: h.rest.requests.slice(before) };
  };
  const expectSent = async (environment: string | undefined, host: string, secret: string) => {
    const { result, sent } = await callIn(environment);
    expect(
      sent.map((request) => [request.host, request.headers.authorization]),
      result,
    ).toEqual([[host, `Bearer ${secret}`]]);
  };
  const expectNotSent = async (environment?: string) => {
    const { result, sent } = await callIn(environment);
    expect(sent).toEqual([]);
    expect(result).toContain('auth_required');
    expect(result).toContain('entered for another host');
  };
  return {
    ...h,
    base,
    named,
    add,
    patch,
    move,
    connectionKey,
    ownKey,
    approveAll,
    expectSent,
    expectNotSent,
    callIn,
  };
}

describe('a key stays with its host', () => {
  it("keeps an environment's own key from the host it moves to, and says one is needed", async () => {
    const h = await setup();
    const live = await h.add('live', REST_BASE_URL, { credential: KEY });
    await h.expectSent('live', REST_HOST, CANARY);
    // The same host under another path keeps it.
    await h.move(live.id, `${REST_BASE_URL}/v2`);
    expect(await h.named('live')).toMatchObject({ hasCredential: true, needsCredential: false });

    const preview = await h.patch(live.id, { baseUrl: ELSEWHERE }, '?dryRun=true');
    expect(preview.json.preview.environment).toMatchObject({ hasCredential: false, needsCredential: true });
    expect(await h.named('live')).toMatchObject({ hasCredential: true, needsCredential: false });

    expect(await h.move(live.id, ELSEWHERE)).toMatchObject({ hasCredential: false, needsCredential: true });
    await h.expectNotSent('live');
    const audited = await auditRows(h, 'gateway.api_vault.environment.update');
    expect(audited.map((row) => row.detail.hostChanged)).toEqual([false, true]);
    // Going back finds the key still there.
    await h.move(live.id, REST_BASE_URL);
    await h.expectSent('live', REST_HOST, CANARY);
    // A key entered for the new host goes there, and no longer to the old one.
    await h.move(live.id, ELSEWHERE);
    expect((await h.ownKey(live.id, KEY_THERE, ELSEWHERE)).json.environment).toMatchObject({ needsCredential: false });
    await h.expectSent('live', ALT_REST_HOST, CANARY_ALT);
    await h.move(live.id, REST_BASE_URL);
    await h.expectNotSent('live');
  });

  it("sends the connection's key from every environment of its host and from no other", async () => {
    const h = await setup(KEY);
    await h.add('same', REST_BASE_URL);
    const dryRun = await h.api('POST', `${h.base}/environments?dryRun=true`, h.owner, {
      name: 'other',
      baseUrl: ELSEWHERE,
    });
    expect(dryRun.json.preview.environment).toMatchObject({ needsCredential: true });
    const other = await h.add('other', ELSEWHERE);
    expect(other).toMatchObject({ needsCredential: true, hasCredential: false });
    await h.expectSent('same', REST_HOST, CANARY);
    await h.expectNotSent('other');
    const same = await h.named('same');
    await h.move(same.id, ELSEWHERE);
    await h.expectNotSent('same');
    // The active environment too, also once its operations were approved again.
    const prod = await h.named('prod');
    await h.move(prod.id, ELSEWHERE);
    await h.approveAll();
    await h.expectNotSent();
    // Activating another host sends the key nowhere new either.
    await h.move(prod.id, REST_BASE_URL);
    expect((await h.patch(other.id, { active: true })).status).toBe(200);
    await h.approveAll();
    await h.expectNotSent();
    await h.expectSent('prod', REST_HOST, CANARY);
  });

  it('names the environments a replaced key no longer serves', async () => {
    const h = await setup(KEY);
    await h.add('same', REST_BASE_URL);
    await h.add('eu', ELSEWHERE);
    expect((await h.connectionKey(KEY)).json).not.toHaveProperty('warnings');
    // A key stored before hosts were recorded served both hosts.
    await h.db
      .prepare('UPDATE upstream_credentials SET origins = ? WHERE connection_id = ?')
      .bind(`https://${REST_HOST} https://${ALT_REST_HOST}`, h.connectionId)
      .run();
    const dryRun = await h.api('PATCH', `${h.base}?dryRun=true`, h.owner, { credential: KEY });
    const replaced = await h.connectionKey(KEY);
    const warnings = [expect.stringMatching(/only to https:\/\/api\.rest\.test; .*environment "eu"/)];
    expect(dryRun.json.preview.warnings).toEqual(warnings);
    expect(replaced.json.warnings).toEqual(warnings);
    await h.expectNotSent('eu');
  });

  it('says why the connection needs a key after a move, not that it holds none', async () => {
    const h = await setup(KEY);
    await h.move(h.environmentId, ELSEWHERE);
    const tested = await h.api('POST', `${h.base}/test`, h.owner);
    expect(tested.json.message).toContain('entered for another host');
    expect(tested.json.health.hint).toContain('entered for another host');
  });

  it.each([
    ['none', { type: 'none' }],
    ['a placeholder', { type: 'bearer', token: 'placeholder' }],
    ['a consent', 'oauth'],
  ])("sends a connection key that replaces %s only to the active environment's host", async (_what, first) => {
    const h = await setup(first === 'oauth' ? { type: 'none' } : first);
    if (first === 'oauth') {
      await h.db.prepare("UPDATE upstream_connections SET auth_type = 'oauth' WHERE id = ?").bind(h.connectionId).run();
    }
    await h.add('other', ELSEWHERE);
    expect((await h.connectionKey(KEY)).status).toBeLessThan(300);
    await h.approveAll();
    await h.expectSent(undefined, REST_HOST, CANARY);
    await h.expectNotSent('other');
  });

  it('takes no key along when an import moves the environment, and seals the ones it brings for the new host', async () => {
    const h = await setup();
    await h.add('live', REST_BASE_URL, { credential: KEY });
    const exported = await h.api('GET', `${h.base}/export`, h.owner);
    const apply = async (baseUrl: string, credentials?: Payload) => {
      const document = JSON.parse(JSON.stringify(exported.json)) as Payload;
      for (const environment of document.environments as Payload[]) {
        if (environment.name === 'live') environment.baseUrl = baseUrl;
      }
      const body = { document: JSON.stringify(document) };
      const preview = await h.api('POST', `${h.base}/import/preview`, h.owner, body);
      const applied = await h.api('POST', `${h.base}/import/apply`, h.owner, {
        ...body,
        digest: preview.json.digest,
        conflicts: { environments: { live: { strategy: 'replace' } } },
        ...(credentials ? { credentials } : {}),
      });
      expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    };
    await apply(ELSEWHERE);
    expect(await h.named('live')).toMatchObject({ baseUrl: ELSEWHERE, needsCredential: true });
    await h.expectNotSent('live');
    await apply(REST_BASE_URL);
    await h.expectSent('live', REST_HOST, CANARY);
    await apply(ELSEWHERE, { live: KEY_THERE });
    await h.expectSent('live', ALT_REST_HOST, CANARY_ALT);
  });

  it('refuses a key typed for a host the environment has left, wherever it is typed', async () => {
    const h = await setup(KEY, { ...SHARING_ON, CONSOLE_ENABLED: 'true' });
    const ws = await sharedWorkspace(h);
    const alice = await h.manage('alice');
    const prod = await h.named('prod');
    const live = await h.add('live', REST_BASE_URL);
    const asker = await h.mcp(await h.token('mcp:discover mcp:manage', 'owner-1', 'agent-7'));
    const ask = await asker.callTool({
      name: 'api_credential_request',
      arguments: { action: 'request', collection: 'billing', environment: 'live' },
    });
    const { request } = ask.structuredContent as { request: { id: string } };
    const fulfil = (baseUrl: string) =>
      h.api('POST', `/api-credential-requests/${request.id}/fulfill`, h.owner, { credential: KEY, baseUrl });
    const member = (baseUrl: string) => h.api('PUT', ws.credentialPath, alice, { credential: KEY, baseUrl });
    await h.move(live.id, ELSEWHERE);
    await h.move(prod.id, ELSEWHERE);
    const stale = { status: 409, json: { error: 'version_stale' } };
    expect(await h.ownKey(live.id, KEY, REST_BASE_URL)).toMatchObject(stale);
    expect(await h.connectionKey(KEY, REST_BASE_URL)).toMatchObject(stale);
    expect(await member(REST_BASE_URL)).toMatchObject(stale);
    expect(await fulfil(REST_BASE_URL)).toMatchObject(stale);
    expect(await h.named('live')).toMatchObject({ hasCredential: false });
    expect(await h.named('prod')).toMatchObject({ needsCredential: true });
    // The host shown is the host it goes to: each is taken.
    expect((await h.connectionKey(KEY_THERE, ELSEWHERE)).status).toBe(200);
    const destinations = [
      { id: prod.id, name: 'prod', baseUrl: ELSEWHERE },
      { id: live.id, name: 'live', baseUrl: ELSEWHERE },
    ];
    const taken = await member(ELSEWHERE);
    expect(taken).toMatchObject({ status: 200, json: { environments: [prod.id] } });
    expect(taken.json.destinations).toEqual(expect.arrayContaining(destinations));
    expect((await fulfil(ELSEWHERE)).status).toBe(200);
    expect(await h.named('live')).toMatchObject({ hasCredential: true });
  });

  it("keeps a member's own key with the host it was entered for", async () => {
    const h = await setup(KEY);
    const ws = await sharedWorkspace(h);
    expect((await ws.setCredential('alice')).json.environments).toEqual([h.environmentId]);
    const whoami = async () => {
      const before = h.rest.requests.length;
      const result = await h.call('alice', 'whoami');
      return { result: JSON.stringify(result), sent: h.rest.requests.slice(before) };
    };
    expect(JSON.stringify((await whoami()).sent)).toContain(CANARY_MEMBER);
    await h.move(h.environmentId, ELSEWHERE);
    // Until the owner's own credential is set for this host, nothing says how a member's travels there.
    expect(await ws.setCredential('alice')).toMatchObject({ status: 409, json: { error: 'auth_required' } });
    expect((await h.connectionKey(KEY_THERE)).status).toBe(200);
    await h.approveAll();
    const refused = await whoami();
    expect(refused.sent).toEqual([]);
    expect(refused.result).toContain('entered for another host');
    const listed = await h.api('GET', `${ws.base}/credentials`, await h.manage('alice'));
    expect(listed.json.environments).toEqual([]);
  });
});

describe('the host of a key', () => {
  it('compares whole origins', () => {
    expect(sameHost('https://a.test/v1', 'https://a.test/v2/x')).toBe(true);
    expect(sameHost('https://a.test', 'https://a.test:8443')).toBe(false);
    expect(sameHost('https://a.test', 'https://a.test.evil.test')).toBe(false);
    expect(sameHost('not a url', 'not a url')).toBe(false);
    expect(keyFits(null, 'https://a.test')).toBe(false);
    expect(keyFits('', 'https://a.test')).toBe(false);
    expect(keyFits('https://a.test https://b.test', 'https://b.test/v1')).toBe(true);
    expect(keyFits('https://a.test.evil.test', 'https://a.test')).toBe(false);
    expect(credentialFits({ type: 'none' }, null, 'https://a.test')).toBe(true);
    expect(credentialFits({ type: 'api_key', headers: { 'X-Key': 'k' } }, null, 'https://a.test')).toBe(false);
  });

  it('gives keys stored before hosts were recorded the hosts they already went to', async () => {
    const db = openNodeSqlite();
    const migration = MIGRATIONS.find((entry) => entry.id === '0068_credential_hosts');
    await ensureSchema(db);
    const environment = (
      id: string,
      connection: string,
      baseUrl: string,
      ref: string,
      key: string | null,
      active = 0,
    ) =>
      db
        .prepare(
          `INSERT INTO api_environments (id, owner, connection_id, name, base_url, variables, secret_ref, active,
             created_at, updated_at, credential_key_id) VALUES (?, 'o', ?, ?, ?, '{}', ?, ?, 0, 0, ?)`,
        )
        .bind(id, connection, id, baseUrl, ref, active, key)
        .run();
    for (const [id, kind] of [
      ['shared', 'rest'],
      ['unused', 'rest'],
      ['mcp', 'mcp'],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at, kind)
           VALUES (?, 'o', ?, 'https://a.test', 'bearer', 'connected', 1, 0, 0, ?)`,
        )
        .bind(id, id, kind)
        .run();
      await db
        .prepare(
          `INSERT INTO upstream_credentials (connection_id, owner, key_id, iv, ciphertext, created_at)
           VALUES (?, 'o', 'k', 'i', 'c', 0)`,
        )
        .bind(id)
        .run();
    }
    await environment('e1', 'shared', 'https://a.test/v1', 'connection:shared', null, 1);
    await environment('e2', 'shared', 'https://a.test', 'connection:shared', null);
    await environment('e3', 'shared', 'https://b.test:8443/x/y', 'connection:shared', null);
    await environment('e4', 'shared', 'https://c.test/v1', 'environment:e4', 'k');
    await environment('e5', 'unused', 'https://d.test/v1', 'environment:e5', null, 1);
    await db
      .prepare(
        `INSERT INTO api_share_credentials (share_id, member, environment_id, key_id, iv, ciphertext, created_at)
         VALUES ('s', 'alice', 'e3', 'k', 'i', 'c', 0)`,
      )
      .run();
    // Twice: a run that was cut short is applied again.
    for (const _ of [1, 2]) for (const sql of migration?.after ?? []) await db.prepare(sql).run();
    const origins = await db
      .prepare('SELECT connection_id, origins FROM upstream_credentials ORDER BY connection_id')
      .all<{ connection_id: string; origins: string | null }>();
    const byId = new Map(origins.results.map((row) => [row.connection_id, row.origins]));
    expect((byId.get('shared') ?? '').split(' ').sort()).toEqual(['https://a.test', 'https://b.test:8443']);
    expect([byId.get('unused'), byId.get('mcp')]).toEqual([null, null]);
    const slots = await db
      .prepare('SELECT id, credential_origin FROM api_environments ORDER BY id')
      .all<{ id: string; credential_origin: string | null }>();
    expect(slots.results.filter((row) => row.credential_origin !== null)).toEqual([
      { id: 'e4', credential_origin: 'https://c.test' },
    ]);
    const members = await db.prepare('SELECT origin FROM api_share_credentials').first<{ origin: string }>();
    expect(members?.origin).toBe('https://b.test:8443');
    db.close();
  });
});
