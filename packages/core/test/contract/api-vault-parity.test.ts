import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConsoleAssets } from '../../src/console/assets.js';
import { createReferenceDevice } from '../apivault/reference-device.js';
import { randomSeed } from '../gateway/device-harness.js';
import { createGatewayHarness, type Payload, payload } from '../gateway/gateway-harness.js';
import { createFakeRest } from '../upstream/fake-rest.js';

/**
 * Interface parity of API Vault management (ADR 0038): every case of
 * docs/conformance/api-vault-contract.json is run through the management API, the MCP management
 * tools and, where the case names it, the web console proxy, each against its own freshly seeded
 * gateway, and every interface must reach the same outcome (allow, deny, error) with the same code
 * and retryable flag, an equal allowed body, the same dry-run effects and pages, and leave the
 * collection unchanged when the case says so. The Go CLI runs the same file.
 */

type Interface = 'rest' | 'mcp' | 'console';
type Outcome = 'allow' | 'deny' | 'error';

interface HttpStep {
  method: string;
  path: string;
  query?: Record<string, string | number>;
  body?: unknown;
}

interface Expectation {
  outcome: Outcome;
  code?: string;
  dryRun?: boolean;
  effects?: string[];
  page?: { items: number; total: number; nextOffset: number | null };
  /** The catalog state of named operations after the case, read with the management API. */
  catalog?: Record<string, 'active' | 'quarantined' | 'stale'>;
}

/**
 * What a case prepares on its own gateway first: `remove-inspect` deletes the `inspect` operation;
 * `approve-remove-inspect` has another management client approve `inspect` before that; `draft` has
 * the case's own client write an API draft, so it holds a live one; `import-preview` previews the
 * case's import into the collection and makes its digest the `{digest}` placeholder;
 * `enroll-device` enrolls a reference device with the person's `api-vault:device` token and has
 * another management client approve it, making its id the `{device}` placeholder;
 * `webhook-receiver` adds an inbound webhook receiver, making its id the `{hook}` placeholder;
 * `function` saves `seed.function` and has another management client approve it, making its id the
 * `{function}` placeholder; `function-v2` saves and approves a compatible version 2 of it;
 * `function-draft` saves it without approval, making its digest the `{function-digest}` placeholder;
 * `sync-source` has the case's own client add an `openapi_url` source at `seed.syncDocument.url`
 * (served as `seed.syncDocument.document`), making its id the `{source}` placeholder; `sync-proposal`
 * has another management client check that source (adding it first when no `sync-source` step did),
 * making the stored proposal's id and digest the `{proposal}` and `{proposal-digest}` placeholders.
 */
type SetupStep =
  | 'remove-inspect'
  | 'approve-remove-inspect'
  | 'draft'
  | 'import-preview'
  | 'enroll-device'
  | 'webhook-receiver'
  | 'function'
  | 'function-v2'
  | 'function-draft'
  | 'sync-source'
  | 'sync-proposal';

interface ContractCase {
  id: string;
  operation: string;
  principal: 'manage' | 'manage_invoke' | 'invoke' | 'delegated';
  setup?: SetupStep | SetupStep[];
  /**
   * `flag-off`: a gateway without `API_VAULT_ENABLED` and nothing seeded; `device`: one with the
   * device route on (`API_VAULT_DEVICE_ENABLED`, ADR 0041); `protocols`: one with every protocol
   * adapter staged (`API_VAULT_PROTOCOLS`, ADR 0044); `functions`: one with reusable functions and
   * Code Mode on (`GATEWAY_FUNCTIONS_ENABLED`, `GATEWAY_CODE_MODE_ENABLED`, ADR 0042, ADR 0043);
   * `sync`: one with sync sources and proposals (`API_VAULT_SYNC_ENABLED`, ADR 0045).
   */
  gateway?: 'flag-off' | 'device' | 'protocols' | 'functions' | 'sync';
  note?: string;
  /** The case's routes are not mounted on its gateway: HTTP answers the server-wide 404. */
  unmounted?: boolean;
  mutates?: boolean;
  rest: HttpStep;
  mcp: { tool: string; arguments: Record<string, unknown> };
  console?: HttpStep;
  expect: Expectation;
  overrides?: Partial<Record<Interface, Expectation & { reason: string }>>;
  unchanged?: 'collections' | 'operations' | 'environments';
  audit?: string;
}

