import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVersionStore } from '../../src/apivault/versions.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { ALT_REST_HOST, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { countRows, createGatewayHarness, type Payload } from './gateway-harness.js';

/**
 * Consistency of REST collection changes (ADR 0035, ADR 0036): an import apply or a rollback
 * planned against one version never commits over an edit that landed while it awaited DNS, an
 * environment write never commits on an active state or credential placement that changed while it
 * decided which approvals to forget (ADR 0034), and an operation's call policy follows the operation
 * through deletion and rollback.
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
  /** Runs once, right after the next read whose SQL matches: an edit landing between a read and its write. */
  let afterRead: { match: RegExp; run: () => Promise<void> } | null = null;
  type Hooked = SqlStatement & { inner: SqlStatement };
  const hooked = (statement: SqlStatement, sql: string): Hooked => {
    const after = async <T>(result: T): Promise<T> => {
      if (afterRead?.match.test(sql)) {
        const { run } = afterRead;
        afterRead = null;
        await run();
      }
      return result;
    };
    return {
      inner: statement,
      bind: (...values) => hooked(statement.bind(...values), sql),
      first: async () => after(await statement.first()),
      all: async () => after(await statement.all()),
      run: () => statement.run(),
    };
  };
  const wrapDb = (db: SqlDatabase): SqlDatabase => ({
    prepare: (sql) => hooked(db.prepare(sql), sql.replace(/\s+/g, ' ')),
    batch: (statements) => db.batch((statements as Hooked[]).map((statement) => statement.inner)),
  });
  const rest = createFakeRest();
  const h = await createGatewayHarness(ON, { resolver }, { intercept: rest.handle, wrapDb });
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
    setAfterRead: (match: RegExp, run: () => Promise<void>) => {
      afterRead = { match, run };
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

describe('API Vault: an environment write commits only on the state it decided on', () => {
  /** The environments of a collection imported with prod (active) and staging, by name. */
  const environmentsOf = async (h: Awaited<ReturnType<typeof setup>>['h'], manager: string, id: string) =>
    Object.fromEntries(
      ((await h.api('GET', `/connections/${id}/environments`, manager)).json.items as Payload[]).map((env) => [
        env.name as string,
        env,
      ]),
    );
  const activate = async (h: Awaited<ReturnType<typeof setup>>['h'], manager: string, id: string, envId: string) => {
    const done = await h.api('PATCH', `/connections/${id}/environments/${envId}`, manager, { active: true });
    expect(done.status).toBe(200);
  };
  const connectionUrl = async (h: Awaited<ReturnType<typeof setup>>['h'], id: string) =>
    (
      await h.db
        .prepare('SELECT url FROM upstream_connections WHERE owner = ? AND id = ?')
        .bind('user-1', id)
        .first<{ url: string }>()
    )?.url;

  it('refuses a change of the active environment when another one was activated while it checked DNS', async () => {
    const { h, manager, create, setInterleave } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const { prod, staging } = await environmentsOf(h, manager, id);
    expect(prod?.active).toBe(true);
    setInterleave(() => activate(h, manager, id, staging?.id as string));
    const changed = await h.api('PATCH', `/connections/${id}/environments/${prod?.id}`, manager, {
      baseUrl: `https://${ALT_REST_HOST}/v2`,
    });
    expect(changed).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    // The activation stands, and the stale write neither changed prod nor pointed the connection at it.
    const after = await environmentsOf(h, manager, id);
    expect([after.prod?.active, after.staging?.active]).toEqual([false, true]);
    expect(after.prod?.baseUrl).toBe(REST_BASE_URL);
    expect(await connectionUrl(h, id)).toBe(ALT_BASE_URL);
  });

  it('refuses a change of an inactive environment that was activated while it checked DNS', async () => {
    const { h, manager, create, setInterleave } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const { staging } = await environmentsOf(h, manager, id);
    setInterleave(() => activate(h, manager, id, staging?.id as string));
    const changed = await h.api('PATCH', `/connections/${id}/environments/${staging?.id}`, manager, {
      baseUrl: `https://${ALT_REST_HOST}/v2`,
    });
    expect(changed).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    expect((await environmentsOf(h, manager, id)).staging?.baseUrl).toBe(ALT_BASE_URL);
  });

  it("refuses an environment's credential write when it was activated after the write read it", async () => {
    const { h, manager, create, setAfterRead } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const { staging } = await environmentsOf(h, manager, id);
    expect(staging?.active).toBe(false);
    setAfterRead(
      /^SELECT id, owner, connection_id, name, .* FROM api_environments WHERE owner = \? AND connection_id = \? AND id = \?$/,
      () => activate(h, manager, id, staging?.id as string),
    );
    const set = await h.api('PUT', `/connections/${id}/environments/${staging?.id}/credential`, manager, {
      credential: { type: 'bearer', token: 'staging-token-123456' },
    });
    expect(set).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    const after = await environmentsOf(h, manager, id);
    expect([after.staging?.active, after.staging?.hasCredential]).toEqual([true, false]);
    // Without a concurrent change the same write commits.
    const again = await h.api('PUT', `/connections/${id}/environments/${staging?.id}/credential`, manager, {
      credential: { type: 'bearer', token: 'staging-token-123456' },
    });
    expect(again.status).toBe(200);
    const removed = await h.api('DELETE', `/connections/${id}/environments/${staging?.id}/credential`, manager);
    expect(removed.status).toBe(200);
  });

  it("refuses an emptied credential slot when the environment's sealing changed after the write read it", async () => {
    const { h, manager, create, setAfterRead } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const { prod } = await environmentsOf(h, manager, id);
    const path = `/connections/${id}/environments/${prod?.id}/credential`;
    expect(
      (await h.api('PUT', path, manager, { credential: { type: 'bearer', token: 'first-token-123456' } })).status,
    ).toBe(200);
    setAfterRead(
      /^SELECT id, owner, connection_id, name, .* FROM api_environments WHERE owner = \? AND connection_id = \? AND id = \?$/,
      async () => {
        const replaced = await h.api('PUT', path, manager, {
          credential: { type: 'api_key', headers: { 'x-api-key': 'second-token-123456' } },
        });
        expect(replaced.status).toBe(200);
      },
    );
    const removed = await h.api('DELETE', path, manager);
    expect(removed).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    expect((await environmentsOf(h, manager, id)).prod?.hasCredential).toBe(true);
  });

  it('refuses a connection credential replacement when the active environment changed after it read it', async () => {
    const { h, manager, create, setAfterRead } = await setup();
    const id = await create(spec([PROD, STAGING]));
    const { staging } = await environmentsOf(h, manager, id);
    setAfterRead(
      /^SELECT id, owner, connection_id, name, .* FROM api_environments WHERE owner = \? AND connection_id = \? AND active = 1$/,
      () => activate(h, manager, id, staging?.id as string),
    );
    const credentialRows = () =>
      countRows(h, 'SELECT COUNT(*) AS n FROM upstream_credentials WHERE connection_id = ?', id);
    const before = await credentialRows();
    const replaced = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'bearer', token: 'replaced-token-123456' },
    });
    expect(replaced).toMatchObject({ status: 409, json: { error: 'version_stale' } });
    expect(await credentialRows()).toBe(before);
    const again = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'bearer', token: 'replaced-token-123456' },
    });
    expect(again.status).toBe(200);
    expect(await credentialRows()).toBe(1);
  });
});

describe('API Vault: call policy follows its operation', () => {
  it("keeps a person's Ask or Deny when a rollback brings a deleted operation back", async () => {
    const { h, manager, create, modes } = await setup();
    const id = await create(spec([PROD]));
    for (const [operation, mode] of [
      ['get_user', 'deny'],
      ['delete_item', 'ask'],
    ]) {
      await h.api('PUT', `/connections/${id}/policy`, manager, { operation, mode });
      expect((await h.api('DELETE', `/connections/${id}/operations/${operation}`, manager)).status).toBe(204);
    }
    expect((await h.api('POST', `/connections/${id}/versions/1/rollback`, manager, {})).status).toBe(200);
    expect(await modes(id)).toMatchObject({ get_user: 'deny', delete_item: 'ask' });
  });

  it("removes a person's Auto with its operation, so a later import of that name has none", async () => {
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
    expect(await modes(id)).toMatchObject({ get_user: 'inherit' });
  });
});
