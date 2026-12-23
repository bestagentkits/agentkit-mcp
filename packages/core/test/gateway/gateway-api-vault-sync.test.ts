import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealHistoryPayload } from '../../src/apivault/history.js';
import { createSyncStore } from '../../src/apivault/sync/sync-store.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import {
  runScheduledSync,
  SCHEDULED_SYNC_LIMIT,
  SYNC_SOURCE_COST,
  SYNC_STEP_COST,
} from '../../src/modules/gateway/api-sync-schedule.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import {
  createRunBudget,
  WORKERS_FREE_RUN_BUDGET,
  WORKERS_PAID_RUN_BUDGET,
} from '../../src/modules/gateway/run-budget.js';
import type { ModuleServices } from '../../src/modules/module.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { CANARY, canaryForms, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import {
  auditRows,
  countingDatabase,
  countRows,
  createGatewayHarness,
  KEYRING,
  type Payload,
  payload,
  stubResolver,
} from './gateway-harness.js';

/**
 * Sync and suggested fixes of REST collections (ADR 0045): sources followed by a conditional GET,
 * sanitized HAR and network logs, suggestions from call history, and proposals that only the import
 * apply path turns into operations, from another client, bound to the version they were computed
 * against. Nothing a source, a log or history yields writes the registry on its own, and no secret
 * from a log is ever stored, answered, audited or logged.
 */

const MANAGE = 'mcp:manage';
const ON = { API_VAULT_ENABLED: 'true', API_VAULT_SYNC_ENABLED: 'true', GATEWAY_MONITORING_ENABLED: 'true' };
const DOCS_HOST = 'docs.rest.test';
const DOC_URL = `https://${DOCS_HOST}/openapi.json`;

function spec(extra: Record<string, unknown> = {}, drop: string[] = []) {
  const paths: Record<string, unknown> = {
    '/users/{id}': {
      get: {
        operationId: 'getUser',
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
    ...extra,
  };
  for (const path of drop) delete paths[path];
  return {
    openapi: '3.1.0',
    info: { title: 'Billing' },
    servers: [{ url: REST_BASE_URL, description: 'prod' }],
    paths,
  };
}

/** A document host: one mutable document with an ETag, and a log of the requests it saw. */
function createDocs() {
  const state = {
    body: JSON.stringify(spec()),
    etag: '"v1"',
    status: 200,
    redirect: false,
    down: false,
    requests: [] as { url: string; ifNoneMatch: string | null }[],
  };
  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.host !== DOCS_HOST && url.host !== 'raw.githubusercontent.com' && url.host !== 'gitlab.com')
      return undefined;
    state.requests.push({ url: request.url, ifNoneMatch: request.headers.get('if-none-match') });
    if (state.down) throw new TypeError('connection refused');
    if (state.redirect) return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/x' } });
    if (state.status !== 200) return new Response('nope', { status: state.status });
    if (request.headers.get('if-none-match') === state.etag)
      return new Response(null, { status: 304, headers: { etag: state.etag } });
    return new Response(state.body, { status: 200, headers: { 'content-type': 'application/json', etag: state.etag } });
  }
  const publish = (document: unknown, etag: string) => {
    state.body = typeof document === 'string' ? document : JSON.stringify(document);
    state.etag = etag;
  };
  return { state, handle, publish };
}

async function setup(env: Record<string, string> = ON, wrapDb?: (db: SqlDatabase) => SqlDatabase) {
  const rest = createFakeRest();
  const docs = createDocs();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const resolver = stubResolver;
  const intercept = async (request: Request) => (await docs.handle(request)) ?? rest.handle(request);
  const h = await createGatewayHarness(env, { resolver }, { intercept, ...(wrapDb ? { wrapDb } : {}) });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  let id = '';
  if (env.API_VAULT_ENABLED === 'true') {
    const document = spec();
    const preview = await h.api('POST', '/connections/rest-import/preview', manager, { document });
    expect(preview.status).toBe(200);
    const applied = await h.api('POST', '/connections/rest-import/apply', manager, {
      document,
      name: 'billing',
      digest: preview.json.digest,
    });
    expect(applied.status).toBe(201);
    id = applied.json.connection.id as string;
  }
  const counts = async () => ({
    operations: await countRows(h, 'SELECT COUNT(*) AS n FROM api_operations'),
    versions: await countRows(h, 'SELECT COUNT(*) AS n FROM api_collection_versions'),
    environments: await countRows(h, 'SELECT COUNT(*) AS n FROM api_environments'),
  });
  const addSource = async (body: Record<string, unknown> = { kind: 'openapi_url', url: DOC_URL }) =>
    h.api('POST', `/connections/${id}/sync/sources`, manager, body);
  const check = async (source: string, body: Record<string, unknown> = {}, bearer = manager) =>
    h.api('POST', `/connections/${id}/sync/sources/${source}/check`, bearer, body);
  /** Everything stored or said that could hold a secret: proposals, audit rows, answers and logs. */
  const everything = async () => {
    const proposals = await h.db.prepare('SELECT * FROM api_sync_proposals').all();
    const sources = await h.db.prepare('SELECT * FROM api_sync_sources').all();
    const audit = await h.db.prepare('SELECT * FROM audit_events').all();
    return [
      JSON.stringify(proposals.results),
      JSON.stringify(sources.results),
      JSON.stringify(audit.results),
      ...h.bodies,
      ...logs,
    ].join('\n');
  };
  return { h, rest, docs, logs, manager, reviewer, id, counts, addSource, check, everything, resolver, intercept };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** A HAR file of calls to the fake REST upstream, each carrying the canary somewhere it must not stay. */
function har(entries: Record<string, unknown>[]) {
  return { log: { version: '1.2', creator: { name: 'test', version: '1' }, entries } };
}

function harEntry(options: {
  method?: string;
  url: string;
  status?: number;
  requestBody?: unknown;
  responseBody?: unknown;
  secret?: string;
}) {
  const secret = options.secret ?? CANARY;
  return {
    request: {
      method: options.method ?? 'GET',
      url: options.url,
      headers: [
        { name: 'Authorization', value: `Bearer ${secret}` },
        { name: 'Cookie', value: `session=${secret}` },
        { name: 'Accept', value: 'application/json' },
      ],
      cookies: [{ name: 'session', value: secret }],
      queryString: [],
      ...(options.requestBody === undefined
        ? {}
        : { postData: { mimeType: 'application/json', text: JSON.stringify(options.requestBody) } }),
    },
    response: {
      status: options.status ?? 200,
      headers: [{ name: 'Set-Cookie', value: `session=${secret}` }],
      content: {
        mimeType: 'application/json',
        text: JSON.stringify(options.responseBody ?? { id: 'u1', name: 'Ada' }),
      },
    },
  };
}

describe('API Vault sync flags', () => {
  it('mounts no sync route and no tool with the flag off', async () => {
    const { h, manager, id } = await setup({ API_VAULT_ENABLED: 'true' });
    const listed = await h.api('GET', `/connections/${id}/sync/sources`, manager);
    expect(listed.status).toBe(404);
    const client = await h.mcp(await h.token(MANAGE, 'user-1', 'agent-7'));
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).not.toContain('api_sync');
  });

  it('refuses the sync flag without API_VAULT_ENABLED', () => {
    expect(() =>
      parseConfig(
        {
          MCP_RESOURCE_URL: 'https://gw.test/mcp',
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          API_VAULT_SYNC_ENABLED: 'true',
        },
        { version: '0.0.0-test' },
      ),
    ).toThrow(/API_VAULT_SYNC_ENABLED needs API_VAULT_ENABLED/);
  });
});

