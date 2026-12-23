import { describe, expect, it } from 'vitest';
import { type RunReader, summarizeRuns } from '../../src/observability/run-summary.js';
import { MAX_RUN_ITEMS, type RunsQuery } from '../../src/observability/run-views.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const AGENT = 'https://assistant.example/oauth/client.json';

interface Call {
  /** Minutes before now. */
  ago: number;
  client?: string | null;
  owner?: string;
  action?: string;
  tool?: string;
  target?: string;
  outcome?: string;
  detail?: Record<string, unknown>;
  rawDetail?: string;
}

async function setup() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const connection = (id: string, owner: string, name: string, status = 'connected') =>
    db
      .prepare(
        `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, created_at, updated_at)
         VALUES (?, ?, ?, 'https://up.example/mcp', 'none', ?, 0, 0)`,
      )
      .bind(id, owner, name, status);
  await db.batch([connection('c1', 'user-1', 'notes'), connection('c2', 'user-2', 'private-name')]);
  let next = 0;
  const calls = (rows: readonly Call[]) =>
    db.batch(
      rows.map((row) => {
        next += 1;
        const tool = row.tool ?? 'save';
        const detail = row.rawDetail ?? JSON.stringify({ connectionId: 'c1', tool, effect: 'write', ...row.detail });
        return db
          .prepare(
            `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail)
             VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?)`,
          )
          .bind(
            `a${String(next).padStart(6, '0')}`,
            NOW - row.ago * MINUTE,
            row.owner ?? 'user-1',
            row.client === undefined ? AGENT : row.client,
            row.action ?? 'gateway.tool.invoke',
            row.target ?? `c1/${tool}`,
            row.outcome ?? 'success',
            detail,
          );
      }),
    );
  const summary = (input: RunsQuery = {}, reader: Partial<RunReader> = {}) =>
    summarizeRuns(
      { db, now: () => NOW, retentionDays: 90, consoleUrl: 'https://gw.test/console', consoleClientId: 'console' },
      { owner: 'user-1', stopOwner: 'user-1', swarm: 'off', ...reader },
      input,
    );
  return { db, calls, summary, connection };
}

const agents = (answer: Awaited<ReturnType<typeof summarizeRuns>>) =>
  answer.runs.flatMap((run) => (run.kind === 'agent' ? [run] : []));

