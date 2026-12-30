import type { Client } from '@modelcontextprotocol/client';
import type { GatewayAppDeps } from '../../src/http-app.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import type { GatewayModule } from '../../src/modules/module.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../../src/store/sql.js';
import { connectClient, createTestApp } from '../helpers.js';
import {
  API_KEY,
  API_KEY_HEADER,
  createFakeUpstream,
  type FakeUpstreamOptions,
  UPSTREAM_URL,
} from '../upstream/fake-upstream.js';

export const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

/** The console client the subscription decisions are pinned to in tests. */
export const CONSOLE_CLIENT_ID = 'console';

/**
 * The environment that turns subscriptions on: the flag and the pinned decider client it needs
 * (`CONSOLE_OAUTH_CLIENT_ID`, which needs the console and its keyring).
 */
export const SUBSCRIPTIONS_ON = {
  SUBSCRIPTIONS_ENABLED: 'true',
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: CONSOLE_CLIENT_ID,
  DATA_ENCRYPTION_KEYS: KEYRING,
} as const;
export const CREDENTIAL = { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

export type ToolDef = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: typeof OBJECT;
  annotations?: Record<string, unknown>;
  /** Upstream tool `_meta`, such as an MCP Apps `ui` object. */
  _meta?: Record<string, unknown>;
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

/**
 * Workers Free allows 50 external subrequests per invocation: every fetch, including each
 * DNS-over-HTTPS lookup. D1 queries count separately, against D1's own limit of 50 queries per
 * invocation on Free (and the 1,000 internal-service subrequests); a `batch()` is one D1 query.
 */
export const FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION = 50;
export const FREE_D1_QUERIES_PER_INVOCATION = 50;
/**
 * Counts every D1 call (`run`, `all`, `first`, `batch`) made through the wrapped database as
 * `calls`, and every statement as `executed`, each statement of a batch on its own. `batches` keeps
 * the SQL of each batch, so a test can tell which batch a statement count came from.
 */
export function countingDatabase(inner: SqlDatabase) {
  const counter = { calls: 0, executed: 0, statements: [] as string[], batches: [] as string[][] };
  type Counted = SqlStatement & { inner: SqlStatement; sql: string };
  const wrap = (sql: string, statement: SqlStatement): Counted => ({
    inner: statement,
    sql,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    first: () => {
      counter.calls += 1;
      counter.executed += 1;
      return statement.first();
    },
    all: () => {
      counter.calls += 1;
      counter.executed += 1;
      return statement.all();
    },
    run: () => {
      counter.calls += 1;
      counter.executed += 1;
      return statement.run();
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      counter.statements.push(normalized);
      return wrap(normalized, inner.prepare(sql));
    },
    batch: (statements) => {
      const counted = statements as Counted[];
      counter.calls += 1;
      counter.executed += counted.length;
      counter.batches.push(counted.map((statement) => statement.sql));
      return inner.batch(counted.map((statement) => statement.inner));
    },
  };
  return { db, counter };
}

/** One D1 call: its SQL, bound values and how many rows it returned. */
export interface Query {
  sql: string;
  values: SqlValue[];
  rows: number;
}

/**
 * A database that records every D1 call (`run`, `all`, `first`, `batch`, as Workers Free counts
 * them) with its bound values and returned rows, so a test can replay each query's plan.
 */
export function recordingDatabase(inner: SqlDatabase) {
  const log: Query[] = [];
  type Recorded = SqlStatement & { inner: SqlStatement };
  const wrap = (sql: string, statement: SqlStatement, values: SqlValue[]): Recorded => ({
    inner: statement,
    bind: (...bound) => wrap(sql, statement.bind(...bound), bound),
    first: async <T>() => {
      const row = await statement.first<T>();
      log.push({ sql, values, rows: row ? 1 : 0 });
      return row;
    },
    all: async <T>() => {
      const result = await statement.all<T>();
      log.push({ sql, values, rows: result.results.length });
      return result;
    },
    run: async () => {
      const result = await statement.run();
      log.push({ sql, values, rows: 0 });
      return result;
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(sql, inner.prepare(sql), []),
    batch: (statements) => {
      log.push({ sql: 'batch', values: [], rows: 0 });
      return inner.batch(statements.map((statement) => (statement as Recorded).inner));
    },
  };
  return { db, log };
}

/** Stub DNS: `rebind.test` resolves to the metadata address, everything else to a public one. */
export const stubResolver = async (host: string) => (host === 'rebind.test' ? ['169.254.169.254'] : ['93.184.216.34']);

/**
 * A clock stopped at the current time. Rate limit windows are aligned to the Unix epoch, so a test
 * that expects a limit to be reached passes this as the module's `now`: on the running clock, a
 * window could end between its calls and the expected refusal would not come.
 */
export function stoppedClock(): () => number {
  const at = Date.now();
  return () => at;
}

/** A gateway app with the module enabled, a SQLite store and an in-process upstream. */
export async function createGatewayHarness(
  extraEnv: Record<string, string> = {},
  moduleOptions: GatewayModuleOptions = {},
  // Fake-upstream options plus the app dependencies a test may inject (the OTLP export fetch).
  // `wrapDb` wraps the database the app uses (the harness's `db` stays the raw one). `intercept`
  // answers outbound requests it recognizes (for example a fake IdP's JWKS) before the upstream.
  // `extraModules` are served next to the gateway (MODULES must name them), and mounted before it as
  // in the registry: the gateway answers every other path under `/api/v1`.
  extra: Omit<FakeUpstreamOptions, 'requiredKey' | 'tools'> &
    Pick<
      GatewayAppDeps,
      | 'otlpFetch'
      | 'listen'
      | 'artifactStorage'
      | 'skillxClient'
      | 'traceStore'
      | 'consoleAssets'
      | 'consoleNow'
      | 'consoleFetch'
      | 'signinFetch'
      | 'trackWork'
    > & {
      wrapDb?: (db: SqlDatabase) => SqlDatabase;
      intercept?: (request: Request) => Response | undefined | Promise<Response | undefined>;
      extraModules?: GatewayModule[];
      wrapVerifier?: Parameters<typeof createTestApp>[1] extends infer D
        ? D extends { wrapVerifier?: infer W }
          ? W
          : never
        : never;
    } = {},
) {
  const {
    otlpFetch,
    wrapDb,
    listen,
    intercept,
    artifactStorage,
    skillxClient,
    traceStore,
    consoleAssets,
    consoleNow,
    consoleFetch,
    signinFetch,
    trackWork,
    wrapVerifier,
    extraModules = [],
    ...upstreamOptions
  } = extra;
  const appDeps: Pick<
    GatewayAppDeps,
    | 'otlpFetch'
    | 'listen'
    | 'artifactStorage'
    | 'skillxClient'
    | 'traceStore'
    | 'consoleAssets'
    | 'consoleNow'
    | 'consoleFetch'
    | 'signinFetch'
    | 'trackWork'
  > = {
    ...(trackWork ? { trackWork } : {}),
    ...(consoleAssets ? { consoleAssets } : {}),
    ...(consoleNow ? { consoleNow } : {}),
    ...(consoleFetch ? { consoleFetch } : {}),
    ...(signinFetch ? { signinFetch } : {}),
    ...(skillxClient ? { skillxClient } : {}),
    ...(otlpFetch ? { otlpFetch } : {}),
    ...(listen ? { listen } : {}),
    ...(artifactStorage ? { artifactStorage } : {}),
    ...(traceStore ? { traceStore } : {}),
  };
  const tools = { current: defaultTools() };
  const db = openNodeSqlite();
  const upstream = createFakeUpstream({ ...upstreamOptions, requiredKey: API_KEY, tools: () => tools.current });
  const outbound = intercept
    ? async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const answer = await intercept(new Request(input, init));
        return answer ?? upstream.fetch(input, init);
      }
    : upstream.fetch;
  // A full rate limit refuses at once unless a test asks for the wait, so no test hangs on the clock.
  const module = createGatewayModule({ fetch: outbound, resolver: stubResolver, callWaitMs: 0, ...moduleOptions });
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, ...extraEnv },
    {
      db: wrapDb ? wrapDb(db) : db,
      modules: [...extraModules, module],
      ...appDeps,
      ...(wrapVerifier ? { wrapVerifier } : {}),
    },
  );
  const token = (scope: string, sub = 'user-1', clientId = 'client-1', claims: Record<string, string> = {}) =>
    issuer.sign({ scope, sub, client_id: clientId, ...claims });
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

  return { db, tools, upstream, issuer, token, api, addConnection, mcp, bodies, fetchApp };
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
/**
 * Leave the waiting approvals to the agent: without the sealed call the gateway cannot send it once
 * approved (ADR 0053), as for a call too large to show, so the agent's repeat uses the approval.
 */
export async function onlyAgentSends(h: Pick<Harness, 'db'>) {
  await h.db.prepare("UPDATE approvals SET call_sealed = NULL WHERE status = 'pending'").run();
}

export async function countRows(h: Harness, sql: string, ...values: string[]): Promise<number | undefined> {
  return (
    await h.db
      .prepare(sql)
      .bind(...values)
      .first<{ n: number }>()
  )?.n;
}

/**
 * An upstream that numbers each stream's events from 1, as the spec allows: the SDK's standalone
 * stream GET gets event `1` and stays open until the request ends. `sent()` resolves once such an
 * event was queued after the last `reset()`, so a test can answer another request on its own stream
 * with event `1` only after the standalone stream's.
 */
export function standaloneEventOne() {
  let queued = () => {};
  let sent = Promise.resolve();
  const reset = () => {
    sent = new Promise<void>((resolve) => {
      queued = resolve;
    });
  };
  const answer = (request: Request): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 1\ndata: \n\n'));
          queued();
          request.signal.addEventListener('abort', () => controller.error(request.signal.reason), { once: true });
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  return { answer, reset, sent: () => sent };
}
