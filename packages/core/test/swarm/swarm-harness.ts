import type {
  ArtifactRef,
  RunFiles,
  RunLive,
  RunMail,
  RunPreviews,
  RunRequest,
  RunState,
  SwarmRuntime,
} from '@agentkit-mcp/swarm';
import { swarmError } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles, type ScriptStep } from '@agentkit-mcp/swarm/testing';
import { createArtifactService, sha256Hex } from '../../src/artifacts/artifact-service.js';
import { newArtifactId } from '../../src/artifacts/artifact-store.js';
import type { ArtifactMimeType } from '../../src/artifacts/content-inspection.js';
import { createR2ArtifactStorage } from '../../src/artifacts/storage.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import type { RunCost } from '../../src/modules/gateway/run-budget.js';
import type { SkillProvider } from '../../src/skills/skill-provider.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import type { SwarmResult } from '../../src/swarm/failure.js';
import type { GitHubAccessOptions } from '../../src/swarm/github-access.js';
import { type ModelPreset, type RetentionSettings, SWARM_LIMITS, SWARM_MODEL_PRESET } from '../../src/swarm/limits.js';
import { createSwarmService, type RunView, type SwarmService } from '../../src/swarm/service.js';
import type { OperatorLimits } from '../../src/swarm/spend-limits.js';
import { StartInput } from '../../src/swarm/terms.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { memoryR2Bucket } from '../artifacts/artifact-fixtures.js';
import { KEYRING } from '../gateway/gateway-harness.js';

export const T0 = Date.parse('2026-12-20T10:00:00Z');
export const CONSOLE = 'console';
/** The client of the account page, where the person raises or removes a limit. */
export const ACCOUNT_PAGE = 'account-page';
/** Settings that turn Swarm on; the key only has to be long enough. */
export const SWARM_ON = {
  SWARM_ENABLED: 'true',
  SWARM_RUNTIME_KEY: 'k'.repeat(32),
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: CONSOLE,
  SWARM_LIMITS_CLIENT_ID: ACCOUNT_PAGE,
};
/** A preset approved for private work. No shipped one is. */
export const APPROVED_PRESET: ModelPreset = { ...SWARM_MODEL_PRESET, approvedForPrivate: true };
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

/** Work with an amount, so a run has a cap; `capMicros: undefined` leaves it to the limits. */
export const task = (idempotencyKey = 'key-1', overrides: Record<string, unknown> = {}) =>
  StartInput.parse({ idempotencyKey, goal: 'Compare three sources', capMicros: 5_000_000, ...overrides });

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
  const { files, live, mail, previews } = inner;
  if (mail) {
    Object.assign(runtime, {
      mail: {
        messages: (access, runId, assignmentId, after) =>
          through(() => mail.messages(access, runId, assignmentId, after)),
      } satisfies RunMail,
    });
  }
  if (previews) {
    Object.assign(runtime, {
      previews: {
        act: (access, runId, assignmentId, command) =>
          through(() => previews.act(access, runId, assignmentId, command)),
      } satisfies RunPreviews,
    });
  }
  if (live) {
    Object.assign(runtime, {
      live: {
        output: (access, runId, assignmentId, cursor) =>
          through(() => live.output(access, runId, assignmentId, cursor)),
      } satisfies RunLive,
    });
  }
  if (!files) return { runtime, state };
  return {
    state,
    runtime: Object.assign(runtime, {
      files: {
        putInput: (principal, runId, input, content) => through(() => files.putInput(principal, runId, input, content)),
        readFile: (access, runId, artifactId) => through(() => files.readFile(access, runId, artifactId)),
        purge: (access, runId) => through(() => files.purge(access, runId)),
      } satisfies RunFiles,
    }),
  };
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

/** A database a process loses for good once it dies. */
export function mortal(inner: SqlDatabase) {
  const state = { dead: false };
  const alive = <T>(run: () => Promise<T>): Promise<T> =>
    state.dead ? Promise.reject(new Error('The process died here')) : run();
  type Wrapped = SqlStatement & { inner: SqlStatement };
  const wrap = (statement: SqlStatement): Wrapped => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: <T>() => alive(() => statement.first<T>()),
    all: <T>() => alive(() => statement.all<T>()),
    run: () => alive(() => statement.run()),
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(inner.prepare(sql)),
    batch: (statements) => alive(() => inner.batch(statements.map((statement) => (statement as Wrapped).inner))),
  };
  return { db, state };
}

