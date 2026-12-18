import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALT_REST_HOST, CANARY, CANARY_ALT, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * A REST operation's approval covers only the definition a person reviewed (ADR 0033): a manage-only
 * client (an agent's management token in particular) can never bring an approved operation back
 * without a fresh review by another client, whether it adds a deleted operation back unchanged,
 * edits a definition back to one approved earlier, or does either through an import.
 */

const MANAGE = 'mcp:manage';
const ON = { API_VAULT_ENABLED: 'true' };

const GET_ITEM = { name: 'get_item', method: 'GET', path: '/items/{id}', risk: 'read' };
const GET_ITEM_ELSEWHERE = { name: 'get_item', method: 'GET', path: '/elsewhere/{id}', risk: 'read' };

async function setup() {
  const rest = createFakeRest();
  const h = await createGatewayHarness(ON, { resolver: async () => ['93.184.216.34'] }, { intercept: rest.handle });
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  // The agent edits through its own management token; it never holds `mcp:invoke`.
  const author = await h.token(MANAGE, 'user-1', 'agent-author');
  const authorTools = await h.mcp(author);
  const invoker = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'agent-7'));
  const agent = async (name: string, args: Record<string, unknown>, as: Client = authorTools) => {
    const result = await as.callTool({ name, arguments: args });
    expect(result.isError, `${name} ${JSON.stringify(payload(result))}`).toBeFalsy();
    return payload(result);
  };
  const created = await agent('api_collections', {
    action: 'create',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    operations: [GET_ITEM, { name: 'list_items', method: 'GET', path: '/items', risk: 'read' }],
  });
  const id = (created.connection as Payload).id as string;
  const tool = async (name: string) =>
    ((await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[]).find(
      (entry) => entry.name === name,
    );
  const approve = (name: string, fingerprint: unknown, as = reviewer) =>
    h.api('PATCH', `/connections/${id}/tools/${name}`, as, { approve: true, fingerprint });
  const approveAll = async () => {
    for (const name of ['get_item', 'list_items']) {
      const current = await tool(name);
      if (current?.state !== 'quarantined') continue;
      expect((await approve(name, current.fingerprint)).status).toBe(200);
    }
  };
  const approvedFingerprint = async (name: string) =>
    (
      await h.db
        .prepare('SELECT approved_fingerprint FROM catalog_tools WHERE connection_id = ? AND name = ?')
        .bind(id, name)
        .first<{ approved_fingerprint: string | null }>()
    )?.approved_fingerprint;
  /** The invoker's call of the operation, which a quarantined tool refuses with nothing sent. */
  const call = async () =>
    (await invoker.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool: 'get_item', arguments: { id: '1' } },
    })) as { isError?: boolean };
  /** The authoring client cannot approve; another client's approval brings the tool back. */
  const expectFreshReview = async () => {
    const current = await tool('get_item');
    expect(current?.state).toBe('quarantined');
    expect(await approvedFingerprint('get_item')).toBeNull();
    const before = rest.count();
    expect((await call()).isError).toBe(true);
    expect(rest.count()).toBe(before);
    const own = await approve('get_item', current?.fingerprint, author);
    expect([own.status, own.json.error]).toEqual([403, 'separation_of_duties']);
    expect((await approve('get_item', current?.fingerprint)).status).toBe(200);
    expect((await tool('get_item'))?.state).toBe('active');
  };
  await approveAll();
  return { h, rest, id, reviewer, author, agent, tool, approve, approveAll, approvedFingerprint, expectFreshReview };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault: an approved operation never comes back without a fresh review', () => {
  it('quarantines an operation deleted and added back unchanged, for another client to approve', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    expect(approved?.state).toBe('active');
    await t.agent('api_operations', { action: 'delete', collection: 'billing', operation: 'get_item' });
    expect((await t.tool('get_item'))?.state).toBe('stale');
    // The stale tool keeps no approval a later operation of the name could inherit.
    expect(await t.approvedFingerprint('get_item')).toBeNull();
    await t.agent('api_operations', { action: 'create', collection: 'billing', definition: GET_ITEM });
    // The same definition, so the same fingerprint as the approved one, and still a fresh review.
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
    // The untouched operation keeps its approval.
    expect((await t.tool('list_items'))?.state).toBe('active');
  });

  it('quarantines an operation edited away from an approved definition and back to it (A, B, A)', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    const replace = (definition: Record<string, unknown>) =>
      t.agent('api_operations', { action: 'update', collection: 'billing', operation: 'get_item', definition });
    await replace(GET_ITEM_ELSEWHERE);
    expect((await t.tool('get_item'))?.state).toBe('quarantined');
    await replace(GET_ITEM);
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
    // The same over the management API, from the client that edits.
    for (const definition of [GET_ITEM_ELSEWHERE, GET_ITEM]) {
      const put = await t.h.api('PUT', `/connections/${t.id}/operations/get_item`, t.author, definition);
      expect(put.status).toBe(200);
    }
    await t.expectFreshReview();
  });

  it('keeps the approval when a replace leaves the definition as it is', async () => {
    const t = await setup();
    const put = await t.h.api('PUT', `/connections/${t.id}/operations/get_item`, t.author, GET_ITEM);
    expect(put.status).toBe(200);
    expect((await t.tool('get_item'))?.state).toBe('active');
    expect(await t.approvedFingerprint('get_item')).toBe((await t.tool('get_item'))?.fingerprint);
  });

  it('quarantines an approved operation an import apply adds back or replaces back', async () => {
    const t = await setup();
    const document = `curl ${REST_BASE_URL}/items/42`;
    const apply = async (extra: Record<string, unknown> = {}) => {
      const preview = await t.agent('api_import', {
        action: 'preview',
        collection: 'billing',
        format: 'curl',
        document,
      });
      return t.agent('api_import', {
        action: 'apply',
        collection: 'billing',
        format: 'curl',
        document,
        digest: preview.digest,
        ...extra,
      });
    };
    // The import's operation, approved by a person.
    const first = await apply();
    const [imported] = ((first.applied as Payload).added as string[]) ?? [];
    expect(imported).toBeTypeOf('string');
    const name = imported as string;
    const importedTool = async () => t.tool(name);
    const current = await importedTool();
    expect((await t.approve(name, current?.fingerprint)).status).toBe(200);
    const approved = await importedTool();
    expect(approved?.state).toBe('active');

    // Deleted, then added back by the same import unchanged.
    await t.agent('api_operations', { action: 'delete', collection: 'billing', operation: name });
    const readded = await apply();
    expect((readded.applied as Payload).added).toEqual([name]);
    expect((await importedTool())?.fingerprint).toBe(approved?.fingerprint);
    expect((await importedTool())?.state).toBe('quarantined');
    expect(await t.approvedFingerprint(name)).toBeNull();
    expect((await t.approve(name, approved?.fingerprint)).status).toBe(200);

    // Edited away, then replaced back to the approved definition by the import.
    const edit = await t.h.api('PUT', `/connections/${t.id}/operations/${name}`, t.author, {
      method: 'GET',
      path: '/elsewhere/42',
      risk: 'read',
    });
    expect(edit.status).toBe(200);
    const replaced = await apply({ conflicts: { operations: { [name]: { strategy: 'replace' } } } });
    expect((replaced.applied as Payload).replaced).toEqual([name]);
    expect((await importedTool())?.fingerprint).toBe(approved?.fingerprint);
    expect((await importedTool())?.state).toBe('quarantined');
    expect(await t.approvedFingerprint(name)).toBeNull();
    const own = await t.approve(name, approved?.fingerprint, t.author);
    expect([own.status, own.json.error]).toEqual([403, 'separation_of_duties']);
  });

  it("keeps a manager's hold through a delete, a re-add and an edit back", async () => {
    const t = await setup();
    const held = await t.h.api('PATCH', `/connections/${t.id}/tools/get_item`, t.reviewer, { quarantine: true });
    expect(held.status).toBe(200);
    const holdOf = async () => (await t.tool('get_item'))?.hold;
    const marker = await t.approvedFingerprint('get_item');
    expect(await holdOf()).toBe('tool');
    await t.agent('api_operations', { action: 'delete', collection: 'billing', operation: 'get_item' });
    await t.agent('api_operations', { action: 'create', collection: 'billing', definition: GET_ITEM });
    for (const definition of [GET_ITEM_ELSEWHERE, GET_ITEM]) {
      await t.agent('api_operations', { action: 'update', collection: 'billing', operation: 'get_item', definition });
    }
    expect(await t.approvedFingerprint('get_item')).toBe(marker);
    expect(await holdOf()).toBe('tool');
    expect((await t.tool('get_item'))?.state).toBe('quarantined');
  });
});