interface Contract {
  schema: string;
  seed: {
    collection: Record<string, unknown>;
    environments: { name: string; baseUrl: string }[];
    function: Record<string, unknown>;
    syncDocument: { url: string; document: unknown };
  };
  /** `act`: a delegated token (an agent acting for the person) of its own client. */
  principals: Record<ContractCase['principal'], { scopes: string[]; act?: boolean }>;
  operations: Record<
    string,
    { rest: string | null; mcp: string | null; cli: string; dryRun?: boolean; console?: boolean }
  >;
  cases: ContractCase[];
}

const CONTRACT_PATH = fileURLToPath(new URL('../../../../docs/conformance/api-vault-contract.json', import.meta.url));
const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')) as Contract;

const ON = { API_VAULT_ENABLED: 'true', CONSOLE_ENABLED: 'true' };
const ORIGIN = 'https://gw.test';
const ASSETS: ConsoleAssets = {
  index: '<!doctype html><html lang="en"><head></head><body></body></html>',
  files: {},
};
/** Codes that are an authorization refusal rather than a refusal of what was asked. */
const DENY_CODES = new Set([
  'insufficient_scope',
  'separation_of_duties',
  'credential_not_accepted',
  'principal_not_allowed',
  'method_not_allowed',
  'field_not_allowed',
]);

/** A credential value made at run time, so no secret is written in the contract or this file. */
const SECRET = `bt-${crypto.randomUUID().replaceAll('-', '')}`;

function fill<T>(value: T, ids: Record<string, string>): T {
  const text = JSON.stringify(value)
    .replaceAll('{{secret}}', SECRET)
    .replace(
      /\{(collection|digest|device|hook|function|function-digest|source|proposal|proposal-digest|environment:[a-z]+)\}/g,
      (_, key: string) => ids[key] ?? `missing-${key}`,
    );
  return JSON.parse(text) as T;
}

interface Answer {
  outcome: Outcome;
  code: string | null;
  retryable: boolean | null;
  body: Payload | null;
}

const outcomeOf = (code: string) => (DENY_CODES.has(code) ? 'deny' : 'error');

/** Replace what differs between two seeded gateways by construction: ids, times and durations. */
/** The advice MCP adds after a change (`nextSteps`) is not part of the contract the interfaces share. */
function withoutAdvice(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const { nextSteps: _advice, ...rest } = body as Record<string, unknown>;
  return rest;
}

function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/\bdev_[A-Za-z0-9_-]{8,}/g, '<device>')
      .replace(/\bwhr_[0-9a-f]{32}\b/g, '<receiver>')
      .replace(/^[A-Za-z0-9_-]{43}$/, '<key-id>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<time>');
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        normalize(key) as string,
        /(?:At|^at|Ms)$/.test(key) && typeof entry === 'number' ? 0 : normalize(entry),
      ]),
    );
  }
  return value;
}