/** Lower the limit for the day so far that every start of this person is a question first. */
export async function leaveLittle(service: SwarmService, principal: Principal): Promise<void> {
  const person = owner({ subject: principal.subject });
  if (value(await service.limits(person)).perDayMicros !== null) return;
  value(await service.lowerLimits(person, { perDayMicros: 1_000_000 }));
}

type Script = Parameters<typeof createFakeRuntime>[0]['script'];

export async function createSwarmHarness(
  script: readonly ScriptStep[] | Script = FINISH,
  db: SqlDatabase = openNodeSqlite(),
  requireDirectModel = false,
) {
  const clock = { now: T0 };
  const now = () => clock.now;
  await ensureSchema(db);
  const fake = createFakeRuntime({
    sql: openNodeSyncSql(),
    script: typeof script === 'function' ? script : () => script,
    now,
  });
  const link = flaky(fake.runtime);
  const serviceOver = (
    over: SqlDatabase,
    preset: ModelPreset = APPROVED_PRESET,
    github?: GitHubAccessOptions,
    operatorLimits?: OperatorLimits,
    issuesPerRun?: number,
    openCodeOwner?: string,
    ownerOnly?: boolean,
    ciFix?: boolean,
  ): SwarmService =>
    createSwarmService({
      github,
      ciFix,
      db: over,
      audit: sqlAuditSink(over),
      runtime: link.runtime,
      requireDirectModel,
      now,
      deciderClientId: CONSOLE,
      limitsClientId: ACCOUNT_PAGE,
      events: true,
      preset,
      ...(operatorLimits ? { operatorLimits } : {}),
      ...(issuesPerRun ? { issuesPerRun } : {}),
      openCodeOwner,
      ownerOnly,
    });
  const service = serviceOver(db);

  /** Leave so little of the day that the owner is asked before any run. */
  const asking = (principal = agent()) => leaveLittle(service, principal);
  /** Ask, have the owner approve, and leave the start to the caller. */
  async function approved(principal = agent(), input = task()): Promise<string> {
    await asking(principal);
    const asked = value(await service.start(principal, input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    const { approvalId } = asked.approval;
    value(await service.decideApproval(owner({ subject: principal.subject }), approvalId, 'approved'));
    return approvalId;
  }
  async function started(principal = agent(), input = task()): Promise<RunView> {
    const answer = value(await service.start(principal, input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a started run');
    return answer.run;
  }
  /** A run whose start died right after its row and its hold were stored: nothing was sent. */
  async function abandoned(input = task()): Promise<string> {
    const { db: dying } = interrupting(
      db,
      // The first look at what the new run holds.
      (sql) => sql.startsWith('SELECT owner, kind, amount_micros'),
      () => Promise.reject(new Error('The process died here')),
    );
    await ensureSchema(dying);
    await serviceOver(dying)
      .start(agent(), input, 'mcp')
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
  return {
    clock,
    db,
    fake,
    link,
    service,
    serviceOver,
    asking,
    approved,
    started,
    abandoned,
    later,
    rows,
    ledger,
    job,
  };
}

export function value<T>(result: SwarmResult<T>): T {
  if (!result.ok) throw new Error(`Refused: ${result.error.code} ${result.error.message}`);
  return result.value;
}
export const code = (result: SwarmResult<unknown>) => (result.ok ? 'ok' : result.error.code);

export interface OutputFile {
  kind: ArtifactRef['kind'];
  mediaType: string;
  content: Uint8Array;
}
export const text = (content: string) => new TextEncoder().encode(content);

/** A gateway with file storage and a runtime that moves files. The run hands over `outputs`, then does `rest`. */
export async function createFilesHarness(
  outputs: readonly OutputFile[] = [],
  rest: readonly ScriptStep[] | Script = FINISH,
  options: {
    retention?: RetentionSettings;
    maxBytes?: number;
    documentReader?: import('@agentkit-mcp/swarm').DocumentReader;
    github?: GitHubAccessOptions;
    issuesPerRun?: number;
    skills?: SkillProvider;
    /** The assignment that hands in the files. */
    maker?: string;
  } = {},
) {
  const store = new MemoryArtifactStore();
  const { maker = 'main' } = options;
  const scope = (runId: string) => ({ runId, assignmentId: maker });
  const steps: ScriptStep[] = [];
  for (const output of outputs) steps.push({ do: 'artifact', artifact: await store.put(scope('sample'), output) });
  const h = await createSwarmHarness((attempt) => [
    ...(attempt.assignment.id === maker ? steps : []),
    ...(typeof rest === 'function' ? rest(attempt) : rest),
  ]);
  const now = () => h.clock.now;
  const files = new MemoryRunFiles({ runtime: h.fake.runtime, outputs: store, now });
  Object.defineProperty(h.fake.runtime, 'files', { value: files });
  const link = flaky(h.fake.runtime);
  const { submit } = link.runtime;
  link.runtime.submit = async (request) => {
    for (const output of outputs) await store.put(scope(request.runId), output);
    return submit(request);
  };

  const { bucket, objects } = memoryR2Bucket();
  /** Storage that refuses to take or to delete, or only claims to delete. */
  const storage = {
    fails: null as 'put' | 'delete' | 'pretend' | null,
    /** Takes the next write into its own hands: to come before it, after it, or never to do it. */
    onPut: null as ((write: () => Promise<unknown>) => Promise<unknown>) | null,
  };
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const artifactsOver = (db: SqlDatabase) =>
    createArtifactService({
      db,
      vault,
      storage: createR2ArtifactStorage({
        ...bucket,
        put: (...args) => {
          if (storage.fails === 'put') return Promise.reject(new Error('Storage is down'));
          const { onPut } = storage;
          storage.onPut = null;
          const write = () => bucket.put(...args);
          return onPut ? onPut(write) : write();
        },
        delete: async (keys) => {
          if (storage.fails === 'delete') throw new Error('Storage is down');
          if (storage.fails !== 'pretend') await bucket.delete(keys);
        },
      }),
      audit: sqlAuditSink(db),
      now,
      origin: 'https://gateway.test',
      maxBytes: options.maxBytes ?? 10 * 1024 * 1024,
      transferHosts: [],
      pullFetch: () => {
        throw new Error('No pulls here');
      },
    });
  const serviceOver = (db: SqlDatabase, { retention, github, issuesPerRun } = options): SwarmService =>
    createSwarmService({
      db,
      audit: sqlAuditSink(db),
      runtime: link.runtime,
      now,
      deciderClientId: CONSOLE,
      limitsClientId: ACCOUNT_PAGE,
      artifacts: artifactsOver(db),
      documentReader: options.documentReader,
      preset: APPROVED_PRESET,
      ...(retention ? { retention } : {}),
      ...(github ? { github } : {}),
      ...(issuesPerRun ? { issuesPerRun } : {}),
      ...(options.skills ? { skills: options.skills } : {}),
    });
  const service = serviceOver(h.db);
  const artifacts = artifactsOver(h.db);

  async function started(input = task(), principal = agent()): Promise<string> {
    const answer = value(await service.start(principal, input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a started run');
    return answer.run.runId;
  }
  /** A file the agent uploaded through the usual flow, already finalized. */
  async function uploaded(name: string, content: Uint8Array, mimeType: ArtifactMimeType = 'text/plain') {
    const id = newArtifactId();
    const kept = await artifacts.keepRunFile({
      id,
      principal: { owner: 'user-1', clientId: 'agent-client', grantId: 'grant-1' },
      filename: name,
      mimeType,
      sha256: await sha256Hex(content),
      bytes: content,
      expiresAt: h.clock.now + 7 * 86_400_000,
      quota: { maxCount: 100, maxBytes: 100_000_000 },
      hold: {
        guard: { sql: '1', params: [] },
        until: h.clock.now + SWARM_LIMITS.contentLeaseMs,
        watchMs: 0,
        settled: () => [],
      },
    });
    if (kept.status !== 'ready') throw new Error(`The upload is ${kept.status}`);
    await h.db.prepare("UPDATE artifacts SET origin = 'upload' WHERE id = ?").bind(id).run();
    return id;
  }
  const maintain = (budget: { canAfford?: (cost: RunCost) => boolean } = {}) =>
    service.maintain({ canAfford: () => true, charge: () => undefined, ...budget } as never);
  /** Everything the gateway holds, as one text: every table and every stored object. */
  async function everything(): Promise<string> {
    const tables = await h.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const parts: string[] = [];
    for (const { name } of tables) parts.push(name, JSON.stringify(await h.rows(`SELECT * FROM "${name}"`)));
    for (const bytes of objects.values()) parts.push(new TextDecoder().decode(bytes));
    return parts.join('\n');
  }
  return {
    ...h,
    link,
    service,
    serviceOver,
    artifacts,
    storage,
    objects,
    files,
    store,
    started,
    uploaded,
    maintain,
    everything,
  };
}