describe('API Vault sync sources', () => {
  it('refuses sources that are not public HTTPS documents or that carry a credential', async () => {
    const { addSource, everything } = await setup();
    const refused: [Record<string, unknown>, string][] = [
      [{ kind: 'openapi_url', url: 'http://docs.rest.test/openapi.json' }, 'invalid_source'],
      [
        { kind: 'openapi_url', url: `https://user:${encodeURIComponent(CANARY)}@docs.rest.test/openapi.json` },
        'secret_in_url',
      ],
      [
        { kind: 'openapi_url', url: `https://docs.rest.test/openapi.json?access_token=${encodeURIComponent(CANARY)}` },
        'secret_in_url',
      ],
      [{ kind: 'openapi_url', url: 'https://docs.rest.test/openapi.json#frag' }, 'invalid_source'],
      [{ kind: 'openapi_url', url: 'https://rebind.test/openapi.json' }, 'blocked_destination'],
      [
        { kind: 'git', provider: 'github', repository: 'acme/api', ref: 'main', path: '../secrets.json' },
        'invalid_source',
      ],
      [{ kind: 'git', provider: 'github', repository: 'acme', ref: 'main', path: 'openapi.json' }, 'invalid_source'],
    ];
    for (const [body, code] of refused) {
      const answer = await addSource(body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.json.error, JSON.stringify(body)).toBe(code);
    }
    const extra = await addSource({ kind: 'openapi_url', url: DOC_URL, token: 'x' });
    expect(extra.status).toBe(400);
    for (const form of canaryForms()) expect(await everything()).not.toContain(form);
  });

  it('builds raw-file URLs for Git sources and pins a commit', async () => {
    const { addSource } = await setup();
    const github = await addSource({
      kind: 'git',
      provider: 'github',
      repository: 'acme/api',
      ref: 'main',
      path: 'spec/openapi.json',
    });
    expect(github.status).toBe(201);
    expect(github.json.source.url).toBe('https://raw.githubusercontent.com/acme/api/main/spec/openapi.json');
    expect(github.json.source.git.pinned).toBe(false);
    const commit = 'a'.repeat(40);
    const gitlab = await addSource({
      kind: 'git',
      provider: 'gitlab',
      repository: 'group/sub/api',
      ref: commit,
      path: 'openapi.yaml',
    });
    expect(gitlab.status).toBe(201);
    expect(gitlab.json.source.url).toBe(`https://gitlab.com/group/sub/api/-/raw/${commit}/openapi.yaml`);
    expect(gitlab.json.source.git.pinned).toBe(true);
  });

  it('caps the sources of a collection and previews an add with a dry run', async () => {
    const { h, id, manager, addSource } = await setup();
    const dry = await h.api('POST', `/connections/${id}/sync/sources?dryRun=true`, manager, {
      kind: 'openapi_url',
      url: DOC_URL,
    });
    expect(dry.status).toBe(200);
    expect(dry.json.dryRun).toBe(true);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_sync_sources')).toBe(0);
    for (let i = 0; i < 5; i++)
      expect((await addSource({ kind: 'openapi_url', url: `${DOC_URL}?v=${i}` })).status).toBe(201);
    const over = await addSource();
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('limit_reached');
    const listed = await h.api('GET', `/connections/${id}/sync/sources?limit=2&fields=sourceId,url`, manager);
    expect(listed.json.total).toBe(5);
    expect(listed.json.items).toHaveLength(2);
    expect(Object.keys(listed.json.items[0]).sort()).toEqual(['sourceId', 'url']);
    expect(listed.json.nextOffset).toBe(2);
  });

  it('proposes a changed document, asks again with its ETag, and never writes the collection', async () => {
    const { h, id, docs, addSource, check, counts, everything } = await setup();
    const before = await counts();
    const source = (await addSource()).json.source.sourceId as string;

    // Unchanged against the collection: nothing to propose.
    const first = await check(source);
    expect(first.status).toBe(200);
    expect(first.json.check.status).toBe('in_sync');
    expect(first.json.proposal).toBeNull();
    expect(first.json.source.conditional).toBe(true);

    // The same ETag is sent back and answered 304.
    const second = await check(source);
    expect(second.json.check.status).toBe('unchanged');
    expect(second.json.check.httpStatus).toBe(304);
    expect(docs.state.requests.at(-1)?.ifNoneMatch).toBe('"v1"');

    // A new document with a new operation and one removed.
    docs.publish(
      spec({ '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'Orders' } } } } }, [
        '/items',
      ]),
      '"v2"',
    );
    const changed = await check(source);
    expect(changed.json.check.status).toBe('changed');
    const proposal = changed.json.proposal as Payload;
    expect(proposal.status).toBe('pending');
    expect(proposal.origin).toBe('source');
    expect(proposal.proposedByClient).toBe('agentkit-mcp-sync');
    expect(proposal.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal.diff.operations.added).toContain('list_orders');
    expect(proposal.diff.operations.removed).toContain('create_item');
    expect(proposal.impact).toBeTruthy();
    expect(proposal.apply.body).toEqual({ digest: proposal.digest });

    // No silent registry mutation.
    expect(await counts()).toEqual(before);
    const checks = await auditRows(h, 'gateway.api_vault.sync.check');
    expect(checks.map((row) => row.detail.status)).toEqual(['in_sync', 'unchanged', 'changed']);

    // The impact view links the pending proposal.
    const impact = await h.api('GET', `/connections/${id}/impact`, await h.token(MANAGE, 'user-1', 'console'));
    expect(impact.status).toBe(200);
    expect(impact.json.impact.sync.pending).toBe(1);
    expect(impact.json.impact.sync.latestProposalId).toBe(proposal.proposalId);
    expect(impact.json.impact.sync.path).toBe(`/api/v1/connections/${id}/sync/proposals`);

    for (const form of canaryForms()) expect(await everything()).not.toContain(form);
  });

  it('records an unreachable, failing, redirected or unreadable source as an error and changes nothing', async () => {
    const { docs, addSource, check, counts } = await setup();
    const before = await counts();
    const source = (await addSource()).json.source.sourceId as string;
    docs.state.down = true;
    expect((await check(source)).json.check.errorCode).toBe('source_unreachable');
    docs.state.down = false;
    docs.state.status = 500;
    const failing = await check(source);
    expect(failing.json.check).toEqual({ status: 'error', errorCode: 'source_status', httpStatus: 500 });
    expect(failing.json.source.failures).toBe(2);
    docs.state.status = 200;
    docs.state.redirect = true;
    expect((await check(source)).json.check.errorCode).toBe('source_redirected');
    docs.state.redirect = false;
    docs.publish('{"openapi": "3.1.0", "paths": ', '"broken"');
    const broken = await check(source);
    expect(broken.json.check.status).toBe('error');
    expect(broken.json.proposal).toBeNull();
    docs.publish('x'.repeat(3 * 1024 * 1024), '"huge"');
    expect((await check(source)).json.check.errorCode).toBe('source_too_large');
    expect(await counts()).toEqual(before);
  });
});