describe('run summary', () => {
  it('answers an empty account without inventing a run', async () => {
    const { summary } = await setup();
    expect(await summary()).toMatchObject({ runs: [], needsYou: [], stoppedAt: null, swarm: 'off', partial: false });
  });

  it('splits the calls of one app at a pause longer than 30 minutes, and never mixes apps', async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 200 },
      { ago: 171 }, // 29 minutes later: the same run
      { ago: 141 }, // exactly 30 minutes: still the same run
      { ago: 110 }, // 31 minutes: a new one
      { ago: 172, client: 'nightly-job' },
      { ago: 5, client: 'console' },
    ]);
    const answer = await summary();
    expect(agents(answer).map((run) => [run.app, run.calls.total, run.ongoing])).toEqual([
      ['AgentKit console', 1, true],
      ['assistant.example', 1, false],
      ['assistant.example', 3, false],
      ['nightly-job', 1, false],
    ]);
    expect(agents(answer)[2]).toMatchObject({
      startedAt: new Date(NOW - 200 * MINUTE).toISOString(),
      lastActivityAt: new Date(NOW - 141 * MINUTE).toISOString(),
    });
  });

  it('tells changes, possible changes, reads and each kind of problem apart', async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 10, tool: 'save' },
      { ago: 10, tool: 'save' },
      { ago: 10, tool: 'drop', detail: { effect: 'destructive' } },
      { ago: 10, tool: 'mystery', detail: { effect: 'unknown' } },
      { ago: 10, tool: 'find', detail: { effect: 'read' } },
      { ago: 10, tool: 'save', action: 'gateway.tool.cache_hit' },
      { ago: 9, tool: 'save', outcome: 'error', detail: { code: 'timeout', outcomeUnknown: true } },
      { ago: 9, tool: 'find', outcome: 'error', detail: { effect: 'read', upstreamError: true } },
      { ago: 9, tool: 'drop', outcome: 'denied', detail: { reason: 'policy_deny' } },
      { ago: 9, tool: 'drop', outcome: 'approval_required' },
    ]);
    const [run] = agents(await summary());
    expect(run?.calls).toEqual({ total: 9, succeeded: 6, failed: 1, refused: 1, unclear: 1, waited: 1 });
    expect(run?.changed).toBe(4);
    expect(run?.changes).toEqual([
      { server: 'notes', tool: 'save', count: 2, certain: true },
      { server: 'notes', tool: 'drop', count: 1, certain: true },
      { server: 'notes', tool: 'mystery', count: 1, certain: false },
    ]);
    expect(run?.problems).toEqual([
      { server: 'notes', tool: 'drop', count: 1, outcome: 'refused', code: 'policy_deny' },
      { server: 'notes', tool: 'find', count: 1, outcome: 'failed', code: 'tool_error' },
      { server: 'notes', tool: 'save', count: 1, outcome: 'unclear', code: 'timeout' },
    ]);
    expect(run?.headline).toBe(
      'assistant.example made 9 calls: 3 changed something, 1 may have changed something, 1 failed, 1 was refused, nobody knows whether 1 went through.',
    );
  });

  it('counts a call recorded before its effect was as a possible change, and survives an unreadable detail', async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 3, detail: { effect: undefined } },
      { ago: 2, rawDetail: '{broken' },
      { ago: 1, rawDetail: '{broken', outcome: 'error' },
    ]);
    const [run] = agents(await summary());
    expect(run?.changes.map((change) => change.certain)).toEqual([false, false]);
    expect(run?.problems).toMatchObject([{ tool: 'save', code: 'unknown' }]);
  });

  it("names the gateway's own tools, and a call of a server that is gone or was never found", async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 4, action: 'build_with_ak.tool.call', target: 'bwak_create', rawDetail: '{"effect":"write"}' },
      { ago: 3, target: 'gone/save', detail: { connectionId: 'gone' } },
      { ago: 2, target: 'no-such-server', outcome: 'denied', rawDetail: '{"reason":"server_not_found"}' },
    ]);
    const [run] = agents(await summary());
    expect(run?.changes).toEqual([
      { server: 'Build with AK', tool: 'bwak_create', count: 1, certain: true },
      { server: null, tool: 'save', count: 1, certain: true },
    ]);
    expect(run?.problems).toMatchObject([{ server: null, tool: 'no-such-server', code: 'server_not_found' }]);
  });

  it('shows no id of an app that has no name, and neutralizes names', async () => {
    const { calls, summary } = await setup();
    await calls([{ ago: 1, client: 'c0ffee00-1111-4222-8333-444455556666', tool: '<b>x</b>' }]);
    const answer = await summary();
    expect(agents(answer)[0]).toMatchObject({
      app: null,
      headline: 'An app made 1 call: 1 changed something.',
    });
    expect(JSON.stringify(answer)).not.toContain('c0ffee00');
    expect(JSON.stringify(answer)).not.toContain('<b>');
  });

  it("never reads another owner's calls, connections, approvals or workflows", async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 1, owner: 'user-2' },
      // A record of the reader that names a connection of somebody else.
      { ago: 1, detail: { connectionId: 'c2' } },
    ]);
    const answer = await summary();
    expect(agents(answer)).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toContain('private-name');
    expect((await summary({}, { owner: 'user-3', stopOwner: 'user-3' })).runs).toEqual([]);
  });

  it('keeps full counts when it names only the most frequent, and says when runs are left out', async () => {
    const { calls, summary } = await setup();
    await calls(Array.from({ length: MAX_RUN_ITEMS + 5 }, (_, i) => ({ ago: 1, tool: `tool_${i}` })));
    await calls([{ ago: 100, client: 'older' }]);
    const answer = await summary({ limit: 1 });
    expect(answer).toMatchObject({ partial: true, partialReasons: ['group_limit'] });
    const [run] = agents(answer);
    expect(answer.runs).toHaveLength(1);
    expect(run?.changes).toHaveLength(MAX_RUN_ITEMS);
    expect(run?.changed).toBe(MAX_RUN_ITEMS + 5);
  });

  it('attaches a saved workflow to the run that started it', async () => {
    const { db, calls, summary } = await setup();
    await calls([
      { ago: 300, action: 'gateway.workflow.run', target: 'w1' },
      { ago: 10, action: 'gateway.workflow.run', target: 'w1' },
    ]);
    const run = (id: string, owner: string, ago: number, status: string) =>
      db
        .prepare(
          `INSERT INTO gateway_workflow_runs (owner, id, workflow_id, workflow_revision, client_id, status, error_code,
             failed_step, started_at, claimed_at) VALUES (?, ?, 'w1', 1, ?, ?, ?, ?, ?, 0)`,
        )
        .bind(
          owner,
          id,
          AGENT,
          status,
          status === 'failed' ? 'timeout' : null,
          status === 'failed' ? 'send' : null,
          NOW - ago * MINUTE,
        );
    const workflow = (owner: string, name: string) =>
      db
        .prepare(
          `INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
           VALUES (?, 'w1', ?, '', '{}', 1, 0, 0)`,
        )
        .bind(owner, name);
    await db.batch([
      workflow('user-1', 'weekly report'),
      workflow('user-2', 'not yours'),
      run('r1', 'user-1', 301, 'completed'),
      run('r2', 'user-1', 11, 'failed'),
      run('r3', 'user-2', 11, 'failed'),
    ]);
    const answer = await summary();
    expect(agents(answer).map((item) => item.workflows)).toEqual([
      [expect.objectContaining({ name: 'weekly report', status: 'failed', failedStep: 'send', errorCode: 'timeout' })],
      [expect.objectContaining({ name: 'weekly report', status: 'completed', failedStep: null })],
    ]);
    expect(agents(answer)[0]?.headline).toBe('assistant.example ran code or a workflow that called no tool.');
    expect(JSON.stringify(answer)).not.toContain('not yours');
  });

  it('lists what waits for the person, with the page for it, and the stop', async () => {
    const { db, summary, connection } = await setup();
    const approval = (id: string, owner: string, tool: string, expires: number, status = 'pending') =>
      db
        .prepare(
          `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest,
             status, created_at, expires_at) VALUES (?, ?, 'x', 'c1', ?, 'f', 'd', ?, 0, ?)`,
        )
        .bind(id, owner, tool, status, expires);
    await db.batch([
      approval('p1', 'user-1', 'drop', NOW + 1),
      approval('p2', 'user-1', 'drop', NOW + 1),
      approval('p3', 'user-1', 'late', NOW),
      approval('p4', 'user-1', 'done', NOW + 1, 'approved'),
      approval('p5', 'user-2', 'foreign', NOW + 1),
      connection('c3', 'user-1', 'mail', 'auth_required'),
      connection('c4', 'user-2', 'foreign', 'auth_required'),
      db.prepare('INSERT INTO owner_stops (owner, stopped_at) VALUES (?, ?)').bind('user-1', NOW - MINUTE),
    ]);
    expect(await summary()).toMatchObject({
      stoppedAt: new Date(NOW - MINUTE).toISOString(),
      needsYou: [
        {
          kind: 'approval',
          count: 2,
          names: ['drop'],
          message: 'Approve or refuse 2 waiting calls.',
          url: 'https://gw.test/console/approvals',
        },
        { kind: 'sign_in', count: 1, names: ['mail'], message: 'Sign in again to 1 server.' },
      ],
    });
  });

  it('refuses a window longer than 7 days', async () => {
    const { summary } = await setup();
    await expect(summary({ since: new Date(NOW - 8 * 24 * 60 * MINUTE).toISOString() })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});
