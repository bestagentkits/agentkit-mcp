import type { Client } from '@modelcontextprotocol/client';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { connectClient, createTestApp } from '../helpers.js';
import { API_KEY, API_KEY_HEADER, createFakeUpstream, UPSTREAM_URL } from '../upstream/fake-upstream.js';

export const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
export const CREDENTIAL = { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

export type ToolDef = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: typeof OBJECT;
  annotations?: Record<string, unknown>;
};

export const defaultTools = (): ToolDef[] => [
  { name: 'echo', description: 'Echo text back', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  { name: 'fails', description: 'A tool with unknown risk', inputSchema: OBJECT },
  {
    name: 'search_pull_requests',
    description: 'Search pull requests by text',
    inputSchema: OBJECT,
    annotations: { readOnlyHint: true },
  },
];

/** Stub DNS: `rebind.test` resolves to the metadata address, everything else to a public one. */
export const stubResolver = async (host: string) => (host === 'rebind.test' ? ['169.254.169.254'] : ['93.184.216.34']);

/** A gateway app with the module enabled, a SQLite store and an in-process upstream. */
export async function createGatewayHarness(
  extraEnv: Record<string, string> = {},
  moduleOptions: GatewayModuleOptions = {},
) {
  const tools = { current: defaultTools() };
  const db = openNodeSqlite();
  const upstream = createFakeUpstream({ requiredKey: API_KEY, tools: () => tools.current });
  const module = createGatewayModule({ fetch: upstream.fetch, resolver: stubResolver, ...moduleOptions });
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, ...extraEnv },
    { db, modules: [module] },
  );
  const token = (scope: string, sub = 'user-1', clientId = 'client-1') =>
    issuer.sign({ scope, sub, client_id: clientId });
  const bodies: string[] = [];

  async function api(method: string, path: string, bearer?: string, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
  }

  async function addConnection(bearer: string, name = 'upstream', url = UPSTREAM_URL) {
    return api('POST', '/connections', bearer, { name, url, credential: CREDENTIAL });
  }

  async function mcp(bearer?: string): Promise<Client> {
    return connectClient(fetchApp, bearer);
  }

  return { db, tools, upstream, token, api, addConnection, mcp, bodies, fetchApp };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary tool payloads.
export type Payload = Record<string, any>;

/** structuredContent of a tool result, or the parsed text of an error result. */
export function payload(result: unknown): Payload {
  const r = result as { structuredContent?: Payload; content?: { type: string; text?: string }[] };
  if (r.structuredContent) return r.structuredContent;
  const text = r.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** Audit rows of one action in order, with `detail` parsed. */
export async function auditRows(h: Harness, action: string) {
  const { results } = await h.db
    .prepare('SELECT outcome, target, detail FROM audit_events WHERE action = ? ORDER BY at, rowid')
    .bind(action)
    .all<{ outcome: string; target: string | null; detail: string | null }>();
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail ?? '{}') as Payload }));
}

/** The `n` column of a `SELECT COUNT(*) AS n ...` query. */
export async function countRows(h: Harness, sql: string, ...values: string[]): Promise<number | undefined> {
  return (
    await h.db
      .prepare(sql)
      .bind(...values)
      .first<{ n: number }>()
  )?.n;
}
