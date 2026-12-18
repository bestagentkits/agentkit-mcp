import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVersionStore } from '../../src/apivault/versions.js';
import { CANARY, CANARY_ALT, canaryForms, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { auditRows, countRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * Import, export and versions of REST collections (ADR 0035): read-only previews, selective merges
 * with conflict strategies bound to the preview by a digest, breaking-change detection, rollback
 * that keeps credentials, variables and overrides and quarantines what it restores, OpenAPI export
 * and round trip, and no secret from an imported document in any definition, export, version,
 * answer, audit row or log line.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { API_VAULT_ENABLED: 'true' };
const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../apivault/fixtures/${name}`, import.meta.url)), 'utf8');

/** An OpenAPI document for the fake REST upstream; its examples carry the canary. */
function billingSpec(extra: { paths?: Record<string, unknown>; drop?: string[] } = {}) {
  const paths: Record<string, unknown> = {
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        summary: 'Get a user',
        tags: ['users'],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', example: CANARY } }],
        responses: { '200': { description: 'The user' } },
      },
    },
    '/items': {
      post: {
        operationId: 'createItem',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', properties: { label: { type: 'string' } } } } },
        },
        responses: { '201': { description: 'Created' } },
      },
    },
    '/items/{id}': {
      delete: {
        operationId: 'deleteItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'Deleted' } },
      },
    },
    ...extra.paths,
  };
  for (const path of extra.drop ?? []) delete paths[path];
  return {
    openapi: '3.1.0',
    info: { title: 'Billing' },
    servers: [{ url: REST_BASE_URL, description: 'prod' }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
    paths,
  };
}

type CallResult = { isError?: boolean; structuredContent?: Payload };

async function setup(env: Record<string, string> = ON) {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(env, { resolver: async () => ['93.184.216.34'] }, { intercept: rest.handle });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const call = async (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'billing', tool, arguments: args, ...extra },
    })) as CallResult;
  const toolList = async (id: string) =>
    (await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[];
  const approveAll = async (id: string) => {
    for (const item of (await toolList(id)).filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      expect(approved.status).toBe(200);
    }
  };
  /** Preview then apply a new collection from a document. */
  const createFrom = async (document: unknown, body: Record<string, unknown> = {}) => {
    const preview = await h.api('POST', '/connections/rest-import/preview', manager, { document });
    expect(preview.status).toBe(200);
    const applied = await h.api('POST', '/connections/rest-import/apply', manager, {
      document,
      name: 'billing',
      digest: preview.json.digest,
      ...body,
    });
    expect(applied.status).toBe(201);
    return {
      preview: preview.json as Payload,
      applied: applied.json as Payload,
      id: applied.json.connection.id as string,
    };
  };
  const counts = async () => ({
    operations: await countRows(h, 'SELECT COUNT(*) AS n FROM api_operations'),
    environments: await countRows(h, 'SELECT COUNT(*) AS n FROM api_environments'),
    connections: await countRows(h, 'SELECT COUNT(*) AS n FROM upstream_connections'),
    versions: await countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions'),
    changes: await countRows(
      h,
      "SELECT COUNT(*) AS n FROM audit_events WHERE outcome = 'success' AND action NOT LIKE 'gateway.api.%'",
    ),
  });
  const everything = async () => {
    const tables = [
      'SELECT * FROM api_operations',
      'SELECT id, owner, connection_id, name, base_url, variables, credential_query, secret_ref FROM api_environments',
      'SELECT * FROM api_collection_versions',
      'SELECT action, target, detail FROM audit_events',
      'SELECT payload FROM audit_payloads',
      'SELECT name, input_schema, description FROM catalog_tools',
    ];
    const rows = [];
    for (const sql of tables) rows.push((await h.db.prepare(sql).all()).results);
    return JSON.stringify(rows);
  };
  /** No form of either canary in any answer, stored definition, version, audit row or log line. */
  const expectNoCanary = async () => {
    const haystacks = [...h.bodies, await everything(), ...logs];
    for (const form of [...canaryForms(CANARY), ...canaryForms(CANARY_ALT)]) {
      for (const text of haystacks) expect(text).not.toContain(form);
    }
  };
  /** A person sets one operation's call mode (imported operations start at Ask). */
  const setMode = async (id: string, operation: string, mode: string) => {
    const set = await h.api('PUT', `/connections/${id}/policy`, manager, { operation, mode });
    expect(set.status).toBe(200);
  };
  return { ...h, rest, manager, reviewer, call, toolList, approveAll, setMode, createFrom, counts, expectNoCanary };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault import: flag off', () => {
  it('mounts none of the import or version routes', async () => {
    const h = await setup({});
    for (const [method, path] of [
      ['POST', '/connections/rest-import/preview'],
      ['POST', '/connections/rest-import/apply'],
      ['POST', '/connections/x/import/preview'],
      ['POST', '/connections/x/import/apply'],
      ['GET', '/connections/x/versions'],
      ['GET', '/connections/x/versions/1'],
      ['GET', '/connections/x/versions/1/diff'],
      ['POST', '/connections/x/versions/1/rollback'],
      ['GET', '/connections/x/export?format=openapi'],
    ] as const) {
      const answer = await h.api(method, path, h.manager, method === 'POST' ? { document: '{}' } : undefined);
      expect(answer.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe('API Vault import: a new collection from a document', () => {
  it('previews without writing anything, then creates it quarantined with the supplied credential only', async () => {
    const h = await setup();
    const before = await h.counts();
    const preview = await h.api('POST', '/connections/rest-import/preview', h.manager, { document: billingSpec() });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({
      format: 'openapi',
      title: 'Billing',
      auth: { type: 'bearer' },
      diff: { operations: { added: ['create_item', 'delete_item', 'get_user'], removed: [], changed: [] } },
      conflicts: [],
    });
    expect(preview.json.environments).toEqual([
      {
        name: 'prod',
        baseUrl: REST_BASE_URL,
        variables: {},
        credentialQuery: null,
        auth: { type: 'bearer' },
        needsCredential: true,
      },
    ]);
    expect(preview.json.digest).toMatch(/^[0-9a-f]{64}$/);
    // A read-only preview: no row, version or change record anywhere.
    expect(await h.counts()).toEqual(before);

    const applied = await h.api('POST', '/connections/rest-import/apply', h.manager, {
      document: billingSpec(),
      name: 'billing',
      digest: preview.json.digest,
      credentials: { prod: { type: 'bearer', token: CANARY } },
    });
    expect(applied.status).toBe(201);
    expect(applied.json.applied).toMatchObject({
      added: ['create_item', 'delete_item', 'get_user'],
      credentialsSet: 1,
    });
    const id = applied.json.connection.id as string;
    const tools = await h.toolList(id);
    expect(tools.map((tool) => tool.state)).toEqual(['quarantined', 'quarantined', 'quarantined']);
    const environments = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(environments).toMatchObject([{ name: 'prod', active: true, hasCredential: true }]);
    expect(environments[0]?.secretRef).toBe(`environment:${environments[0]?.id}`);
    const [created] = await auditRows(h, 'gateway.connection.add');
    expect(created?.detail).toMatchObject({ kind: 'rest', import: 'openapi', operations: 3, sealed: 1 });

    // The importing client cannot approve what it imported; a person on another client can.
    const own = await h.api('PATCH', `/connections/${id}/tools/get_user`, h.manager, {
      approve: true,
      fingerprint: tools.find((tool) => tool.name === 'get_user')?.fingerprint,
    });
    expect(own.json.error).toBe('separation_of_duties');
    await h.approveAll(id);
    // An imported operation starts at Ask, even a read; a person's Auto lets it run.
    expect(payload(await h.call('get_user', { id: '42' }))).toMatchObject({ status: 'approval_required' });
    expect(h.rest.requests).toHaveLength(0);
    await h.setMode(id, 'get_user', 'auto');
    const answer = await h.call('get_user', { id: '42' });
    expect(answer.structuredContent?.body).toMatchObject({ id: '42', name: 'Ada' });
    expect(h.rest.requests.map((r) => [r.host, r.path, r.headers.authorization])).toEqual([
      [REST_HOST, '/v1/users/42', `Bearer ${CANARY}`],
    ]);
    const versions = (await h.api('GET', `/connections/${id}/versions`, h.manager)).json;
    expect(versions.items).toHaveLength(1);
    expect(versions.items[0]).toMatchObject({
      version: 1,
      reason: 'gateway.connection.add',
      operations: 3,
      environments: 1,
    });
    await h.expectNoCanary();
  });

  it('leaves an environment of an API with a credential waiting for one when none is supplied', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    const [environment] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(environment).toMatchObject({ hasCredential: false, secretRef: `environment:${environment?.id}` });
    await h.approveAll(id);
    const refused = await h.call('get_user', { id: '1' });
    expect(payload(refused).error.code).toBe('auth_required');
    expect(h.rest.count()).toBe(0);
  });

  it('rebuilds the catalog when the waiting environment gets its first credential, so approved calls run', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    await h.approveAll(id);
    const [environment] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    const dry = await h.api(
      'PUT',
      `/connections/${id}/environments/${environment?.id}/credential?dryRun=true`,
      h.manager,
      {
        credential: { type: 'bearer', token: CANARY },
      },
    );
    expect(dry.json.effects).toEqual([
      'credential_sealed',
      'approvals_voided',
      'operations_quarantined',
      'catalog_rebuilt',
    ]);
    const set = await h.api('PUT', `/connections/${id}/environments/${environment?.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY },
    });
    expect(set.status).toBe(200);
    expect(set.json.catalog).toBeDefined();
    // The credential's placement joins the fingerprint: the operations wait for a new approval.
    expect((await h.toolList(id)).map((tool) => tool.state)).toEqual(['quarantined', 'quarantined', 'quarantined']);
    await h.approveAll(id);
    await h.setMode(id, 'get_user', 'auto');
    const answer = await h.call('get_user', { id: '42' });
    expect(answer.structuredContent?.status).toBe(200);
    expect(h.rest.requests.map((r) => r.headers.authorization)).toEqual([`Bearer ${CANARY}`]);
    await h.expectNoCanary();
  });

  it('imports Postman, cURL and the collection export, and never keeps a secret from them', async () => {
    const h = await setup();
    const postman = await h.createFrom(fixture('postman-collection.json'));
    expect(postman.applied.applied.added).toEqual(['create_invoice', 'get_invoice', 'list_invoices', 'upload_receipt']);
    expect(postman.preview.omissions.map((entry: Payload) => entry.code)).toContain('script_ignored');
    const curl = await h.api('POST', '/connections/rest-import/preview', h.manager, {
      document: fixture('requests.curl'),
    });
    expect(curl.json.operations.map((op: Payload) => op.name)).toEqual([
      'get_v1_orders',
      'post_v1_orders',
      'get_v1_search',
      'post_v1_subscribe',
    ]);
    const exported = (await h.api('GET', `/connections/${postman.id}/export`, h.manager)).json;
    expect(exported.omissions).toEqual([]);
    const again = await h.api('POST', '/connections/rest-import/preview', h.manager, { document: exported });
    expect(again.json.format).toBe('collection');
    expect(again.json.operations).toEqual(
      (await h.api('GET', `/connections/${postman.id}/operations?limit=100`, h.manager)).json.items,
    );
    await h.expectNoCanary();
  });

  it('refuses a document it cannot import before writing anything', async () => {
    const h = await setup();
    const before = await h.counts();
    const remote = billingSpec({ paths: { '/x': { get: { parameters: [{ $ref: 'https://evil.test/p.yaml' }] } } } });
    const cases: [unknown, number, string][] = [
      [remote, 400, 'unsupported_ref'],
      ['{"swagger": "2.0"}', 400, 'invalid_import'],
      [`openapi: 3.0.0\nx: &a [1]\ny: *a\n`, 400, 'invalid_import'],
      [`${'['.repeat(1000)}${']'.repeat(1000)}`, 400, 'import_too_complex'],
    ];
    for (const [document, status, error] of cases) {
      const answer = await h.api('POST', '/connections/rest-import/preview', h.manager, { document });
      expect([answer.status, answer.json.error]).toEqual([status, error]);
    }
    const huge = await h.api('POST', '/connections/rest-import/preview', h.manager, {
      document: 'a'.repeat(3 * 1024 * 1024),
    });
    expect([huge.status, huge.json.error]).toEqual([413, 'import_too_large']);
    const noBase = await h.api('POST', '/connections/rest-import/preview', h.manager, {
      document: { ...billingSpec(), servers: [{ url: '/v1' }] },
    });
    const applied = await h.api('POST', '/connections/rest-import/apply', h.manager, {
      document: { ...billingSpec(), servers: [{ url: '/v1' }] },
      name: 'billing',
      digest: noBase.json.digest,
    });
    expect([applied.status, applied.json.error]).toEqual([400, 'invalid_import']);
    const changed = await h.api('POST', '/connections/rest-import/apply', h.manager, {
      document: billingSpec({ drop: ['/items'] }),
      name: 'billing',
      digest: noBase.json.digest,
    });
    expect([changed.status, changed.json.error]).toEqual([409, 'import_stale']);
    expect(await h.counts()).toMatchObject({ ...before, changes: before.changes });
  });
});