describe('API Vault sync proposals', () => {
  async function changedProposal() {
    const s = await setup();
    const source = (await s.addSource()).json.source.sourceId as string;
    s.docs.publish(
      spec({ '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'Orders' } } } } }),
      '"v2"',
    );
    const proposal = (await s.check(source)).json.proposal as Payload;
    // A client that neither added the source nor asked for the check: the console of another session.
    const applier = await s.h.token(MANAGE, 'user-1', 'console-apply');
    const apply = (bearer: string, body: Record<string, unknown> = { digest: proposal.digest }, query = '') =>
      s.h.api('POST', `/connections/${s.id}/sync/proposals/${proposal.proposalId}/apply${query}`, bearer, body);
    return { ...s, source, proposal, apply, applier };
  }

  it('applies a proposal only through the import path, quarantined, from another client', async () => {
    const { h, id, applier, reviewer, proposal, apply, counts } = await changedProposal();
    expect(proposal).toMatchObject({ sourceClient: 'console', requestedByClient: 'console', personOnly: false });
    const before = await counts();
    const dry = await apply(applier, { digest: proposal.digest }, '?dryRun=true');
    expect(dry.status).toBe(200);
    expect(await counts()).toEqual(before);

    const applied = await apply(applier);
    expect(applied.status).toBe(200);
    const after = await counts();
    expect(after.operations).toBe((before.operations ?? 0) + 1);
    expect(after.versions).toBe((before.versions ?? 0) + 1);
    expect(after.environments).toBe(before.environments);

    const tools = (await h.api('GET', `/connections/${id}/tools?limit=100`, reviewer)).json.items as Payload[];
    const added = tools.find((tool) => tool.name === 'list_orders');
    expect(added, JSON.stringify(tools.map((tool) => tool.name))).toBeTruthy();
    expect(added?.state).toBe('quarantined');
    // The applying client cannot approve what it wrote; another one can.
    const own = await h.api('PATCH', `/connections/${id}/tools/${added?.name}`, applier, {
      approve: true,
      fingerprint: added?.fingerprint,
    });
    expect(own.status).toBe(403);
    const other = await h.api('PATCH', `/connections/${id}/tools/${added?.name}`, reviewer, {
      approve: true,
      fingerprint: added?.fingerprint,
    });
    expect(other.status).toBe(200);

    const read = await h.api('GET', `/connections/${id}/sync/proposals/${proposal.proposalId}`, reviewer);
    expect(read.json.proposal.status).toBe('applied');
    const again = await apply(reviewer);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('proposal_closed');
  });

  it('refuses a stale, expired, mismatched or self-applied proposal', async () => {
    const s = await changedProposal();
    // The client that added the source (and chose the document) and asked for the check never applies it.
    const own = await s.apply(s.manager);
    expect(own.status).toBe(403);
    expect(own.json.error).toBe('separation_of_duties');
    const wrong = await s.apply(s.applier, { digest: 'f'.repeat(64) });
    expect(wrong.status).toBe(409);
    expect(wrong.json.error).toBe('import_stale');

    // An edit of the collection after the proposal makes it stale.
    const edit = await s.h.api('DELETE', `/connections/${s.id}/operations/create_item`, s.manager);
    expect(edit.status).toBeLessThan(300);
    const read = await s.h.api('GET', `/connections/${s.id}/sync/proposals/${s.proposal.proposalId}`, s.manager);
    expect(read.json.proposal.stale).toBe(true);
    const stale = await s.apply(s.applier);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('version_stale');

    await s.h.db.prepare('UPDATE api_sync_proposals SET expires_at = 1').run();
    const expired = await s.apply(s.applier);
    expect(expired.status).toBe(409);
    expect(expired.json.error).toBe('proposal_expired');
    const listed = await s.h.api('GET', `/connections/${s.id}/sync/proposals?status=expired`, s.manager);
    expect(listed.json.total).toBe(1);
  });

  it('dismisses a pending proposal once', async () => {
    const { h, id, manager, proposal, counts } = await changedProposal();
    const before = await counts();
    const path = `/connections/${id}/sync/proposals/${proposal.proposalId}/dismiss`;
    expect((await h.api('POST', `${path}?dryRun=true`, manager)).status).toBe(200);
    const dismissed = await h.api('POST', path, manager);
    expect(dismissed.json.status).toBe('dismissed');
    expect((await h.api('POST', path, manager)).json.error).toBe('proposal_closed');
    expect(await counts()).toEqual(before);
  });
});

describe('API Vault sync evidence', () => {
  const user = (n: number) => `${REST_BASE_URL}/users/${n}?expand=true&api_key=${encodeURIComponent(CANARY)}`;

  it('sanitizes a HAR file, suggests fixes, and stores no secret', async () => {
    const { h, id, manager, reviewer, counts, everything } = await setup();
    const before = await counts();
    const log = har([
      harEntry({ url: user(1) }),
      harEntry({ url: user(2) }),
      harEntry({ method: 'POST', url: `${REST_BASE_URL}/items`, requestBody: { label: 'a', count: 3 }, status: 201 }),
      harEntry({ method: 'POST', url: `${REST_BASE_URL}/items`, requestBody: { label: 'b', count: 4 }, status: 201 }),
      harEntry({ url: `${REST_BASE_URL}/orders/17` }),
      harEntry({ url: `${REST_BASE_URL}/orders/18` }),
      harEntry({ url: 'https://elsewhere.test/v1/users/1' }),
    ]);
    const answer = await h.api('POST', `/connections/${id}/sync/evidence`, manager, { log });
    expect(answer.status).toBe(201);
    const { evidence, suggestions, proposal } = answer.json as Payload;
    expect(evidence.entries).toBe(7);
    expect(evidence.skipped.otherOrigin).toBe(1);
    expect(evidence.secretsRemovedTotal).toBeGreaterThan(0);
    const kinds = new Set(evidence.secretsRemoved.map((entry: Payload) => entry.kind));
    for (const kind of ['credential_header', 'cookie', 'credential_query']) expect(kinds).toContain(kind);
    const found = (suggestions as Payload[]).map((entry) => `${entry.kind}:${entry.operation}:${entry.at}`);
    expect(found, JSON.stringify(answer.json)).toContain('parameter_undeclared:get_user:expand');
    expect(found).toContain('body_property_undeclared:create_item:body.count');
    expect(found.some((entry) => entry.startsWith('operation_undeclared:'))).toBe(true);
    expect(proposal.origin).toBe('log');
    expect(proposal.proposedByClient).toBe('console');
    expect((suggestions as Payload[]).every((entry) => entry.evidence.count >= 2)).toBe(true);

    // Nothing applied, and nothing secret anywhere.
    expect(await counts()).toEqual(before);
    for (const form of canaryForms()) expect(await everything()).not.toContain(form);
    const audited = await auditRows(h, 'gateway.api_vault.sync.evidence');
    expect(audited.at(-1)?.detail.removedValues).toBeGreaterThan(0);

    // Proposed by the console, applied by another client.
    const self = await h.api('POST', `/connections/${id}/sync/proposals/${proposal.proposalId}/apply`, manager, {
      digest: proposal.digest,
    });
    expect(self.status).toBe(403);
    expect(self.json.error).toBe('separation_of_duties');
    const applied = await h.api('POST', `/connections/${id}/sync/proposals/${proposal.proposalId}/apply`, reviewer, {
      digest: proposal.digest,
    });
    expect(applied.status).toBe(200);
  });

  it('accepts a network log in JSON lines', async () => {
    const { h, id, manager } = await setup();
    const line = (n: number) =>
      JSON.stringify({
        method: 'GET',
        url: `${REST_BASE_URL}/users/${n}?expand=1`,
        status: 200,
        responseBody: { id: n },
      });
    const answer = await h.api('POST', `/connections/${id}/sync/evidence?dryRun=true`, manager, {
      format: 'network_log',
      log: [line(1), line(2)].join('\n'),
    });
    expect(answer.status).toBe(200);
    expect(answer.json.dryRun).toBe(true);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_sync_proposals')).toBe(0);
  });

  it('refuses malformed, oversize, foreign and secret-keyed logs', async () => {
    const { h, id, manager, counts, everything } = await setup();
    const before = await counts();
    const post = (body: unknown) => h.api('POST', `/connections/${id}/sync/evidence`, manager, body);
    expect((await post({ log: '{"log": ' })).json.error).toBe('invalid_log');
    expect((await post({ log: { log: { entries: 'x' } } })).json.error).toBe('invalid_log');
    const foreign = await post({ log: har([harEntry({ url: 'https://elsewhere.test/v1/users/1' })]) });
    expect(foreign.json.error).toBe('origin_mismatch');
    const insecure = await post({ log: har([harEntry({ url: `http://${REST_HOST}/v1/users/1` })]) });
    expect(insecure.json.error).toBe('origin_mismatch');
    const many = har(Array.from({ length: 1001 }, () => ({})));
    expect((await post({ log: many })).json.error).toBe('log_too_complex');
    const big = await post({ log: 'x'.repeat(5 * 1024 * 1024) });
    expect(big.status).toBe(413);
    expect(big.json.error).toBe('log_too_large');
    // A credential used as a JSON key cannot be removed without losing the shape: the log is refused.
    // A JWT-shaped key, built at run time so no token-shaped literal is committed.
    const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '');
    const jwt = [part({ alg: 'HS256' }), part({ sub: 'synthetic-subject' }), 'c2lnbmF0dXJl'.repeat(4)].join('.');
    const keyed = await post({
      log: har([harEntry({ url: `${REST_BASE_URL}/users/1`, responseBody: { [jwt]: true } })]),
    });
    expect(keyed.status).toBe(400);
    expect(keyed.json.error).toBe('secret_in_log');
    expect(await counts()).toEqual(before);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_sync_proposals')).toBe(0);
    const all = await everything();
    for (const form of canaryForms()) expect(all).not.toContain(form);
    expect(all).not.toContain(jwt);
  });

  it('suggests from call history metadata without opening payloads', async () => {
    const { h, id, manager } = await setup();
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      await h.db
        .prepare(
          `INSERT INTO api_call_history (id, owner, connection_id, operation, environment, status, outcome, duration_ms, caller, at)
           VALUES (?, 'user-1', ?, 'get_user', 'prod', 409, 'error', 5, 'agent-7', ?)`,
        )
        .bind(`call-${i}`, id, now - i)
        .run();
    }
    const answer = await h.api('POST', `/connections/${id}/sync/suggestions`, manager, {});
    expect(answer.status).toBe(200);
    expect(answer.json.proposal).toBeNull();
    expect(answer.json.evidence.calls).toBe(4);
    expect(answer.json.evidence.payloads).toBe('not_opted_in');
    const found = (answer.json.suggestions as Payload[]).map((entry) => `${entry.kind}:${entry.at}`);
    expect(found, JSON.stringify(answer.json)).toContain('status_undeclared:409');
  });
});

