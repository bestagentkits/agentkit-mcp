import type { RunRequest, RunState, SwarmRuntime } from '@agentkit-mcp/swarm';
import { swarmError } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, type ScriptStep } from '@agentkit-mcp/swarm/testing';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import type { SwarmResult } from '../../src/swarm/failure.js';
import { createSwarmService, type RunView, type SwarmService } from '../../src/swarm/service.js';
import { StartInput } from '../../src/swarm/terms.js';

export const T0 = Date.parse('2026-12-20T10:00:00Z');
export const CONSOLE = 'console';
/** Settings that turn Swarm on; the key only has to be long enough. */
export const SWARM_ON = {
  SWARM_ENABLED: 'true',
  SWARM_RUNTIME_KEY: 'k'.repeat(32),
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: CONSOLE,
};
export const FINISH: ScriptStep[] = [
  { do: 'model', worstMicros: 50_000, actualMicros: 30_000 },
  { do: 'finish', summary: 'Three sources agree.' },
];

export const agent = (overrides: Partial<Principal> = {}): Principal => ({
  subject: 'user-1',
  clientId: 'agent-client',
  grantId: 'grant-1',
  scopes: ['swarm:read', 'swarm:run'],
  expiresAt: 0,
  kind: 'user',
  ...overrides,
});
export const owner = (overrides: Partial<Principal> = {}): Principal =>
  agent({ clientId: CONSOLE, grantId: 'console-session', scopes: ['swarm:read', 'swarm:manage'], ...overrides });

export const task = (idempotencyKey = 'key-1', overrides: Record<string, unknown> = {}) =>
  StartInput.parse({ idempotencyKey, goal: 'Compare three sources', ...overrides });

/** A runtime that can be unreachable, before or after it did what it was asked. */
export function flaky(inner: SwarmRuntime) {
  const state = {
    down: null as 'before' | 'after' | null,
    submitted: [] as RunRequest[],
    endsAs: null as RunState | null,
  };
  const lost = () => ({ ok: false as const, error: swarmError('runtime_unavailable', 'No answer') });
  const through = async <T>(call: () => Promise<T>) => {
    if (state.down === 'before') return lost();
    const answer = await call();
    return state.down === 'after' ? lost() : answer;
  };
  const runtime: SwarmRuntime = {
    submit: (request) => {
      state.submitted.push(request);
      return through(() => inner.submit(request));
    },
    inspect: (access, runId) =>
      through(async () => {
        const answer = await inner.inspect(access, runId);
        return answer.ok && state.endsAs && answer.run.state === 'failed'
          ? { ...answer, run: { ...answer.run, state: state.endsAs } }
          : answer;
      }),
    events: (access, runId, page) => through(() => inner.events(access, runId, page)),
    command: (access, runId, command) => through(() => inner.command(access, runId, command)),
  };
  return { runtime, state };
}

/** A database whose connection dies at one chosen statement, before or after it took effect. */
export function crashing(inner: SqlDatabase) {
  const state = { left: Number.POSITIVE_INFINITY, applied: false, crashed: false };
  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    state.left -= 1;
    if (state.left !== 0) return run();
    state.crashed = true;
    if (state.applied) await run();
    throw new Error('The process died here');
  };
  type Wrapped = SqlStatement & { inner: SqlStatement };
  const wrap = (statement: SqlStatement): Wrapped => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: <T>() => guarded(() => statement.first<T>()),
    all: <T>() => guarded(() => statement.all<T>()),
    run: () => guarded(() => statement.run()),
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(inner.prepare(sql)),
    batch: (statements) => guarded(() => inner.batch(statements.map((statement) => (statement as Wrapped).inner))),
  };
  return { db, state };
}