describe('API Vault import: resync into an existing collection', () => {
  async function existing() {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec(), { credentials: { prod: { type: 'bearer', token: CANARY } } });
    await h.approveAll(id);
    return { h, id };
  }

  it('shows added, changed and removed endpoints and breaking changes before anything is applied', async () => {
    const { h, id } = await existing();
    const next = billingSpec({
      drop: ['/items/{id}'],
      paths: {
        '/users/{id}': {
          get: {
            operationId: 'getUser',
            summary: 'Get a user',
            tags: ['users'],
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
              { name: 'expand', in: 'query', required: true, schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'The user' } },
          },
        },
        '/invoices': { get: { operationId: 'listInvoices', responses: { '200': { description: 'ok' } } } },
      },
    });
    const before = await h.counts();
    const preview = await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document: next });
    expect(preview.status).toBe(200);
    expect(await h.counts()).toEqual(before);
    expect(preview.json.diff.operations).toMatchObject({
      added: ['list_invoices'],
      removed: ['delete_item'],
      unchanged: 1,
    });
    expect(preview.json.diff.breaking).toEqual([
      { code: 'type_narrowed', at: 'id', operation: 'get_user' },
      { code: 'parameter_added_required', at: 'expand', operation: 'get_user' },
      { code: 'operation_removed', at: 'delete_item', operation: 'delete_item' },
    ]);
    expect(preview.json.conflicts).toEqual([
      {
        kind: 'operation',
        name: 'get_user',
        fields: ['parameters'],
        breaking: ['type_narrowed:id', 'parameter_added_required:expand'],
      },
    ]);
  });

  it('applies only what is selected, with keep, replace and rename per conflict, and removes only what is named', async () => {
    const { h, id } = await existing();
    const changedUser = {
      get: {
        operationId: 'getUser',
        summary: 'Get a user, v2',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'The user' } },
      },
    };
    const changedItem = {
      post: {
        operationId: 'createItem',
        summary: 'Create an item, v2',
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '201': { description: 'Created' } },
      },
    };
    const next = billingSpec({
      drop: ['/items/{id}'],
      paths: {
        '/users/{id}': changedUser,
        '/items': changedItem,
        '/invoices': { get: { operationId: 'listInvoices', responses: { '200': { description: 'ok' } } } },
        '/refunds': { post: { operationId: 'createRefund', responses: { '200': { description: 'ok' } } } },
      },
    });
    const preview = (await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document: next })).json;
    expect(preview.conflicts.map((entry: Payload) => entry.name)).toEqual(['create_item', 'get_user']);
    const versionsBefore = (await h.api('GET', `/connections/${id}/versions`, h.manager)).json.total;

    const applied = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
      document: next,
      digest: preview.digest,
      include: { operations: ['get_user', 'create_item', 'list_invoices'] },
      conflicts: {
        operations: {
          get_user: { strategy: 'replace' },
          create_item: { strategy: 'rename', name: 'create_item_v2' },
        },
      },
      remove: ['delete_item'],
    });
    expect(applied.status).toBe(200);
    expect(applied.json.applied).toMatchObject({
      added: ['list_invoices'],
      replaced: ['get_user'],
      renamed: [{ from: 'create_item', to: 'create_item_v2' }],
      removed: ['delete_item'],
      kept: [],
    });
    const operations = (await h.api('GET', `/connections/${id}/operations?limit=100`, h.manager)).json
      .items as Payload[];
    expect(operations.map((op) => [op.name, op.title])).toEqual([
      ['create_item', null],
      ['create_item_v2', 'Create an item, v2'],
      ['get_user', 'Get a user, v2'],
      ['list_invoices', null],
    ]);
    // Changed and new operations wait for a person; the untouched one stays approved.
    const states = Object.fromEntries((await h.toolList(id)).map((tool) => [tool.name, tool.state]));
    expect(states).toMatchObject({
      create_item: 'active',
      create_item_v2: 'quarantined',
      get_user: 'quarantined',
      list_invoices: 'quarantined',
    });
    // The credential survived the import.
    const [environment] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(environment?.hasCredential).toBe(true);
    expect((await h.api('GET', `/connections/${id}/versions`, h.manager)).json.total).toBe(versionsBefore + 1);
    const [row] = await auditRows(h, 'gateway.api_vault.import.apply');
    expect(row?.detail).toMatchObject({ format: 'openapi', added: 2, replaced: 1, renamed: 1, removed: 1 });

    // The same digest no longer applies: the collection moved.
    const stale = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
      document: next,
      digest: preview.digest,
    });
    expect([stale.status, stale.json.error]).toEqual([409, 'import_stale']);
    // Conflicts default to keep.
    const again = (await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document: billingSpec() }))
      .json;
    const kept = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
      document: billingSpec(),
      digest: again.digest,
    });
    expect(kept.json.applied).toMatchObject({ added: ['delete_item'], kept: ['get_user'] });
    await h.expectNoCanary();
  });

  it("starts every operation an import writes at Ask, keeping a person's rule and leaving manual operations alone", async () => {
    const { h, id } = await existing();
    const importRules = async () =>
      (
        await h.db
          .prepare("SELECT target, effect FROM policies WHERE origin = 'import' AND action = 'invoke' ORDER BY target")
          .all()
      ).results;
    // Creating the collection from a document gave each of its operations the Ask default.
    expect(await importRules()).toEqual(
      ['create_item', 'delete_item', 'get_user'].map((name) => ({ target: `${id}/${name}`, effect: 'approve' })),
    );
    // A person sets one operation to Auto; an operation entered by hand gets no default.
    await h.setMode(id, 'get_user', 'auto');
    const manual = await h.api('POST', `/connections/${id}/operations`, h.manager, {
      name: 'inspect',
      method: 'GET',
      path: '/inspect',
      risk: 'read',
    });
    expect(manual.status).toBe(201);
    expect((await importRules()).map((row) => row.target)).toEqual([`${id}/create_item`, `${id}/delete_item`]);

    // A resync that replaces the person's operation and adds a new one.
    const next = billingSpec({
      paths: {
        '/users/{id}': {
          get: {
            operationId: 'getUser',
            summary: 'Get a user, v2',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'The user' } },
          },
        },
        '/invoices': { get: { operationId: 'listInvoices', responses: { '200': { description: 'ok' } } } },
      },
    });
    const preview = (await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document: next })).json;
    const applied = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
      document: next,
      digest: preview.digest,
      include: { operations: ['get_user', 'list_invoices'] },
      conflicts: { operations: { get_user: { strategy: 'replace' } } },
    });
    expect(applied.status).toBe(200);
    expect(applied.json.applied).toMatchObject({ added: ['list_invoices'], replaced: ['get_user'] });
    // The new operation starts at Ask; the person's Auto on the replaced one stands, never doubled.
    expect((await importRules()).map((row) => row.target)).toEqual([
      `${id}/create_item`,
      `${id}/delete_item`,
      `${id}/list_invoices`,
    ]);
    const view = (await h.api('GET', `/connections/${id}/policy`, h.manager)).json.operations as Payload[];
    const modes = Object.fromEntries(view.map((op) => [op.name, [op.mode, op.imported]]));
    expect(modes).toMatchObject({
      get_user: ['auto', false],
      list_invoices: ['ask', true],
      inspect: ['inherit', false],
    });
    // Ask holds the imported read even once a person approved its definition.
    await h.approveAll(id);
    expect(payload(await h.call('list_invoices'))).toMatchObject({ status: 'approval_required' });
    expect(h.rest.requests).toHaveLength(0);
  });

  it('refuses selections the preview does not allow, writing nothing', async () => {
    const { h, id } = await existing();
    const preview = (await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document: billingSpec() }))
      .json;
    const before = await h.counts();
    for (const extra of [
      { include: { operations: ['nope'] } },
      { remove: ['get_user'] },
      { conflicts: { operations: { get_user: { strategy: 'replace' } } } },
      { credentials: { staging: { type: 'bearer', token: CANARY_ALT } } },
    ]) {
      const answer = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
        document: billingSpec(),
        digest: preview.digest,
        ...extra,
      });
      expect([answer.status, answer.json.error]).toEqual([400, 'invalid_import']);
    }
    expect(await h.counts()).toMatchObject({ ...before, changes: before.changes });
    await h.expectNoCanary();
  });

  it('imports an environment file into an environment, dropping its secrets and keeping the credential', async () => {
    const { h, id } = await existing();
    const dotenv = `tenant=acme\nREGION=eu\nAPI_TOKEN=${CANARY_ALT}\n`;
    const preview = (
      await h.api('POST', `/connections/${id}/import/preview`, h.manager, {
        document: dotenv,
        environment: { name: 'prod' },
      })
    ).json;
    expect(preview.format).toBe('dotenv');
    expect(preview.diff.operations).toMatchObject({ added: [], removed: [], changed: [] });
    expect(preview.conflicts).toEqual([{ kind: 'environment', name: 'prod', fields: ['variables'], breaking: [] }]);
    expect(preview.omissions.map((entry: Payload) => entry.code)).toEqual(['secret_dropped']);
    const applied = await h.api('POST', `/connections/${id}/import/apply`, h.manager, {
      document: dotenv,
      environment: { name: 'prod' },
      digest: preview.digest,
      conflicts: { environments: { prod: { strategy: 'replace' } } },
    });
    expect(applied.json.applied.environments).toEqual({ added: [], updated: ['prod'], kept: [] });
    const [environment] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(environment).toMatchObject({ variables: { REGION: 'eu', tenant: 'acme' }, hasCredential: true });
    await h.expectNoCanary();
  });
});

