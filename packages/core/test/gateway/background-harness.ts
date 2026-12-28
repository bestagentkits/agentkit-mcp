import { expect } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import {
  createGatewayModule,
  type GatewayModuleOptions,
  UNBOUNDED_RUN_BUDGET,
} from '../../src/modules/gateway/index.js';
import type { ModuleServices } from '../../src/modules/module.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { createGatewayHarness, defaultTools, KEYRING, payload, stubResolver } from './gateway-harness.js';

export const MANAGE = 'mcp:manage';
export const AGENT = 'mcp:discover mcp:invoke';
export const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export interface Gate {
  wait: Promise<void> | null;
  open: () => void;
  /** The number of the call that closes it, counted from the first. */
  at?: number;
}

/**
 * A database whose next statement matching `next.sql`, alone or in a batch, runs and then loses its answer;
 * `next.times` of them when more than one. With `next.early` it never gets to run.
 */
export function losingDatabase() {
  const next: { sql: RegExp | null; times?: number; early?: boolean } = { sql: null };
  const wrap = (db: SqlDatabase): SqlDatabase => {
    type Wrapped = SqlStatement & { inner: SqlStatement; sql: string };
    const lose = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
      if (!next.sql?.test(sql)) return run();
      if (!next.early) await run();
      next.times = (next.times ?? 1) - 1;
      if (next.times <= 0) {
        next.sql = null;
        delete next.times;
      }
      throw new Error('D1 connection lost');
    };
    const statement = (sql: string, inner: SqlStatement): Wrapped => ({
      inner,
      sql,
      bind: (...values) => statement(sql, inner.bind(...values)),
      first: async <T>() => lose(sql, () => inner.first<T>()),
      all: async <T>() => lose(sql, () => inner.all<T>()),
      run: async () => lose(sql, () => inner.run()),
    });
    return {
      prepare: (sql) => statement(sql, db.prepare(sql)),
      batch: async (statements) => {
        const wrapped = statements as Wrapped[];
        return lose(wrapped.map(({ sql }) => sql).join(';\n'), () => db.batch(wrapped.map(({ inner }) => inner)));
      },
    };
  };
  return { next, wrap };
}

/** A database that lets `next.run` happen before the next statement matching `next.sql`, alone or in a batch. */
export function interruptedDatabase() {
  const next: { sql: RegExp | null; run: () => Promise<unknown> } = { sql: null, run: async () => undefined };
  const wrap = (db: SqlDatabase): SqlDatabase => {
    type Wrapped = SqlStatement & { inner: SqlStatement; sql: string };
    const before = async (sql: string) => {
      if (!next.sql?.test(sql)) return;
      next.sql = null;
      await next.run();
    };
    const statement = (sql: string, inner: SqlStatement): Wrapped => ({
      inner,
      sql,
      bind: (...values) => statement(sql, inner.bind(...values)),
      first: async <T>() => before(sql).then(() => inner.first<T>()),
      all: async <T>() => before(sql).then(() => inner.all<T>()),
      run: async () => before(sql).then(() => inner.run()),
    });
    return {
      prepare: (sql) => statement(sql, db.prepare(sql)),
      batch: async (statements) => {
        const wrapped = statements as Wrapped[];
        await before(wrapped.map(({ sql }) => sql).join(';\n'));
        return db.batch(wrapped.map(({ inner }) => inner));
      },
    };
  };
  return { next, wrap };
}

export const INVOCATION = '00000000-0000-4000-8000-000000000288';

/** A place that hears of every call and runs none. */
export function idlePlace(
  starts: string[] = [],
): NonNullable<Exclude<GatewayModuleOptions['callBackground'], 'in-process'>> {
  return {
    start: async (jobId) => void starts.push(jobId),
    watch: async (_id, { waitMs, seen }) => {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      return { ended: false, seen };
    },
    cancel: async () => undefined,
  };
}