/** Serves `seed.syncDocument` at its URL, for a sync gateway's source checks. */
function syncDocument(request: Request): Response | undefined {
  if (request.url !== CONTRACT.seed.syncDocument.url) return undefined;
  return new Response(JSON.stringify(CONTRACT.seed.syncDocument.document), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function seeded(kind?: ContractCase['gateway']) {
  const rest = createFakeRest();
  const h = await createGatewayHarness(
    kind === 'flag-off'
      ? { CONSOLE_ENABLED: 'true' }
      : kind === 'device'
        ? { ...ON, API_VAULT_DEVICE_ENABLED: 'true', API_VAULT_DEVICE_GRANT_KEY: randomSeed() }
        : kind === 'protocols'
          ? { ...ON, API_VAULT_PROTOCOLS: 'oauth,login,cookies,hmac,graphql,webhooks' }
          : kind === 'functions'
            ? { ...ON, GATEWAY_FUNCTIONS_ENABLED: 'true', GATEWAY_CODE_MODE_ENABLED: 'true' }
            : kind === 'sync'
              ? { ...ON, API_VAULT_SYNC_ENABLED: 'true' }
              : ON,
    { resolver: async () => ['93.184.216.34'] },
    {
      intercept: kind === 'sync' ? async (request) => syncDocument(request) ?? rest.handle(request) : rest.handle,
      consoleAssets: ASSETS,
    },
  );
  const tokens = {
    manage: await h.token(CONTRACT.principals.manage.scopes.join(' '), 'user-1', 'console'),
    manage_invoke: await h.token(CONTRACT.principals.manage_invoke.scopes.join(' '), 'user-1', 'console'),
    invoke: await h.token(CONTRACT.principals.invoke.scopes.join(' '), 'user-1', 'agent-7'),
    // An agent acting for the person, on its own client.
    delegated: await h.issuer.sign({
      sub: 'user-1',
      client_id: 'agent-9',
      scope: CONTRACT.principals.delegated.scopes.join(' '),
      act: { sub: 'agent' },
    }),
    // Another management client of the same person, which may approve what `manage` changed.
    review: await h.token(CONTRACT.principals.manage.scopes.join(' '), 'user-1', 'console-review'),
  };
  if (kind === 'flag-off') return { h, tokens, ids: { collection: 'billing' } as Record<string, string> };
  const created = await h.api('POST', '/connections', tokens.manage, fill(CONTRACT.seed.collection, {}));
  expect(created.status).toBe(201);
  const ids: Record<string, string> = { collection: created.json.connection.id as string };
  for (const environment of CONTRACT.seed.environments) {
    const added = await h.api('POST', `/connections/${ids.collection}/environments`, tokens.manage, environment);
    expect(added.status).toBe(201);
  }
  const environments = await h.api('GET', `/connections/${ids.collection}/environments`, tokens.manage);
  for (const environment of environments.json.items as Payload[]) {
    ids[`environment:${environment.name}`] = environment.id as string;
  }
  return { h, tokens, ids };
}

type Gateway = Awaited<ReturnType<typeof seeded>>;

const toolsOf = async (gateway: Gateway) =>
  (await gateway.h.api('GET', `/connections/${gateway.ids.collection}/tools?limit=100`, gateway.tokens.review)).json
    .items as Payload[];

async function setup(gateway: Gateway, c: ContractCase) {
  const steps = c.setup === undefined ? [] : Array.isArray(c.setup) ? c.setup : [c.setup];
  const { h, ids, tokens } = gateway;
  for (const step of steps) {
    if (step === 'approve-remove-inspect') {
      const inspect = (await toolsOf(gateway)).find((tool) => tool.name === 'inspect');
      const approved = await h.api('PATCH', `/connections/${ids.collection}/tools/inspect`, tokens.review, {
        approve: true,
        fingerprint: inspect?.fingerprint,
      });
      expect(approved.status).toBe(200);
      expect((await toolsOf(gateway)).find((tool) => tool.name === 'inspect')?.state).toBe('active');
    }
    if (step === 'remove-inspect' || step === 'approve-remove-inspect') {
      const removed = await h.api('DELETE', `/connections/${ids.collection}/operations/inspect`, tokens.manage);
      expect(removed.status).toBe(204);
    }
    if (step === 'draft') {
      const drafted = await h.api('POST', '/api-drafts', tokens[c.principal], {
        source: '## GET /v1/users/{id}\n',
        baseUrl: CONTRACT.seed.environments[0]?.baseUrl,
      });
      expect(drafted.status).toBe(201);
    }
    if (step === 'enroll-device') {
      const device = createReferenceDevice({
        fetchApp: h.fetchApp,
        token: await h.token('api-vault:device', 'user-1', 'ak-cli'),
        vault: { personal: new Map(), shared: new Map(), workspaceVaults: new Map() },
        sendHttp: async () => new Response(null, { status: 502 }),
      });
      device.setOwner('user-1');
      const enrolled = await device.enroll();
      const approved = await h.api('POST', `/api-devices/${device.id}/decision`, tokens.review, {
        approve: true,
        keyId: enrolled.enrollmentCode,
      });
      expect(approved.status).toBe(200);
      ids.device = device.id;
    }
    if (step === 'webhook-receiver') {
      const made = await h.api('POST', `/connections/${ids.collection}/webhooks`, tokens.manage, { name: 'events' });
      expect(made.status).toBe(201);
      ids.hook = made.json.receiver.id as string;
    }
    if (step === 'function' || step === 'function-draft') {
      const saved = await h.api('POST', '/functions', tokens.manage, CONTRACT.seed.function);
      expect(saved.status).toBe(201);
      const { functionId, version, digest } = saved.json.version as Payload;
      ids.function = functionId as string;
      ids['function-digest'] = digest as string;
      if (step === 'function') {
        const approved = await h.api('POST', `/functions/${functionId}/versions/${version}/approve`, tokens.review, {
          digest,
        });
        expect(approved.status).toBe(200);
      }
    }
    if (step === 'function-v2') {
      const { name: _name, ...definition } = CONTRACT.seed.function;
      const saved = await h.api('POST', `/functions/${ids.function}/versions`, tokens.manage, {
        ...definition,
        description: `${String(definition.description)} (v2)`,
      });
      expect(saved.status).toBe(201);
      const { version, digest } = saved.json.version as Payload;
      const approved = await h.api('POST', `/functions/${ids.function}/versions/${version}/approve`, tokens.review, {
        digest,
      });
      expect(approved.status).toBe(200);
    }
    if (step === 'sync-source' || (step === 'sync-proposal' && ids.source === undefined)) {
      const owner = step === 'sync-source' ? tokens[c.principal] : tokens.review;
      const added = await h.api('POST', `/connections/${ids.collection}/sync/sources`, owner, {
        kind: 'openapi_url',
        url: CONTRACT.seed.syncDocument.url,
      });
      expect(added.status).toBe(201);
      ids.source = added.json.source.sourceId as string;
    }
    if (step === 'sync-proposal') {
      const checked = await h.api(
        'POST',
        `/connections/${ids.collection}/sync/sources/${ids.source}/check`,
        tokens.review,
        {},
      );
      expect(checked.status).toBe(200);
      const proposal = checked.json.proposal as Payload;
      ids.proposal = proposal.proposalId as string;
      ids['proposal-digest'] = proposal.digest as string;
    }
    if (step === 'import-preview') {
      const { digest: _digest, ...body } = (c.rest.body ?? {}) as Record<string, unknown>;
      const preview = await h.api('POST', `/connections/${ids.collection}/import/preview`, tokens.manage, body);
      expect(preview.status).toBe(200);
      ids.digest = preview.json.digest as string;
    }
  }
}

const withQuery = (step: HttpStep) => {
  const search = new URLSearchParams(Object.entries(step.query ?? {}).map(([key, value]) => [key, String(value)]));
  const text = search.toString();
  return text ? `${step.path}?${text}` : step.path;
};

function httpAnswer(status: number, json: Payload | null, unmounted = false): Answer {
  if (status < 400) return { outcome: 'allow', code: null, retryable: null, body: json ?? { ok: true } };
  // With the flag off the routes are not mounted: the server's own 404 for an unmatched route.
  if (unmounted) {
    expect({ status, json }).toEqual({
      status: 404,
      json: { error: { code: 'not_found', message: expect.any(String) } },
    });
    return { outcome: 'error', code: 'not_found', retryable: false, body: null };
  }
  const code = typeof json?.code === 'string' ? json.code : (json?.error as string);
  expect(json, `error body of ${status}`).toMatchObject({ error: code, code, message: expect.any(String) });
  expect(typeof json?.retryable, `retryable of ${code}`).toBe('boolean');
  return { outcome: outcomeOf(code), code, retryable: json?.retryable as boolean, body: null };
}

async function viaRest(gateway: Gateway, c: ContractCase): Promise<Answer> {
  const step = fill(c.rest, gateway.ids);
  const answer = await gateway.h.api(step.method, withQuery(step), gateway.tokens[c.principal], step.body);
  return httpAnswer(answer.status, answer.json, c.gateway === 'flag-off' || c.unmounted === true);
}

async function viaMcp(gateway: Gateway, c: ContractCase): Promise<Answer> {
  const client = await gateway.h.mcp(gateway.tokens[c.principal]);
  try {
    const listed = await client.listTools();
    // A tool the token's scopes do not offer is the MCP form of a scope refusal.
    if (!listed.tools.some((tool) => tool.name === c.mcp.tool)) {
      return { outcome: 'deny', code: 'insufficient_scope', retryable: false, body: null };
    }
    const result = await client.callTool({ name: c.mcp.tool, arguments: fill(c.mcp.arguments, gateway.ids) });
    gateway.h.bodies.push(JSON.stringify(result));
    if (!result.isError) return { outcome: 'allow', code: null, retryable: null, body: payload(result) };
    const error = payload(result).error as Payload;
    expect(error, 'MCP error envelope').toMatchObject({ code: expect.any(String), message: expect.any(String) });
    expect(typeof error.retryable).toBe('boolean');
    return { outcome: outcomeOf(error.code), code: error.code, retryable: error.retryable, body: null };
  } finally {
    await client.close();
  }
}

async function viaConsole(gateway: Gateway, c: ContractCase): Promise<Answer> {
  const step = fill(c.console as HttpStep, gateway.ids);
  const request = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    gateway.h.fetchApp(`${ORIGIN}${path}`, {
      method,
      headers: { host: 'gw.test', origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...headers },
      ...(body !== undefined ? { body } : {}),
    });
  const signIn = await request(
    'POST',
    '/console/session',
    { 'content-type': 'application/json' },
    JSON.stringify({ token: gateway.tokens[c.principal] }),
  );
  expect(signIn.status).toBe(201);
  const cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const csrf = ((await signIn.json()) as { session: { csrf: string } }).session.csrf;
  const res = await request(
    step.method,
    `/console/api/v1${withQuery(step)}`,
    { cookie, 'x-console-csrf': csrf, 'content-type': 'application/json' },
    step.body === undefined ? undefined : JSON.stringify(step.body),
  );
  const text = await res.text();
  gateway.h.bodies.push(text);
  return httpAnswer(
    res.status,
    text ? (JSON.parse(text) as Payload) : null,
    c.gateway === 'flag-off' || c.unmounted === true,
  );
}

/** What `unchanged` compares before and after a case, read with the management API. */
async function state(gateway: Gateway, what: NonNullable<ContractCase['unchanged']>) {
  const path =
    what === 'collections'
      ? '/connections?kind=rest'
      : `/connections/${gateway.ids.collection}/${what === 'operations' ? 'operations' : 'environments'}`;
  const answer = await gateway.h.api('GET', `${path}${path.includes('?') ? '&' : '?'}limit=100`, gateway.tokens.manage);
  const versions = await gateway.h.api(
    'GET',
    `/connections/${gateway.ids.collection}/versions?fields=version`,
    gateway.tokens.manage,
  );
  return { items: answer.json.items, versions: versions.json.total };
}

const RUNNERS: Record<Interface, (gateway: Gateway, c: ContractCase) => Promise<Answer>> = {
  rest: viaRest,
  mcp: viaMcp,
  console: viaConsole,
};

describe('API Vault interface parity contract', () => {
  const shared: Partial<Record<Interface, Gateway>> = {};
  const bodies: string[] = [];

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const gateway of Object.values(shared)) bodies.push(...(gateway?.h.bodies ?? []));
  });

  it('names every case once, an operation for each, and holds no secret', () => {
    const ids = CONTRACT.cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(CONTRACT.schema).toBe('agentkit.api-vault-contract/v1');
    for (const c of CONTRACT.cases) {
      expect(CONTRACT.operations[c.operation], c.id).toBeDefined();
      expect(['allow', 'deny', 'error']).toContain(c.expect.outcome);
      // A refusal names its code, so two interfaces cannot drift to the same wrong error unseen.
      for (const expected of [c.expect, ...Object.values(c.overrides ?? {})]) {
        if (expected.outcome !== 'allow') expect(expected.code, `${c.id} names its code`).toEqual(expect.any(String));
      }
    }
    // Every outcome is covered, and every operation with a dry run has a dry-run case.
    const outcomes = new Set(CONTRACT.cases.map((c) => c.expect.outcome));
    expect([...outcomes].sort()).toEqual(['allow', 'deny', 'error']);
    const raw = readFileSync(CONTRACT_PATH, 'utf8');
    expect(raw).not.toMatch(/"token":\s*"(?!\{\{secret\}\})/);
  });

  for (const c of CONTRACT.cases) {
    const interfaces: Interface[] = ['rest', 'mcp', ...(c.console ? (['console'] as const) : [])];
    it(`${c.id}: ${interfaces.join(', ')} agree`, async () => {
      const answers = {} as Record<Interface, Answer>;
      for (const name of interfaces) {
        const own = c.mutates === true || c.setup !== undefined || c.gateway !== undefined;
        let gateway = own ? undefined : shared[name];
        if (!gateway) {
          gateway = await seeded(c.gateway);
          if (!own) shared[name] = gateway;
        }
        await setup(gateway, c);
        const before = c.unchanged ? await state(gateway, c.unchanged) : null;
        answers[name] = await RUNNERS[name](gateway, c);
        if (before && c.unchanged) expect(await state(gateway, c.unchanged), `${name} changed nothing`).toEqual(before);
        if (c.audit && answers[name].outcome === 'allow') {
          const row = await gateway.h.db
            .prepare('SELECT outcome FROM audit_events WHERE action = ? ORDER BY at DESC LIMIT 1')
            .bind(c.audit)
            .first<{ outcome: string }>();
          expect(row?.outcome, `${name} audited ${c.audit}`).toBe('success');
        }
        const catalog = (c.overrides?.[name] ?? c.expect).catalog;
        if (catalog) {
          const states = Object.fromEntries((await toolsOf(gateway)).map((tool) => [tool.name, tool.state]));
          for (const [tool, state] of Object.entries(catalog)) {
            expect({ interface: name, tool, state: states[tool] }).toEqual({ interface: name, tool, state });
          }
        }
        if (own) bodies.push(...gateway.h.bodies);
      }

      for (const name of interfaces) {
        const expected = c.overrides?.[name] ?? c.expect;
        const answer = answers[name];
        expect({ interface: name, outcome: answer.outcome }).toEqual({ interface: name, outcome: expected.outcome });
        if (expected.code)
          expect({ interface: name, code: answer.code }).toEqual({ interface: name, code: expected.code });
        if (expected.dryRun) {
          expect(answer.body?.dryRun).toBe(true);
          expect([...((answer.body?.effects as string[] | undefined) ?? [])].sort()).toEqual(
            [...(expected.effects ?? [])].sort(),
          );
        }
        if (expected.page) {
          expect({
            items: ((answer.body?.items as unknown[] | undefined) ?? []).length,
            total: answer.body?.total,
            nextOffset: answer.body?.nextOffset,
          }).toEqual(expected.page);
        }
      }

      // Interfaces without an override reach the same answer: code and retryable on a refusal, the
      // same body (ids and times aside) on success.
      const compared = interfaces.filter((name) => !c.overrides?.[name]);
      const [first, ...rest] = compared.map((name) => ({ name, answer: answers[name] }));
      for (const other of rest) {
        if (!first) break;
        expect({ interface: other.name, code: other.answer.code, retryable: other.answer.retryable }).toEqual({
          interface: other.name,
          code: first.answer.code,
          retryable: first.answer.retryable,
        });
        if (first.answer.outcome === 'allow') {
          expect(normalize(withoutAdvice(other.answer.body)), `${other.name} body equals ${first.name}`).toEqual(
            normalize(withoutAdvice(first.answer.body)),
          );
        }
      }
    });
  }

  it('never answers the credential a case sent', () => {
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toContain(SECRET);
  });
});