describe('API Vault versions', () => {
  it('records a version per definition change, diffs them and rolls back keeping credentials, variables and overrides', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec(), { credentials: { prod: { type: 'bearer', token: CANARY } } });
    await h.approveAll(id);
    const [prod] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    // Version 2: a breaking edit; then a credential change, which is not a definition change.
    const edit = await h.api('PUT', `/connections/${id}/operations/get_user`, h.manager, {
      method: 'POST',
      path: '/users/{id}/lookup',
      parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
      risk: 'write',
    });
    expect(edit.status).toBe(200);
    await h.api('PUT', `/connections/${id}/environments/${prod?.id}/credential`, h.manager, {
      credential: { type: 'bearer', token: CANARY },
    });
    // Version 3: an operation removed; version 4: variables set (a definition of the environment).
    expect((await h.api('DELETE', `/connections/${id}/operations/delete_item`, h.manager)).status).toBe(204);
    await h.api('PATCH', `/connections/${id}/environments/${prod?.id}`, h.manager, { variables: { tenant: 'acme' } });
    // An override outside the definitions: a policy on a tool.
    const policy = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${id}/create_item`,
      action: 'invoke',
      effect: 'allow',
    });
    expect(policy.status).toBe(201);

    const versions = (await h.api('GET', `/connections/${id}/versions`, h.manager)).json;
    expect(versions.items.map((v: Payload) => [v.version, v.reason])).toEqual([
      [4, 'gateway.api_vault.environment.update'],
      [3, 'gateway.api_vault.operation.remove'],
      [2, 'gateway.api_vault.operation.update'],
      [1, 'gateway.connection.add'],
    ]);
    const detail = (await h.api('GET', `/connections/${id}/versions/1`, h.manager)).json.version;
    expect(detail.operations.map((op: Payload) => op.name)).toEqual(['create_item', 'delete_item', 'get_user']);
    expect(detail.environments).toEqual([
      { name: 'prod', baseUrl: REST_BASE_URL, variables: {}, credentialQuery: null, active: true, ownCredential: true },
    ]);
    const diff = (await h.api('GET', `/connections/${id}/versions/2/diff`, h.manager)).json;
    expect(diff).toMatchObject({ from: 1, to: 2 });
    expect(diff.diff.breaking).toEqual([
      { code: 'method_changed', at: 'method', operation: 'get_user' },
      { code: 'path_changed', at: 'path', operation: 'get_user' },
    ]);
    const wide = (await h.api('GET', `/connections/${id}/versions/4/diff?from=1`, h.manager)).json.diff;
    expect(wide.operations).toMatchObject({ removed: ['delete_item'], unchanged: 1 });
    expect(wide.environments.changed).toEqual([{ name: 'prod', fields: ['variables'] }]);
    expect((await h.api('GET', `/connections/${id}/versions/99`, h.manager)).status).toBe(404);

    // Everything the edits quarantined is approved again before the rollback.
    await h.approveAll(id);
    const stale = await h.api('POST', `/connections/${id}/versions/1/rollback`, h.manager, { expectedVersion: 3 });
    expect([stale.status, stale.json.error]).toEqual([409, 'version_stale']);
    const rolled = await h.api('POST', `/connections/${id}/versions/1/rollback`, h.manager, { expectedVersion: 4 });
    expect(rolled.status).toBe(200);
    expect(rolled.json).toMatchObject({
      restoredFrom: 1,
      changed: true,
      version: 5,
      operations: { added: ['delete_item'], replaced: ['get_user'], removed: [] },
      environments: { added: [], kept: ['prod'], skipped: [] },
    });
    const operations = (await h.api('GET', `/connections/${id}/operations`, h.manager)).json.items as Payload[];
    expect(operations.find((op) => op.name === 'get_user')).toMatchObject({ method: 'GET', path: '/users/{id}' });
    // Credentials, variables and the policy are untouched.
    const [after] = (await h.api('GET', `/connections/${id}/environments`, h.manager)).json.items as Payload[];
    expect(after).toMatchObject({ hasCredential: true, variables: { tenant: 'acme' }, secretRef: prod?.secretRef });
    const policies = (await h.api('GET', '/policies', h.manager)).json.items as Payload[];
    expect(policies.some((entry) => entry.target === `${id}/create_item`)).toBe(true);
    // Restored operations are quarantined again, and the rolling-back client cannot approve them.
    const states = Object.fromEntries((await h.toolList(id)).map((tool) => [tool.name, tool]));
    expect(states.get_user?.state).toBe('quarantined');
    expect(states.delete_item?.state).toBe('quarantined');
    expect(states.create_item?.state).toBe('active');
    const own = await h.api('PATCH', `/connections/${id}/tools/get_user`, h.manager, {
      approve: true,
      fingerprint: states.get_user?.fingerprint,
    });
    expect(own.json.error).toBe('separation_of_duties');
    await h.approveAll(id);
    await h.setMode(id, 'get_user', 'auto');
    expect((await h.call('get_user', { id: '7' })).structuredContent?.body).toMatchObject({ id: '7' });
    const rollbacks = await auditRows(h, 'gateway.api_vault.version.rollback');
    expect(rollbacks.map((row) => [row.outcome, row.detail.reason ?? null])).toEqual([
      ['denied', 'version_stale'],
      ['success', null],
    ]);
    const audit = rollbacks[1];
    expect(audit?.detail).toMatchObject({ restoredFrom: 1, added: 1, replaced: 1, removed: 0 });
    // A rollback to the state it is in changes nothing.
    const noop = await h.api('POST', `/connections/${id}/versions/5/rollback`, h.manager, {});
    expect(noop.json).toMatchObject({ changed: false, version: 5 });
    await h.expectNoCanary();
  });

  it('quarantines what a rollback restores even at a fingerprint approved before, for another client to review', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    await h.approveAll(id);
    await h.setMode(id, 'delete_item', 'auto');
    const before = Object.fromEntries((await h.toolList(id)).map((tool) => [tool.name, tool]));
    // Version 2: a person removes an approved operation; version 3: a person changes another one,
    // and nobody approves the change, so the approval of its earlier definition is still on record.
    expect((await h.api('DELETE', `/connections/${id}/operations/delete_item`, h.manager)).status).toBe(204);
    const edit = await h.api('PUT', `/connections/${id}/operations/get_user`, h.manager, {
      method: 'GET',
      path: '/people/{id}',
      parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
      risk: 'read',
    });
    expect(edit.status).toBe(200);

    // Another manage-only client, an agent, previews and rolls back to version 1 over MCP.
    const author = await h.token(MANAGE, 'user-1', 'agent-author');
    const authorTools = await h.mcp(author);
    const rollback = async (extra: Record<string, unknown> = {}) =>
      authorTools.callTool({
        name: 'api_versions',
        arguments: { action: 'rollback', collection: 'billing', version: 1, expectedVersion: 3, ...extra },
      });
    const preview = payload(await rollback({ dryRun: true }));
    expect(preview.effects).toContain('operations_quarantined');
    const rolled = await rollback();
    expect(rolled.isError).toBeFalsy();
    expect(payload(rolled)).toMatchObject({
      changed: true,
      operations: { added: ['delete_item'], replaced: ['get_user'], removed: [] },
    });

    // Both come back at the fingerprint approved at version 1, and both wait for a fresh review.
    const states = Object.fromEntries((await h.toolList(id)).map((tool) => [tool.name, tool]));
    expect(states.delete_item?.fingerprint).toBe(before.delete_item?.fingerprint);
    expect(states.get_user?.fingerprint).toBe(before.get_user?.fingerprint);
    expect(states.delete_item?.state).toBe('quarantined');
    expect(states.get_user?.state).toBe('quarantined');
    expect(states.create_item?.state).toBe('active');
    // An invoker cannot call it, even with the person's Auto rule still on the operation.
    const blocked = await h.call('delete_item', { id: '1' });
    expect(blocked.isError).toBe(true);
    expect(h.rest.count()).toBe(0);
    // The client that rolled back cannot approve what it restored; another client can.
    const own = await h.api('PATCH', `/connections/${id}/tools/delete_item`, author, {
      approve: true,
      fingerprint: states.delete_item?.fingerprint,
    });
    expect([own.status, own.json.error]).toEqual([403, 'separation_of_duties']);
    await h.approveAll(id);
    expect((await h.toolList(id)).every((tool) => tool.state === 'active')).toBe(true);
  });

  it('refuses a rollback that restores operations to a client holding a live API draft', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    expect((await h.api('DELETE', `/connections/${id}/operations/delete_item`, h.manager)).status).toBe(204);
    const author = await h.token(MANAGE, 'user-1', 'agent-author');
    const authorTools = await h.mcp(author);
    const drafted = await authorTools.callTool({
      name: 'api_draft_from_source',
      arguments: { source: '## GET /v1/users/{id}\n', baseUrl: REST_BASE_URL },
    });
    expect(drafted.isError).toBeFalsy();
    const versionsBefore = await countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions');
    for (const dryRun of [true, false]) {
      const overMcp = await authorTools.callTool({
        name: 'api_versions',
        arguments: { action: 'rollback', collection: 'billing', version: 1, dryRun },
      });
      expect(overMcp.isError).toBe(true);
      expect(payload(overMcp).error).toMatchObject({ code: 'separation_of_duties', retryable: false });
      const overRest = await h.api(
        'POST',
        `/connections/${id}/versions/1/rollback${dryRun ? '?dryRun=true' : ''}`,
        author,
        {},
      );
      expect([overRest.status, overRest.json.code]).toEqual([403, 'separation_of_duties']);
    }
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions')).toBe(versionsBefore);
    expect((await h.toolList(id)).find((tool) => tool.name === 'delete_item')?.state).toBe('stale');
    // A person rolls back from another client.
    const rolled = await h.api('POST', `/connections/${id}/versions/1/rollback`, h.manager, {});
    expect(rolled.status).toBe(200);
  });

  it('keeps at most fifty versions and deletes them with the connection', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    // Fifty-two definition changes, each committed with its version statements (the management
    // routes' own rate limit allows thirty changes a minute, so the rows are edited directly).
    const versions = createVersionStore(h.db);
    for (let index = 0; index < 52; index++) {
      await h.db
        .prepare("UPDATE api_operations SET definition = json_set(definition, '$.title', ?) WHERE name = 'get_user'")
        .bind(`Get a user ${index}`)
        .run();
      await h.db.batch(versions.record('user-1', id, { subject: 'user-1', clientId: 'console' }, 'test.edit'));
    }
    const listed = (await h.api('GET', `/connections/${id}/versions?limit=100`, h.manager)).json;
    expect(listed.total).toBe(50);
    expect(listed.items[0].version).toBe(53);
    expect(listed.items.at(-1).version).toBe(4);
    // Recording again without a change adds nothing.
    await h.db.batch(versions.record('user-1', id, { subject: 'user-1', clientId: 'console' }, 'test.edit'));
    expect((await h.api('GET', `/connections/${id}/versions?limit=100`, h.manager)).json.items[0].version).toBe(53);
    expect((await h.api('DELETE', `/connections/${id}`, h.manager)).status).toBe(204);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions')).toBe(0);
  });
});

describe('API Vault export', () => {
  it('exports OpenAPI 3.1 with omissions, and a re-import of it changes nothing', async () => {
    const h = await setup();
    const { id } = await h.createFrom(billingSpec());
    await h.api('POST', `/connections/${id}/operations`, h.manager, {
      name: 'inspect',
      method: 'GET',
      path: '/inspect',
      headers: { 'X-Api-Version': '{{version}}' },
      pagination: { style: 'page', perPage: 2, itemsPath: 'items' },
      risk: 'read',
    });
    const document = (await h.api('GET', `/connections/${id}/export?format=openapi`, h.manager)).json;
    expect(document).toMatchObject({
      openapi: '3.1.0',
      info: { title: 'billing', version: '2' },
      servers: [{ url: REST_BASE_URL, description: 'prod' }],
    });
    expect(document.paths['/users/{id}'].get).toMatchObject({ operationId: 'get_user', 'x-agentkit-risk': 'read' });
    expect(document.paths['/inspect'].get['x-agentkit-headers']).toEqual({ 'X-Api-Version': '{{version}}' });
    expect(document['x-agentkit-omissions'].map((entry: Payload) => entry.code).sort()).toEqual([
      'credential_placement_unknown',
      'extension_only',
    ]);
    const roundTrip = (await h.api('POST', `/connections/${id}/import/preview`, h.manager, { document })).json;
    expect(roundTrip.diff.operations).toMatchObject({ added: [], removed: [], changed: [], unchanged: 4 });
    expect(roundTrip.conflicts).toEqual([]);
    const refused = await h.api('GET', `/connections/${id}/export?format=postman`, h.manager);
    expect([refused.status, refused.json.error]).toEqual([400, 'invalid_request']);
  });
});