describe('API Vault sync over MCP', () => {
  it('uploads evidence and reads proposals, but never applies or dismisses', async () => {
    const { h, id } = await setup();
    const agent = await h.mcp(await h.token(MANAGE, 'user-1', 'agent-7'));
    const log = har([
      harEntry({ url: `${REST_BASE_URL}/users/1?expand=1` }),
      harEntry({ url: `${REST_BASE_URL}/users/2?expand=1` }),
    ]);
    const uploaded = payload(
      await agent.callTool({ name: 'api_sync', arguments: { action: 'evidence', collection: 'billing', log } }),
    );
    expect(uploaded.proposal.proposedByClient).toBe('agent-7');
    const listed = payload(
      await agent.callTool({
        name: 'api_sync',
        arguments: { action: 'proposals_list', collection: id, fields: ['proposalId', 'status'] },
      }),
    );
    expect(listed.items).toHaveLength(1);
    const refused = await agent.callTool({
      name: 'api_sync',
      arguments: { action: 'apply', collection: id, proposal: uploaded.proposal.proposalId },
    });
    expect(refused.isError).toBe(true);
    expect(payload(refused).error.code).toBe('person_only');
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM api_sync_proposals WHERE status = 'pending'")).toBe(1);
  });
});

describe('API Vault scheduled sync', () => {
  it('checks due sources within the run budget and leaves the rest due', async () => {
    const s = await setup();
    const sources: string[] = [];
    for (let i = 0; i < 3; i++)
      sources.push((await s.addSource({ kind: 'openapi_url', url: `${DOC_URL}?v=${i}` })).json.source.sourceId);
    // The worst case: an added operation, a removed one (breaking, so the impact is read) and a
    // stored proposal.
    s.docs.publish(
      spec({ '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'Orders' } } } } }, [
        '/items',
      ]),
      '"v2"',
    );
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ...ON,
      },
      { version: '0.0.0-test' },
    );
    const { db, counter } = countingDatabase(s.h.db);
    const authenticate = async () => new Response(null, { status: 401 });
    const services: ModuleServices = { config, db, audit: sqlAuditSink(db), authenticate };
    let fetches = 0;
    let lookups = 0;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      fetches++;
      return (await s.intercept(new Request(input, init))) ?? new Response('no', { status: 404 });
    };
    const resolver = async () => {
      lookups++;
      return ['93.184.216.34'];
    };
    const load = contextLoader({ fetch, resolver });
    await load(services);
    const before = { calls: counter.executed, versions: await s.counts() };
    const result = await runScheduledSync(
      load,
      services,
      createRunBudget(WORKERS_FREE_RUN_BUDGET),
      Date.now() + 1000,
      false,
    );
    expect(result).toEqual({ checked: SCHEDULED_SYNC_LIMIT, changed: SCHEDULED_SYNC_LIMIT, unchanged: 0, errors: 0 });
    // Pinned: the selection, then each source at its worst case (a breaking change proposed).
    expect(counter.executed - before.calls).toBe(
      SYNC_STEP_COST.queries + SCHEDULED_SYNC_LIMIT * SYNC_SOURCE_COST.queries,
    );
    expect(fetches + lookups).toBe(SCHEDULED_SYNC_LIMIT * SYNC_SOURCE_COST.fetches);
    expect(await s.counts()).toEqual(before.versions);
    const unchecked = 'SELECT COUNT(*) AS n FROM api_sync_sources WHERE checked_at IS NULL';
    expect(await countRows(s.h, unchecked)).toBe(3 - SCHEDULED_SYNC_LIMIT);
    // Scheduled proposals are audited as the scheduler; nothing else of a scheduled check is.
    const audited = await auditRows(s.h, 'gateway.api_vault.sync.check');
    expect(audited.filter((row) => row.detail.status === 'changed')).toHaveLength(SCHEDULED_SYNC_LIMIT);
    // A scheduled proposal was asked for by no client; the client that added the source is kept.
    const scheduled = await s.h.db
      .prepare('SELECT source_client, requested_by_client FROM api_sync_proposals')
      .all<{ source_client: string | null; requested_by_client: string | null }>();
    expect(scheduled.results).toEqual([{ source_client: 'console', requested_by_client: null }]);

    // A paid run checks the rest, and never more than its limit.
    const mark = counter.executed;
    const paid = await runScheduledSync(
      load,
      services,
      createRunBudget(WORKERS_PAID_RUN_BUDGET),
      Date.now() + 1000,
      true,
    );
    expect(paid?.checked).toBe(3 - SCHEDULED_SYNC_LIMIT);
    expect(counter.executed - mark).toBeLessThanOrEqual(
      SYNC_STEP_COST.queries + (3 - SCHEDULED_SYNC_LIMIT) * SYNC_SOURCE_COST.queries,
    );
    expect(await countRows(s.h, unchecked)).toBe(0);
    expect(await s.counts()).toEqual(before.versions);

    // A budget too small for one source defers the step.
    expect(
      await runScheduledSync(load, services, createRunBudget({ queries: 5, fetches: 50 }), Date.now(), false),
    ).toBeNull();
  });

  it('runs only with connection monitoring on', async () => {
    const s = await setup({ API_VAULT_ENABLED: 'true', API_VAULT_SYNC_ENABLED: 'true' });
    await s.addSource();
    const base = {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://as.test',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    const authenticate = async () => new Response(null, { status: 401 });
    const fetch = async (input: string | URL | Request, init?: RequestInit) =>
      (await s.intercept(new Request(input, init))) ?? new Response('no', { status: 404 });
    const module = createGatewayModule({ fetch, resolver: s.resolver });
    const off = parseConfig(
      { ...base, API_VAULT_ENABLED: 'true', API_VAULT_SYNC_ENABLED: 'true' },
      { version: '0.0.0-test' },
    );
    const skipped = await module.runScheduled(
      { config: off, db: s.h.db, audit: sqlAuditSink(s.h.db), authenticate },
      { now: Date.now() + 1000 },
    );
    expect(skipped.apiSync).toBeUndefined();
    const on = parseConfig({ ...base, ...ON }, { version: '0.0.0-test' });
    const services = { config: on, db: s.h.db, audit: sqlAuditSink(s.h.db), authenticate };
    // Workers Free rarely has room for a source after the other steps: the step is deferred.
    const free = await module.runScheduled(services, { now: Date.now() + 1000 });
    expect(free.apiSync === undefined ? free.deferred : []).toContain('api_sync');
    const ran = await module.runScheduled(services, { now: Date.now() + 1000, runBudget: WORKERS_PAID_RUN_BUDGET });
    expect(ran.apiSync?.checked, JSON.stringify(ran)).toBe(1);
    expect(ran.failed).not.toContain('api_sync');
  });
});