/**
 * The catalog approvals of a REST collection are those of its active environment (ADR 0034): a write
 * that changes that environment's binding, or which environment is active, forgets them in its
 * batch, so changing it back to values reviewed before waits for a fresh review by another client.
 */
describe('API Vault: an environment changed back to reviewed values never reactivates an approval', () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const ALT_BASE_URL = `https://${ALT_REST_HOST}/v1`;
  const environmentNamed = async (t: Setup, name: string) =>
    ((await t.h.api('GET', `/connections/${t.id}/environments`, t.reviewer)).json.items as Payload[]).find(
      (environment) => environment.name === name,
    ) as Payload;
  const write = async (t: Setup, method: string, path: string, body: unknown, status = 200) => {
    const answer = await t.h.api(method, `/connections/${t.id}${path}`, t.author, body);
    expect(answer.status, JSON.stringify(answer.json)).toBe(status);
    return answer;
  };
  const states = async (t: Setup) => [(await t.tool('get_item'))?.state, (await t.tool('list_items'))?.state];

  it('quarantines the operations when the base URL goes away and back (A, B, A)', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    const prod = await environmentNamed(t, 'prod');
    await write(t, 'PATCH', `/environments/${prod.id}`, { baseUrl: ALT_BASE_URL });
    expect(await states(t)).toEqual(['quarantined', 'quarantined']);
    await write(t, 'PATCH', `/environments/${prod.id}`, { baseUrl: REST_BASE_URL });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
    expect((await t.tool('list_items'))?.state).toBe('quarantined');
  });

  it('quarantines the operations when a variable goes away and back (A, B, A)', async () => {
    const t = await setup();
    const prod = await environmentNamed(t, 'prod');
    await write(t, 'PATCH', `/environments/${prod.id}`, { variables: { tenant: 'a' } });
    await t.approveAll();
    const approved = await t.tool('get_item');
    expect(approved?.state).toBe('active');
    await write(t, 'PATCH', `/environments/${prod.id}`, { variables: { tenant: 'b' } });
    expect(await states(t)).toEqual(['quarantined', 'quarantined']);
    await write(t, 'PATCH', `/environments/${prod.id}`, { variables: { tenant: 'a' } });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
  });

  it('quarantines the operations when another environment is activated and the first one again', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    await write(t, 'POST', '/environments', { name: 'staging', baseUrl: ALT_BASE_URL, active: true }, 201);
    expect(await states(t)).toEqual(['quarantined', 'quarantined']);
    const prod = await environmentNamed(t, 'prod');
    await write(t, 'PATCH', `/environments/${prod.id}`, { active: true });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
    // The same through two existing environments, switched by the update route alone.
    await t.approveAll();
    const staging = await environmentNamed(t, 'staging');
    await write(t, 'PATCH', `/environments/${staging.id}`, { active: true });
    await write(t, 'PATCH', `/environments/${prod.id}`, { active: true });
    await t.expectFreshReview();
  });

  it('keeps the approvals for a write that changes nothing, and for an inactive environment', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    const prod = await environmentNamed(t, 'prod');
    await write(t, 'PATCH', `/environments/${prod.id}`, { baseUrl: REST_BASE_URL, variables: prod.variables });
    await write(t, 'POST', '/environments', { name: 'staging', baseUrl: ALT_BASE_URL }, 201);
    const staging = await environmentNamed(t, 'staging');
    await write(t, 'PATCH', `/environments/${staging.id}`, { baseUrl: `${ALT_BASE_URL}/next` });
    await write(t, 'PUT', `/environments/${staging.id}/credential`, { credential: { type: 'bearer', token: CANARY } });
    expect(await states(t)).toEqual(['active', 'active']);
    expect(await t.approvedFingerprint('get_item')).toBe(approved?.fingerprint);
  });

  it("quarantines the operations when the active environment's credential placement goes away and back", async () => {
    const t = await setup();
    const prod = await environmentNamed(t, 'prod');
    const credential = (value: unknown) =>
      write(t, 'PUT', `/environments/${prod.id}/credential`, { credential: value });
    await credential({ type: 'bearer', token: CANARY });
    await t.approveAll();
    const approved = await t.tool('get_item');
    // A value replaced in place moves no fingerprint and keeps the approvals.
    await credential({ type: 'bearer', token: CANARY_ALT });
    expect(await states(t)).toEqual(['active', 'active']);
    await credential({ type: 'api_key', headers: { 'X-Api-Key': CANARY } });
    expect(await states(t)).toEqual(['quarantined', 'quarantined']);
    await credential({ type: 'bearer', token: CANARY });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
    // A removal and a new credential of the same placement come back the same way.
    await t.approveAll();
    await write(t, 'DELETE', `/environments/${prod.id}/credential`, undefined, 200);
    await credential({ type: 'bearer', token: CANARY });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
  });

  it("quarantines the operations when the connection's own credential placement goes away and back", async () => {
    const t = await setup();
    const replace = (credential: unknown) => write(t, 'PATCH', '', { credential });
    await replace({ type: 'bearer', token: CANARY });
    await t.approveAll();
    const approved = await t.tool('get_item');
    await replace({ type: 'api_key', headers: { 'X-Api-Key': CANARY } });
    expect(await states(t)).toEqual(['quarantined', 'quarantined']);
    await replace({ type: 'bearer', token: CANARY });
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
  });

  it('quarantines the operations when an import replaces the active environment back to reviewed values', async () => {
    const t = await setup();
    const approved = await t.tool('get_item');
    const prod = await environmentNamed(t, 'prod');
    await write(t, 'PATCH', `/environments/${prod.id}`, { baseUrl: ALT_BASE_URL });
    const document = JSON.stringify({
      format: 'agentkit.api-collection/v1',
      name: 'billing',
      operations: [],
      environments: [{ name: 'prod', baseUrl: REST_BASE_URL, variables: {} }],
    });
    const conflicts = { environments: { prod: { strategy: 'replace' } } };
    const preview = await t.agent('api_import', {
      action: 'preview',
      collection: 'billing',
      format: 'collection',
      document,
    });
    await t.agent('api_import', {
      action: 'apply',
      collection: 'billing',
      format: 'collection',
      document,
      digest: preview.digest,
      conflicts,
    });
    expect((await environmentNamed(t, 'prod')).baseUrl).toBe(REST_BASE_URL);
    expect((await t.tool('get_item'))?.fingerprint).toBe(approved?.fingerprint);
    await t.expectFreshReview();
  });

  it("keeps a manager's hold through environment changes away and back", async () => {
    const t = await setup();
    const held = await t.h.api('PATCH', `/connections/${t.id}/tools/get_item`, t.reviewer, { quarantine: true });
    expect(held.status).toBe(200);
    const marker = await t.approvedFingerprint('get_item');
    const prod = await environmentNamed(t, 'prod');
    for (const baseUrl of [ALT_BASE_URL, REST_BASE_URL]) {
      await write(t, 'PATCH', `/environments/${prod.id}`, { baseUrl });
    }
    await write(t, 'POST', '/environments', { name: 'staging', baseUrl: ALT_BASE_URL, active: true }, 201);
    await write(t, 'PATCH', `/environments/${prod.id}`, { active: true });
    await write(t, 'PUT', `/environments/${prod.id}/credential`, { credential: { type: 'bearer', token: CANARY } });
    expect(await t.approvedFingerprint('get_item')).toBe(marker);
    expect((await t.tool('get_item'))?.hold).toBe('tool');
    expect((await t.tool('get_item'))?.state).toBe('quarantined');
  });
});