/** Runs `hook` once, right before the first statement that matches: another caller, or a crash. */
export function interrupting(inner: SqlDatabase, matches: (sql: string) => boolean, hook: () => Promise<void>) {
  const state = { fired: false };
  type Wrapped = SqlStatement & { inner: SqlStatement; sql: string };
  const first = async (...sql: string[]) => {
    if (state.fired || !sql.some(matches)) return;
    state.fired = true;
    await hook();
  };
  const wrap = (sql: string, statement: SqlStatement): Wrapped => ({
    inner: statement,
    sql,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    first: async <T>() => {
      await first(sql);
      return statement.first<T>();
    },
    all: async <T>() => {
      await first(sql);
      return statement.all<T>();
    },
    run: async () => {
      await first(sql);
      return statement.run();
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(sql, inner.prepare(sql)),
    batch: async (statements) => {
      const wrapped = statements as Wrapped[];
      await first(...wrapped.map(({ sql }) => sql));
      return inner.batch(wrapped.map((statement) => statement.inner));
    },
  };
  return { db, state };
}

export async function createSwarmHarness(script: readonly ScriptStep[] = FINISH) {
  const clock = { now: T0 };
  const now = () => clock.now;
  const db = openNodeSqlite();
  await ensureSchema(db);
  const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => script, now });
  const link = flaky(fake.runtime);
  const serviceOver = (over: SqlDatabase): SwarmService =>
    createSwarmService({ db: over, audit: sqlAuditSink(over), runtime: link.runtime, now, deciderClientId: CONSOLE });
  const service = serviceOver(db);

  /** Ask, have the owner approve, and leave the start to the caller. */
  async function approved(principal = agent(), input = task()): Promise<string> {
    const asked = value(await service.start(principal, input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    const { approvalId } = asked.approval;
    value(await service.decideApproval(owner({ subject: principal.subject }), approvalId, 'approved'));
    return approvalId;
  }
  async function started(principal = agent(), input = task()): Promise<RunView> {
    await approved(principal, input);
    const answer = value(await service.start(principal, input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a started run');
    return answer.run;
  }
  /** A run whose start died right after its row was stored: nothing is held and nothing was sent. */
  async function abandoned(): Promise<string> {
    await approved();
    const { db: dying } = interrupting(
      db,
      (sql) => sql.includes('FROM swarm_ledger'),
      () => Promise.reject(new Error('The process died here')),
    );
    await ensureSchema(dying);
    await serviceOver(dying)
      .start(agent(), task(), 'mcp')
      .catch(() => undefined);
    const [run] = await rows<{ id: string; submitted_at: number | null }>('SELECT id, submitted_at FROM swarm_runs');
    if (!run || run.submitted_at !== null) throw new Error('Expected a run that was never submitted');
    return run.id;
  }
  /** Let the runtime work, then look again once the stored state is no longer fresh. */
  async function later(ms = 3_000): Promise<void> {
    clock.now += ms;
    await fake.settle();
  }
  const rows = async <T>(sql: string, ...params: (string | number)[]) =>
    (
      await db
        .prepare(sql)
        .bind(...params)
        .all<T>()
    ).results;
  /** What the ledger says, and that every hold is accounted for. */
  async function ledger(runId: string) {
    const sum = { hold: 0, settle: 0, release: 0, unknown: 0 };
    for (const row of await rows<{ kind: keyof typeof sum; amount: number }>(
      'SELECT kind, amount_micros AS amount FROM swarm_ledger WHERE run_id = ?',
      runId,
    )) {
      sum[row.kind] += row.amount;
    }
    return { ...sum, open: sum.hold - sum.settle - sum.release - sum.unknown };
  }
  const job = async (runId: string) =>
    (
      await rows<{ status: string; result: string | null; error: string | null }>(
        'SELECT status, result, error FROM jobs WHERE idempotency_key = ?',
        runId,
      )
    )[0];
  return { clock, db, fake, link, service, serviceOver, approved, started, abandoned, later, rows, ledger, job };
}

export function value<T>(result: SwarmResult<T>): T {
  if (!result.ok) throw new Error(`Refused: ${result.error.code} ${result.error.message}`);
  return result.value;
}
export const code = (result: SwarmResult<unknown>) => (result.ok ? 'ok' : result.error.code);
