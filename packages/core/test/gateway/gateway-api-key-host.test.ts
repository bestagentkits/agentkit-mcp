import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALT_REST_HOST, CANARY, CANARY_MEMBER, REST_BASE_URL } from '../upstream/fake-rest.js';
import type { Payload } from './gateway-harness.js';
import { sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * A key goes only to the host it was entered for (ADR 0034): moving an environment to another host, or
 * adding one at another host, never takes an environment's, the connection's or a member's key along.
 */

const ELSEWHERE = `https://${ALT_REST_HOST}/v1`;
const KEY = { type: 'bearer', token: CANARY };

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup(credential: unknown = { type: 'none' }) {
  const h = await sharingSetup({ credential });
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
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'owner-1', 'agent-owner'));
  /** Call `whoami` in one environment; the requests it caused. */
  const callIn = async (environment: string) => {
    const before = h.rest.requests.length;
    const result = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'whoami', arguments: {}, environment },
    });
    return { result: JSON.stringify(result), sent: h.rest.requests.slice(before) };
  };
  const expectNoKey = async (environment: string) => {
    const { result, sent } = await callIn(environment);
    expect(JSON.stringify(sent)).not.toContain(CANARY);
    expect(result).toContain('auth_required');
  };
  return { ...h, base, environments, named, add, patch, callIn, expectNoKey };
}

describe('a key stays with its host', () => {
  it("empties an environment's own slot when it moves to another host, and only then", async () => {
    const h = await setup();
    const live = await h.add('live', REST_BASE_URL, { credential: KEY });
    expect(JSON.stringify((await h.callIn('live')).sent)).toContain(CANARY);
    // The same host under another path keeps it.
    expect((await h.patch(live.id, { baseUrl: `${REST_BASE_URL}/v2` })).status).toBe(200);
    expect(await h.named('live')).toMatchObject({ hasCredential: true });

    const preview = await h.patch(live.id, { baseUrl: ELSEWHERE }, '?dryRun=true');
    expect(preview.json.effects).toContain('credential_removed');
    expect(preview.json.preview.environment.hasCredential).toBe(false);
    expect(await h.named('live')).toMatchObject({ hasCredential: true });

    expect((await h.patch(live.id, { baseUrl: ELSEWHERE })).status).toBe(200);
    expect(await h.named('live')).toMatchObject({ hasCredential: false, baseUrl: ELSEWHERE });
    await h.expectNoKey('live');
    // Going back does not bring it back.
    expect((await h.patch(live.id, { baseUrl: REST_BASE_URL })).status).toBe(200);
    await h.expectNoKey('live');
  });

  it("never sends the connection's credential to a host it was not entered for", async () => {
    const h = await setup(KEY);
    // The same host shares it, another one starts empty.
    await h.add('same', `${REST_BASE_URL}`);
    const other = await h.add('other', ELSEWHERE);
    expect(JSON.stringify((await h.callIn('same')).sent)).toContain(CANARY);
    expect(other.secretRef).toBe(`environment:${other.id}`);
    await h.expectNoKey('other');
    // Nor does one that shared it take it along.
    const same = await h.named('same');
    expect((await h.patch(same.id, { baseUrl: ELSEWHERE })).status).toBe(200);
    await h.expectNoKey('same');
    // The active environment too, once a person approved its operations there.
    const [active] = (await h.environments()).filter((item) => item.active);
    const moved = await h.patch((active as Payload).id, { baseUrl: ELSEWHERE });
    expect(moved.json.environment.secretRef).toBe(`environment:${(active as Payload).id}`);
  });

  it('keeps a first connection credential with the active host', async () => {
    const h = await setup();
    await h.add('same', REST_BASE_URL);
    await h.add('other', ELSEWHERE);
    // Without a credential every host is called as it is.
    expect((await h.callIn('other')).sent).toHaveLength(1);
    expect((await h.api('PATCH', h.base, h.owner, { credential: KEY })).status).toBeLessThan(300);
    expect((await h.named('same')).secretRef).toBe(`connection:${h.connectionId}`);
    expect((await h.named('other')).secretRef).toMatch(/^environment:/);
  });

  it('leaves the key behind when an import moves the environment', async () => {
    const h = await setup();
    await h.add('live', REST_BASE_URL, { credential: KEY });
    const exported = await h.api('GET', `${h.base}/export`, h.owner);
    const document = JSON.parse(JSON.stringify(exported.json)) as Payload;
    for (const environment of document.environments as Payload[]) {
      if (environment.name === 'live') environment.baseUrl = ELSEWHERE;
    }
    const body = { document: JSON.stringify(document) };
    const preview = await h.api('POST', `${h.base}/import/preview`, h.owner, body);
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    const apply = (query = '') =>
      h.api('POST', `${h.base}/import/apply${query}`, h.owner, {
        ...body,
        digest: preview.json.digest,
        conflicts: { environments: { live: { strategy: 'replace' } } },
      });
    expect((await apply('?dryRun=true')).json.effects).toContain('credential_removed');
    const applied = await apply();
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(await h.named('live')).toMatchObject({ baseUrl: ELSEWHERE, hasCredential: false });
  });

  it('refuses a key typed for a host the environment has left', async () => {
    const h = await setup();
    const live = await h.add('live', REST_BASE_URL);
    await h.patch(live.id, { baseUrl: ELSEWHERE });
    const put = (baseUrl?: string) =>
      h.api('PUT', `${h.base}/environments/${live.id}/credential`, h.owner, { credential: KEY, baseUrl });
    expect(await put(REST_BASE_URL)).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    expect(await h.named('live')).toMatchObject({ hasCredential: false });
    expect((await put(ELSEWHERE)).status).toBe(200);
  });

  it("drops the workspace members' own credentials with the move", async () => {
    const h = await setup(KEY);
    const ws = await sharedWorkspace(h);
    expect((await ws.setCredential('alice')).status).toBe(200);
    const count = async () =>
      (await h.db.prepare('SELECT COUNT(*) AS n FROM api_share_credentials').first<{ n: number }>())?.n;
    expect(await count()).toBe(1);
    const [active] = await h.environments();
    await h.patch((active as Payload).id, { baseUrl: `${REST_BASE_URL}/v2` });
    expect(await count()).toBe(1);
    await h.patch((active as Payload).id, { baseUrl: ELSEWHERE });
    expect(await count()).toBe(0);
    expect(JSON.stringify(h.rest.requests)).not.toContain(CANARY_MEMBER);
  });
});