describe('API Vault sync review', () => {
  const orders = () =>
    spec({ '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'Orders' } } } } });

  it('refuses the apply from the client that added the source and from the one that ran the check', async () => {
    const s = await setup();
    // An agent client with a management token adds a source that points at a document it controls.
    const agent = await s.h.token(MANAGE, 'user-1', 'agent-7');
    const added = await s.h.api('POST', `/connections/${s.id}/sync/sources`, agent, {
      kind: 'openapi_url',
      url: DOC_URL,
    });
    expect(added.status).toBe(201);
    s.docs.publish(orders(), '"v2"');
    // Another client forces the check; both stand behind the proposal now.
    const checked = await s.check(added.json.source.sourceId as string, { force: true }, s.reviewer);
    const proposal = checked.json.proposal as Payload;
    expect(proposal).toMatchObject({
      proposedByClient: 'agentkit-mcp-sync',
      sourceClient: 'agent-7',
      requestedByClient: 'console-review',
    });
    const before = await s.counts();
    const path = `/connections/${s.id}/sync/proposals/${proposal.proposalId}/apply`;
    for (const bearer of [agent, s.reviewer]) {
      const refused = await s.h.api('POST', path, bearer, { digest: proposal.digest });
      expect(refused.status).toBe(403);
      expect(refused.json.error).toBe('separation_of_duties');
    }
    expect(await s.counts()).toEqual(before);
    // A person on a client that had no part in it applies it.
    const applied = await s.h.api('POST', path, s.manager, { digest: proposal.digest });
    expect(applied.status).toBe(200);
    expect((await s.counts()).operations).toBe((before.operations ?? 0) + 1);
  });

  it('lets only a person apply or dismiss, removals included', async () => {
    const s = await setup();
    const source = (await s.addSource()).json.source.sourceId as string;
    // The new document drops `/items`: the proposal removes an operation.
    s.docs.publish(spec({}, ['/items']), '"v2"');
    const proposal = (await s.check(source)).json.proposal as Payload;
    expect(proposal.diff.operations.removed).toEqual(['create_item']);
    const delegated = await s.h.issuer.sign({
      sub: 'user-1',
      client_id: 'agent-9',
      scope: MANAGE,
      act: { sub: 'bot' },
    });
    const before = await s.counts();
    const base = `/connections/${s.id}/sync/proposals/${proposal.proposalId}`;
    const apply = await s.h.api('POST', `${base}/apply`, delegated, {
      digest: proposal.digest,
      remove: ['create_item'],
    });
    expect(apply.status).toBe(403);
    expect(apply.json.error).toBe('person_only');
    const dismiss = await s.h.api('POST', `${base}/dismiss`, delegated);
    expect(dismiss.status).toBe(403);
    expect(dismiss.json.error).toBe('person_only');
    expect(await s.counts()).toEqual(before);
    const read = await s.h.api('GET', base, s.manager);
    expect(read.json.proposal.status).toBe('pending');
    // A person on another client removes it, and that review is the only one a removal gets.
    const applier = await s.h.token(MANAGE, 'user-1', 'console-apply');
    const removed = await s.h.api('POST', `${base}/apply`, applier, {
      digest: proposal.digest,
      remove: ['create_item'],
    });
    expect(removed.status).toBe(200);
    expect((await s.counts()).operations).toBe((before.operations ?? 0) - 1);
  });

  it('leaves a proposal pending when its apply writes nothing', async () => {
    const s = await setup();
    const source = (await s.addSource()).json.source.sourceId as string;
    s.docs.publish(orders(), '"v2"');
    const proposal = (await s.check(source)).json.proposal as Payload;
    const before = await s.counts();
    const path = `/connections/${s.id}/sync/proposals/${proposal.proposalId}`;
    const nothing = await s.h.api('POST', `${path}/apply`, s.reviewer, {
      digest: proposal.digest,
      include: { operations: [] },
    });
    expect(nothing.status).toBe(200);
    expect(nothing.json.changed).toBe(false);
    expect(await s.counts()).toEqual(before);
    expect((await s.h.api('GET', path, s.reviewer)).json.proposal.status).toBe('pending');
    // The change can still be applied later.
    const applied = await s.h.api('POST', `${path}/apply`, s.reviewer, { digest: proposal.digest });
    expect(applied.status).toBe(200);
    expect((await s.h.api('GET', path, s.reviewer)).json.proposal.status).toBe('applied');
  });

  it('writes nothing when the proposal closes while its apply runs', async () => {
    let beforeBatch: ((db: SqlDatabase) => Promise<void>) | null = null;
    const wrapDb = (db: SqlDatabase): SqlDatabase => ({
      prepare: (sql) => db.prepare(sql),
      batch: async (statements) => {
        const hook = beforeBatch;
        beforeBatch = null;
        if (hook) await hook(db);
        return db.batch(statements);
      },
    });
    const s = await setup(ON, wrapDb);
    const source = (await s.addSource()).json.source.sourceId as string;
    s.docs.publish(orders(), '"v2"');
    const proposal = (await s.check(source)).json.proposal as Payload;
    const before = await s.counts();
    // The proposal expires between the route's checks and the apply's batch.
    beforeBatch = async (db) => {
      await db.prepare('UPDATE api_sync_proposals SET expires_at = 1').run();
    };
    const applied = await s.h.api(
      'POST',
      `/connections/${s.id}/sync/proposals/${proposal.proposalId}/apply`,
      s.reviewer,
      {
        digest: proposal.digest,
      },
    );
    expect(applied.status).toBe(409);
    expect(applied.json.error).toBe('proposal_closed');
    expect(await s.counts()).toEqual(before);
    const row = await s.h.db
      .prepare('SELECT status, decided_by_client FROM api_sync_proposals WHERE id = ?')
      .bind(proposal.proposalId)
      .first<{ status: string; decided_by_client: string | null }>();
    expect(row).toEqual({ status: 'pending', decided_by_client: null });
  });

  it('keeps a proposal computed from payload history from delegated agents', async () => {
    const s = await setup();
    const opted = await s.h.api('PUT', `/connections/${s.id}/history-settings`, s.manager, { payloads: true });
    expect(opted.status).toBeLessThan(300);
    const vault = createCredentialVault(await parseKeyring(JSON.parse(KEYRING), 'k1'));
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      const rowId = `call-${i}`;
      const sealed = await sealHistoryPayload(
        vault,
        'user-1',
        s.id,
        rowId,
        {
          // `note` is an undeclared body property; the email and phone keys name records, not fields.
          request: { arguments: { body: { label: 'x', note: 'n', 'alice.private@example.com': { a: 1 } } } },
          response: {
            status: 201,
            body: { members: { 'bob.private@example.com': { role: 'admin' } }, '+14155550100': 1 },
          },
        },
        [],
      );
      await s.h.db
        .prepare(
          `INSERT INTO api_call_history (id, owner, connection_id, operation, environment, status, outcome, duration_ms, caller, at, payload)
           VALUES (?, 'user-1', ?, 'create_item', 'prod', 201, 'success', 5, 'user', ?, ?)`,
        )
        .bind(rowId, s.id, now - i, sealed)
        .run();
    }
    const person = await s.h.api('POST', `/connections/${s.id}/sync/suggestions`, s.manager, {});
    expect(person.status, JSON.stringify(person.json)).toBe(201);
    expect(person.json.evidence.payloads).toBe('read');
    expect(person.json.proposal.personOnly).toBe(true);
    const found = (person.json.suggestions as Payload[]).map((entry) => `${entry.kind}:${entry.at}`);
    expect(found).toContain('body_property_undeclared:body.note');
    // No value used as a key is a property name anywhere it is kept.
    const stored = JSON.stringify((await s.h.db.prepare('SELECT * FROM api_sync_proposals').all()).results);
    for (const value of ['alice.private@example.com', 'bob.private@example.com', '+14155550100']) {
      expect(stored).not.toContain(value);
      expect(JSON.stringify(person.json)).not.toContain(value);
    }
    const proposalId = person.json.proposal.proposalId as string;
    const delegated = await s.h.issuer.sign({
      sub: 'user-1',
      client_id: 'agent-7',
      scope: MANAGE,
      act: { sub: 'bot' },
    });
    const direct = await s.h.api('GET', `/connections/${s.id}/sync/proposals/${proposalId}`, delegated);
    expect(direct.status).toBe(403);
    expect(direct.json.error).toBe('person_only');
    const listed = await s.h.api('GET', `/connections/${s.id}/sync/proposals`, delegated);
    expect(listed.json.items).toEqual([expect.objectContaining({ proposalId, personOnly: true })]);
    const agent = await s.h.mcp(delegated);
    const viaMcp = await agent.callTool({
      name: 'api_sync',
      arguments: { action: 'proposal_get', collection: s.id, proposal: proposalId },
    });
    expect(viaMcp.isError).toBe(true);
    expect(payload(viaMcp).error.code).toBe('person_only');
    // The person reads it from any client.
    const other = await s.h.api('GET', `/connections/${s.id}/sync/proposals/${proposalId}`, s.reviewer);
    expect(other.status).toBe(200);
  });

  it('bounds the CPU of an upload of many distinct body shapes', async () => {
    const s = await setup();
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      method: 'POST',
      url: `${REST_BASE_URL}/things`,
      status: 200,
      requestBody: Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`k${i}_${k}`, 1])),
      requestContentType: 'application/json',
    }));
    const start = performance.now();
    const answer = await s.h.api('POST', `/connections/${s.id}/sync/evidence?dryRun=true`, s.manager, {
      log: entries,
    });
    const ms = performance.now() - start;
    expect(answer.status, JSON.stringify(answer.json).slice(0, 300)).toBe(200);
    // Was 20 seconds and more while merges copied every property: now linear and capped.
    expect(ms).toBeLessThan(3000);
    expect(answer.json.preview.evidence.truncated).toContain('post_things.body');
  }, 30_000);

  it('reads a source in a scheduled run only from a host its service client may use', async () => {
    const s = await setup();
    await s.addSource();
    const host = (hosts: string[], seen = Date.now() + 30 * 24 * 60 * 60_000) =>
      s.h.db
        .prepare(
          `INSERT OR REPLACE INTO service_tenants (subject, first_seen_at, last_seen_at, agent_hosts)
           SELECT owner, 0, ?, ? FROM api_sync_sources`,
        )
        .bind(seen, JSON.stringify(hosts))
        .run();
    const reached: string[] = [];
    const load = contextLoader({
      fetch: async (input, init) => {
        const request = new Request(input, init);
        reached.push(new URL(request.url).hostname);
        return (await s.intercept(request)) ?? new Response('no', { status: 404 });
      },
      resolver: s.resolver,
    });
    const services: ModuleServices = {
      config: parseConfig(
        {
          MCP_RESOURCE_URL: 'https://gw.test/mcp',
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          ...ON,
        },
        { version: '0.0.0-test' },
      ),
      db: s.h.db,
      audit: sqlAuditSink(s.h.db),
      authenticate: async () => new Response(null, { status: 401 }),
    };
    const run = (at: number) =>
      runScheduledSync(load, services, createRunBudget(WORKERS_PAID_RUN_BUDGET), Date.now() + at, true);
    // A client that stopped calling is not checked for at all.
    await host([new URL(DOC_URL).hostname], 1);
    expect(await run(1000)).toMatchObject({ checked: 0 });
    await host(['elsewhere.test']);
    expect(await run(1000)).toMatchObject({ checked: 1, errors: 1 });
    expect(reached).toEqual([]);
    await host([new URL(DOC_URL).hostname]);
    expect(await run(30 * 24 * 60 * 60_000)).toMatchObject({ checked: 1, errors: 0 });
    expect(reached).toEqual([new URL(DOC_URL).hostname]);
  });

  it('lets owners take turns in a scheduled run', async () => {
    const { h } = await setup();
    const store = createSyncStore(h.db);
    const insert = (id: string, owner: string, due: number) =>
      h.db
        .prepare(
          `INSERT INTO api_sync_sources (id, owner, connection_id, kind, config, url, format, interval_minutes, enabled,
             status, failures, next_check_at, created_by_client, created_at, updated_at)
           VALUES (?, ?, 'c', 'openapi_url', '{}', 'https://docs.rest.test/x', 'auto', 60, 1, 'unchecked', 0, ?, 'console', 0, 0)`,
        )
        .bind(id, owner, due)
        .run();
    // One owner's many sources are all due first; another owner's single source is due last.
    for (let i = 0; i < 5; i++) await insert(`a${i}`, 'owner-a', 100 + i);
    await insert('b0', 'owner-b', 200);
    const due = await store.dueSources(1000, 2, 0);
    expect(due.map(({ source }) => source.id)).toEqual(['a0', 'b0']);
    expect((await store.dueSources(1000, 10, 0)).map(({ source }) => source.id)).toEqual([
      'a0',
      'b0',
      'a1',
      'a2',
      'a3',
      'a4',
    ]);
  });
});
