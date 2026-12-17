import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVersionStore } from '../../src/apivault/versions.js';
import { ALT_REST_HOST, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { countRows, createGatewayHarness, type Payload } from './gateway-harness.js';

/**
 * Consistency of REST collection changes (ADR 0035, ADR 0036): an import apply or a rollback
 * planned against one version never commits over an edit that landed while it awaited DNS, and an
 * operation's call policy follows the operation through deletion and rollback.
 */

const MANAGE = 'mcp:manage';
const ON = { API_VAULT_ENABLED: 'true' };
const ALT_BASE_URL = `https://${ALT_REST_HOST}/v1`;

function spec(servers: { url: string; description: string }[], paths?: Record<string, unknown>) {
  return {
    openapi: '3.1.0',
    info: { title: 'Billing' },
    servers,
    paths: paths ?? {
      '/users/{id}': {
        get: {
          operationId: 'getUser',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
      '/items/{id}': {
        delete: {
          operationId: 'deleteItem',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '204': { description: 'ok' } },
        },
      },
    },
  };
}

const PROD = { url: REST_BASE_URL, description: 'prod' };
const STAGING = { url: ALT_BASE_URL, description: 'staging' };

async function setup() {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  /** Runs once, the next time the alternate host is resolved: an edit landing mid-request. */
  let interleave: (() => Promise<void>) | null = null;
  const resolver = async (host: string) => {
    if (host === ALT_REST_HOST && interleave) {
      const run = interleave;
      interleave = null;
      await run();
    }
    return ['93.184.216.34'];
  };
  const rest = createFakeRest();
  const h = await createGatewayHarness(ON, { resolver }, { intercept: rest.handle });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const create = async (document: unknown) => {
    const preview = await h.api('POST', '/connections/rest-import/preview', manager, { document });
    const applied = await h.api('POST', '/connections/rest-import/apply', manager, {
      document,
      name: 'billing',
      digest: preview.json.digest,
    });
    expect(applied.status).toBe(201);
    return applied.json.connection.id as string;
  };
  const modes = async (id: string) =>
    Object.fromEntries(
      ((await h.api('GET', `/connections/${id}/policy`, manager)).json.operations as Payload[]).map((op) => [
        op.name,
        op.mode,
      ]),
    );
  const operationNames = async (id: string) =>
    ((await h.api('GET', `/connections/${id}/operations`, manager)).json.items as Payload[])
      .map((op) => op.name)
      .sort();
  const head = (id: string) => createVersionStore(h.db).head('user-1', id);
  return {
    h,
    manager,
    create,
    modes,
    operationNames,
    head,
    setInterleave: (run: () => Promise<void>) => {
      interleave = run;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault: a change commits only against the version it was planned on', () => {
  it('refuses an import apply when the collection was edited while it checked destinations', async () => {
    const { h, manager, create, operationNames, head, setInterleave } = await setup();
    const id = await create(spec([PROD]));
    const next = spec([PROD, STAGING]);
    const preview = await h.api('POST', `/connections/${id}/import/preview`, manager, { document: next });
    expect(preview.status).toBe(200);
    const before = await head(id);
    setInterleave(async () => {
      const removed = await h.api('DELETE', `/connections/${id}/operations/delete_item`, manager);
      expect(removed.status).toBe(204);
    });
    const applied = await h.api('POST', `/connections/${id}/import/apply`, manager, {
      document: next,
      digest: preview.json.digest,
    });
    expect(applied).toMatchObject({ status: 409, json: { error: 'import_stale' } });
    // The concurrent edit stands, and nothing of the stale plan was written.
    expect(await head(id)).toBe(before + 1);
    expect(await operationNames(id)).toEqual(['get_user']);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM api_environments WHERE name = 'staging'")).toBe(0);
  });

  it('refuses a rollback when the collection was edited while it checked a restored environment', async () => {
    const { h, manager, create, operationNames, head, setInterleave } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const environments = (await h.api('GET', `/connections/${id}/environments`, manager)).json.items as Payload[];
    const staging = environments.find((environment) => environment.name === 'staging') as Payload;
    expect((await h.api('DELETE', `/connections/${id}/environments/${staging.id}`, manager)).status).toBe(204);
    const seen = await head(id);
    setInterleave(async () => {
      const removed = await h.api('DELETE', `/connections/${id}/operations/delete_item`, manager);
      expect(removed.status).toBe(204);
    });
    const rolled = await h.api('POST', `/connections/${id}/versions/1/rollback`, manager, { expectedVersion: seen });
    expect(rolled).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    expect(await head(id)).toBe(seen + 1);
    expect(await operationNames(id)).toEqual(['get_user']);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM api_environments WHERE name = 'staging'")).toBe(0);
  });

  it('rolls back the whole batch when the version moved after the plan', async () => {
    const { h, create, head } = await setup();
    const id = await create(spec([PROD]));
    const versions = createVersionStore(h.db);
    const latest = await head(id);
    const write = h.db.prepare("UPDATE api_operations SET name = 'renamed' WHERE owner = ? AND connection_id = ?");
    await expect(
      h.db.batch([versions.expectHead('user-1', id, latest + 1), write.bind('user-1', id)]),
    ).rejects.toThrow();
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM api_operations WHERE name = 'renamed'")).toBe(0);
    await h.db.batch([versions.expectHead('user-1', id, latest)]);
  });
});

describe('API Vault: call policy follows its operation', () => {
  it('restores the imported Ask default when a rollback brings a deleted operation back', async () => {
    const { h, manager, create, modes } = await setup();
    const id = await create(spec([PROD]));
    expect(await modes(id)).toMatchObject({ get_user: 'ask', delete_item: 'ask' });
    expect((await h.api('DELETE', `/connections/${id}/operations/get_user`, manager)).status).toBe(204);
    const rolled = await h.api('POST', `/connections/${id}/versions/1/rollback`, manager, {});
    expect(rolled.status).toBe(200);
    expect(rolled.json.operations.added).toEqual(['get_user']);
    expect(await modes(id)).toMatchObject({ get_user: 'ask', delete_item: 'ask' });
  });

  it("removes a person's rule with its operation, so a later import of that name starts at Ask", async () => {
    const { h, manager, create, modes } = await setup();
    const id = await create(spec([PROD]));
    const set = await h.api('PUT', `/connections/${id}/policy`, manager, { operation: 'get_user', mode: 'auto' });
    expect(set.status).toBe(200);
    expect((await h.api('DELETE', `/connections/${id}/operations/get_user`, manager)).status).toBe(204);
    expect(
      await countRows(h, "SELECT COUNT(*) AS n FROM policies WHERE level = 'tool' AND target = ?", `${id}/get_user`),
    ).toBe(0);
    // A different operation under the same name, from a new import.
    const next = spec([PROD], {
      '/users/{id}': {
        put: {
          operationId: 'getUser',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    });
    const preview = await h.api('POST', `/connections/${id}/import/preview`, manager, { document: next });
    const applied = await h.api('POST', `/connections/${id}/import/apply`, manager, {
      document: next,
      digest: preview.json.digest,
      include: { operations: ['get_user'] },
    });
    expect(applied.status).toBe(200);
    expect(await modes(id)).toMatchObject({ get_user: 'ask' });
  });
});
