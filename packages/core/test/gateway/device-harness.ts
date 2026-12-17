import { AsyncLocalStorage } from 'node:async_hooks';
import { vi } from 'vitest';
import { setDeviceTimingForTests } from '../../src/apivault/device/device-model.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { b64url, createReferenceDevice, type LocalVault } from '../apivault/reference-device.js';
import {
  ALT_REST_HOST,
  CANARY,
  canaryForms,
  createFakeRest,
  EVIL_HOST,
  REST_BASE_URL,
  REST_HOST,
} from '../upstream/fake-rest.js';
import { createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * A gateway with the API Vault device route on, one REST connection, and an in-process reference
 * device (ADR 0041). The device has its own "AK Vault" holding the canary secret; the gateway holds
 * no credential for the connection at all. Every request the gateway itself makes to the REST hosts
 * is counted (`gatewaySends`): the device route never falls back to the cloud, so it stays 0.
 * Queries are counted per side (`queries.call`, `queries.device`) through an async context.
 */

export const MANAGE = 'mcp:manage';
export const AGENT = 'mcp:discover mcp:invoke';
export const DEVICE_SCOPE = 'api-vault:device';

export const DEVICE_OPERATIONS = [
  {
    name: 'get_user',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  {
    name: 'create_item',
    method: 'POST',
    path: '/items',
    body: { required: true, schema: { type: 'object', properties: { label: { type: 'string' } } } },
    risk: 'write',
  },
  { name: 'echo_secret', method: 'GET', path: '/echo', risk: 'read' },
  { name: 'error_echo', method: 'GET', path: '/error', risk: 'read' },
  {
    name: 'quick_user',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
    timeoutMs: 1000,
  },
];

/** A synthetic grant-signing seed, made at runtime. */
export const randomSeed = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export function deviceEnv(extra: Record<string, string> = {}) {
  return {
    API_VAULT_ENABLED: 'true',
    API_VAULT_DEVICE_ENABLED: 'true',
    API_VAULT_DEVICE_GRANT_KEY: randomSeed(),
    ...extra,
  };
}

type Side = 'call' | 'device' | 'other';
type DeviceOverrides = Partial<Parameters<typeof createReferenceDevice>[0]>;

export async function setupDevice(
  settings: {
    vars?: Record<string, string>;
    operations?: unknown[];
    moduleOptions?: GatewayModuleOptions;
    /** App dependencies passed through to the harness: the OTLP export fetch and the trace store. */
    app?: Pick<NonNullable<Parameters<typeof createGatewayHarness>[2]>, 'otlpFetch' | 'traceStore'>;
  } = {},
) {
  const vars = settings.vars ?? deviceEnv();
  const restoreTiming = setDeviceTimingForTests({
    claimMs: 900,
    startMs: 700,
    slackMs: 300,
    pollIntervalMs: 40,
    minPollIntervalMs: 40,
  });
  const rest = createFakeRest();
  const counts = { gatewaySends: 0, deviceSends: 0 };
  const side = new AsyncLocalStorage<Side>();
  const queries = { call: 0, device: 0, other: 0 };
  const statements: Record<Side, string[]> = { call: [], device: [], other: [] };
  const count = (sql: string) => {
    const at = side.getStore() ?? 'other';
    queries[at] += 1;
    statements[at].push(sql.replace(/\s+/g, ' ').trim().slice(0, 80));
  };
  type Wrapped = SqlStatement & { inner: SqlStatement };
  const wrapDb = (inner: SqlDatabase): SqlDatabase => {
    const wrap = (sql: string, statement: SqlStatement): Wrapped => ({
      inner: statement,
      bind: (...values) => wrap(sql, statement.bind(...values)),
      first: () => {
        count(sql);
        return statement.first();
      },
      all: () => {
        count(sql);
        return statement.all();
      },
      run: () => {
        count(sql);
        return statement.run();
      },
    });
    return {
      prepare: (sql) => wrap(sql, inner.prepare(sql)),
      batch: (list) => {
        for (const entry of list) count(`batch: ${(entry as Wrapped).inner ? 'stmt' : 'raw'}`);
        return inner.batch(list.map((entry) => (entry as Wrapped).inner ?? entry));
      },
    };
  };
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const intercept = async (request: Request) => {
    const host = new URL(request.url).hostname;
    if ([REST_HOST, ALT_REST_HOST, EVIL_HOST].includes(host)) counts.gatewaySends += 1;
    return rest.handle(request);
  };
  const h = await createGatewayHarness(
    vars,
    { resolver: async () => ['93.184.216.34'], ...settings.moduleOptions },
    { intercept, wrapDb, ...settings.app },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agentToken = await h.token(AGENT, 'user-1', 'agent-7');
  const deviceToken = await h.token(DEVICE_SCOPE, 'user-1', 'ak-cli');
  const agent = await h.mcp(agentToken);
  const results: string[] = [];

  const vault: LocalVault = {
    personal: new Map([['billing/token', CANARY]]),
    shared: new Map(),
    workspaceVaults: new Map(),
  };
  /** The device's own network: the fake REST API, counted. */
  const sendHttp = async (request: Request) => {
    counts.deviceSends += 1;
    return (await rest.handle(request)) ?? new Response('unknown host', { status: 502 });
  };
  const makeDevice = (overrides: DeviceOverrides = {}) => {
    const device = createReferenceDevice({
      fetchApp: (input, init) => side.run('device', () => h.fetchApp(input, init)),
      token: deviceToken,
      vault,
      sendHttp,
      ...overrides,
    });
    device.setOwner('user-1');
    return device;
  };

  const approveAll = async (connectionId: string) => {
    const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, reviewer)).json
      .items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
      if (approved.status !== 200) throw new Error(`approve failed ${approved.status}`);
    }
  };

  const created = await h.api('POST', '/connections', manager, {
    kind: 'rest',
    name: 'billing',
    environment: { baseUrl: REST_BASE_URL },
    credential: { type: 'none' },
    operations: settings.operations ?? DEVICE_OPERATIONS,
  });
  if (created.status !== 201) throw new Error(`create failed ${created.status} ${JSON.stringify(created.json)}`);
  const connectionId = created.json.connection.id as string;
  await approveAll(connectionId);

  /** Enroll, approve (from the console) and bring a device online. */
  const enrollDevice = async (overrides: DeviceOverrides = {}) => {
    const device = makeDevice(overrides);
    const enrolled = await device.enroll();
    const decided = await h.api('POST', `/api-devices/${device.id}/decision`, manager, {
      approve: true,
      keyId: enrolled.enrollmentCode,
    });
    if (decided.status !== 200) {
      throw new Error(`approve device failed ${decided.status} ${JSON.stringify(decided.json)}`);
    }
    await device.poll(0);
    return device;
  };

  const route = (body: Record<string, unknown>) => h.api('PUT', `/connections/${connectionId}/route`, manager, body);
  const personalRoute = (deviceId: string) =>
    route({
      runtime: 'device',
      deviceId,
      secretScope: 'personal',
      environments: { default: { secretRef: 'akvault://billing/token', credential: { type: 'bearer' } } },
    });

  const call = (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    side.run('call', async () => {
      const result = (await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'billing', tool, arguments: args, ...extra },
      })) as { isError?: boolean; structuredContent?: Payload; content?: { type: string; text?: string }[] };
      results.push(JSON.stringify(result));
      return result;
    });

  const auditText = async () => {
    const events = await h.db.prepare('SELECT action, target, detail FROM audit_events').all();
    const payloads = await h.db.prepare('SELECT payload FROM audit_payloads').all();
    return JSON.stringify([events.results, payloads.results]);
  };
  /** Every row of every table, as text. */
  const databaseText = async () => {
    const tables = await h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const out: unknown[] = [];
    for (const { name } of tables.results) out.push((await h.db.prepare(`SELECT * FROM "${name}"`).all()).results);
    return JSON.stringify(out);
  };
  /** Every place the gateway keeps or shows anything: answers, results, audit, every table, logs. */
  const haystacks = async () => [...h.bodies, ...results, await auditText(), await databaseText(), ...logs];

  return {
    ...h,
    rest,
    counts,
    queries,
    statements,
    side,
    manager,
    reviewer,
    agentToken,
    agent,
    deviceToken,
    vault,
    connectionId,
    approveAll,
    makeDevice,
    enrollDevice,
    route,
    personalRoute,
    call,
    payload,
    logs,
    haystacks,
    canaryForms,
    restoreTiming,
  };
}

export type DeviceHarness = Awaited<ReturnType<typeof setupDevice>>;

/** The error envelope of a failed tool result. */
export function errorOf(result: { content?: { type: string; text?: string }[] }): Payload {
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return (JSON.parse(text) as { error?: Payload }).error ?? {};
}