/** A gateway that keeps long calls going in its process; `gate.wait` holds the upstream's answers. */
export async function setup(
  env: Record<string, string> = {},
  options: GatewayModuleOptions = {},
  extra: Parameters<typeof createGatewayHarness>[2] = {},
  approval = false,
) {
  const clock = { at: Date.now() };
  const sent: Request[] = [];
  const gate: Gate = { wait: null, open: () => undefined };
  const work: Promise<unknown>[] = [];
  const intercept = async (request: Request): Promise<Response | undefined> => {
    if (request.method === 'POST' && (await request.clone().text()).includes('"method":"tools/call"')) {
      sent.push(request);
      if (sent.length === gate.at) hold();
      await gate.wait;
    }
    return extra.intercept?.(request);
  };
  const h = await createGatewayHarness(
    { UPSTREAM_REQUIRE_TOOL_APPROVAL: 'false', ...env },
    {
      now: () => clock.at,
      approvalWaitMs: 0,
      callBackground: 'in-process',
      callBackgroundWaitMs: 50,
      background: (promise) => void work.push(promise),
      ...options,
    },
    {
      ...extra,
      intercept,
    },
  );
  const outbound = async (input: string | URL | Request, init?: RequestInit) =>
    (await intercept(new Request(input, init))) ?? h.upstream.fetch(input, init);
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'echo', description: 'A read tool', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  ];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  // Tools that write need approval unless a rule allows them.
  for (const tool of approval ? [] : ['hop_meta', 'hang', 'progress']) {
    const rule = { level: 'tool', target: `${connectionId}/${tool}`, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', manager, rule)).status).toBe(201);
  }
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  type Client = typeof agent;
  const callRaw = (tool = 'hop_meta', more: Record<string, unknown> = {}, client: Client = agent) =>
    client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: { text: 'go' }, ...more },
    });
  const call = async (...args: Parameters<typeof callRaw>) => payload(await callRaw(...args));
  const resultRaw = (callId: string, more: Record<string, unknown> = {}, client: Client = agent) =>
    client.callTool({ name: 'mcp_get_call_result', arguments: { callId, ...more } });
  /** Mark every tool as one that answered before, quickly. */
  const answeredBefore = () => h.db.prepare('UPDATE catalog_tools SET last_used_at = ?').bind(clock.at).run();
  /** One attempt of the job, as the runtime that was handed it runs it. */
  const runJob = (jobId: string, attempt?: { takeover?: boolean }) =>
    createGatewayModule({ fetch: outbound, resolver: stubResolver, now: () => clock.at }).runJob(
      services(),
      jobId,
      attempt,
    );
  /** The runtime of the attempt that waits is gone: later calls pass, its own never gets an answer. */
  const abandon = () => {
    gate.wait = null;
  };
  /** The first scheduled run of a process that started after another one died. */
  const restart = async () => {
    const taken: Promise<unknown>[] = [];
    const background = (promise: Promise<unknown>) => void taken.push(promise);
    const now = () => clock.at;
    const fresh = createGatewayModule({
      fetch: outbound,
      resolver: stubResolver,
      now,
      callBackground: 'in-process',
      background,
    });
    const run = await fresh.runScheduled(services(), { runBudget: UNBOUNDED_RUN_BUDGET });
    expect(run.failed).toEqual([]);
    await Promise.all(taken);
  };
  const services = (): ModuleServices => ({
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        AUTH_MODE: 'required',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        UPSTREAM_REQUIRE_TOOL_APPROVAL: 'false',
        ...env,
      },
      { version: '0.0.0-test' },
    ),
    db: extra.wrapDb?.(h.db) ?? h.db,
    audit: sqlAuditSink(h.db),
    authenticate: async () => new Response(null, { status: 401 }),
  });
  const hold = () => {
    gate.wait = new Promise<void>((resolve) => (gate.open = resolve));
  };
  /** Let the upstream answer and wait until the background is done. */
  const release = async () => {
    gate.open();
    gate.wait = null;
    await Promise.all(work);
  };
  return {
    ...h,
    clock,
    sent,
    manager,
    connectionId,
    agent,
    callRaw,
    call,
    resultRaw,
    answeredBefore,
    hold,
    release,
    runJob,
    gate,
    abandon,
    restart,
    work,
  };
}

export const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text;
