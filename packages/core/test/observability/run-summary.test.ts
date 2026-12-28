import { describe, expect, it } from 'vitest';
import { type RunReader, summarizeRuns } from '../../src/observability/run-summary.js';
import { MAX_RUN_ITEMS, MAX_SERVICE_RUN_RECORDS, type RunsQuery } from '../../src/observability/run-views.js';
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
      { owner: 'user-1', stopOwner: 'user-1', serviceClients: null, swarm: 'off', ...reader },
      input,
    );
  /** The saved workflow `w1` of two owners, and runs of it; times are minutes before now. */
  const workflows = (
    runs: readonly {
      id: string;
      owner?: string;
      status: string;
      code?: string;
      claimed: number;
      finished?: number;
    }[],
  ) =>
    db.batch([
      db.prepare(
        `INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
         VALUES ('user-1', 'w1', 'weekly report', '', '{}', 1, 0, 0), ('user-2', 'w1', 'not yours', '', '{}', 1, 0, 0)`,
      ),
      ...runs.map((run) =>
        db
          .prepare(
            `INSERT INTO gateway_workflow_runs (owner, id, workflow_id, workflow_revision, client_id, status, error_code,
               started_at, claimed_at, finished_at) VALUES (?, ?, 'w1', 1, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            run.owner ?? 'user-1',
            run.id,
            AGENT,
            run.status,
            run.code ?? null,
            NOW - run.claimed * MINUTE,
            NOW - run.claimed * MINUTE,
            run.finished === undefined ? null : NOW - run.finished * MINUTE,
          ),
      ),
    ]);
  return { db, calls, summary, connection, workflows };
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
      { kind: 'tool', server: 'notes', tool: 'drop', count: 1, outcome: 'refused', code: 'policy_deny' },
      { kind: 'tool', server: 'notes', tool: 'find', count: 1, outcome: 'failed', code: 'tool_error' },
      { kind: 'tool', server: 'notes', tool: 'save', count: 1, outcome: 'unclear', code: 'timeout' },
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

  it('never claims that nothing changed when it cannot know', async () => {
    const { calls, summary } = await setup();
    await calls([
      { ago: 1, client: 'a', tool: 'find', outcome: 'error', detail: { effect: 'read', outcomeUnknown: true } },
      { ago: 1, client: 'b', outcome: 'denied', detail: { reason: 'policy_deny' } },
      { ago: 1, client: 'c-app', outcome: 'error', detail: { outcomeUnknown: true } },
      { ago: 1, client: 'd-app', outcome: 'error', detail: { effect: 'unknown', upstreamError: true } },
      { ago: 1, client: 'e-app', detail: { effect: 'read' } },
    ]);
    const told = agents(await summary()).map((run) => run.headline.replace(/^.* made/, 'made'));
    expect(told).toEqual([
      // A read that got no answer changed nothing, so nobody has to check it.
      'made 1 call: nothing was changed, 1 failed.',
      'made 1 call: nothing was changed, 1 was refused.',
      'made 1 call: no change was confirmed, nobody knows whether 1 went through.',
      'made 1 call: no change was confirmed, 1 failed.',
      'made 1 call: nothing was changed.',
    ]);
  });

  it('counts a held call once, however often it was tried', async () => {
    const { calls, summary } = await setup();
    const held = (approvalId: string) => ({ ago: 1, outcome: 'approval_required', detail: { approvalId } });
    await calls([held('p1'), held('p1'), held('p1'), held('p2')]);
    const [run] = agents(await summary());
    expect(run?.calls).toMatchObject({ total: 0, waited: 2 });
    expect(run?.headline).toBe('assistant.example waited for your approval and did nothing else.');
  });

  it('reports a workflow, function or code run that was refused or failed, and never says it ran', async () => {
    const { db, calls, summary } = await setup();
    await db.batch([
      db.prepare(
        `INSERT INTO gateway_workflows (owner, id, name, description, definition, revision, created_at, updated_at)
         VALUES ('user-1', 'w1', 'nightly', '', '{}', 1, 0, 0), ('user-2', 'w2', 'not yours', '', '{}', 1, 0, 0)`,
      ),
      db.prepare(
        `INSERT INTO gateway_functions (owner, id, name, next_version, created_at, updated_at)
         VALUES ('user-1', 'f1', 'tidy_up', 2, 0, 0)`,
      ),
    ]);
    const work = (action: string, target: string, outcome: string, detail: Record<string, unknown>) => ({
      ago: 1,
      action: `gateway.${action}`,
      target,
      outcome,
      rawDetail: JSON.stringify(detail),
    });
    await calls([
      work('workflow.run', 'w1', 'denied', { reason: 'setup_required' }),
      work('workflow.run', 'w2', 'denied', { reason: 'setup_required' }),
      work('function.call', 'f1', 'error', { code: 'script_error' }),
      work('code.run', 'r1', 'error', { code: 'timeout' }),
      work('code.run', 'r2', 'error', { code: 'timeout' }),
      // It had made two calls before its token expired: it did run.
      work('function.call', 'f1', 'denied', { code: 'token_expired', calls: 2 }),
      work('workflow.run', 'w1', 'error', { runId: 'r', code: 'timeout', failedStep: 'send' }),
      work('workflow.run', 'w1', 'denied', { runId: 'r', reason: 'workflow_changed', resumed: true }),
    ]);
    const answer = await summary();
    const [run] = agents(answer);
    expect(run?.headline).toBe(
      'assistant.example made no tool call: 2 workflow or code runs were refused, 6 workflow or code runs failed.',
    );
    expect(run?.workflows.map((item) => [item.name, item.status, item.failedStep, item.errorCode])).toEqual([
      ['nightly', 'failed', 'send', 'timeout'],
      ['nightly', 'failed', null, 'workflow_changed'],
    ]);
    expect(run?.problems).toHaveLength(5);
    expect(run?.problems).toEqual(
      expect.arrayContaining([
        { kind: 'code', server: null, tool: 'code', count: 2, outcome: 'failed', code: 'timeout' },
        { kind: 'function', server: null, tool: 'tidy_up', count: 1, outcome: 'failed', code: 'script_error' },
        { kind: 'workflow', server: null, tool: 'nightly', count: 1, outcome: 'refused', code: 'setup_required' },
      ]),
    );
    expect(JSON.stringify(answer)).not.toContain('not yours');
  });

  it('tells how every workflow run ended, by its record, however many there were', async () => {
    const { calls, summary, workflows } = await setup();
    await workflows([]);
    const ended = (ago: number, outcome: string, detail: Record<string, unknown>, target = 'w1') => ({
      ago,
      action: 'gateway.workflow.run',
      target,
      outcome,
      rawDetail: JSON.stringify({ runId: `r${ago}`, ...detail }),
    });
    await calls([
      ...Array.from({ length: 250 }, (_, i) => ended(i + 1, 'success', {})),
      ...Array.from({ length: 50 }, (_, i) => ended(i + 251, 'error', { code: 'timeout', failedStep: 'send' })),
      // The run began a day before the window; its workflow was deleted since.
      ended(300, 'error', { code: 'tool_error' }, 'gone'),
      ended(299, 'approval_required', {}),
    ]);
    const [run] = agents(await summary());
    expect(run?.workflows).toEqual([
      expect.objectContaining({ name: 'weekly report', status: 'completed', count: 250, errorCode: null }),
      expect.objectContaining({ status: 'failed', count: 50, failedStep: 'send', errorCode: 'timeout' }),
      expect.objectContaining({ name: 'a deleted workflow', status: 'failed', count: 1 }),
    ]);
    expect(run?.headline).toBe('assistant.example made no tool call: 51 workflow or code runs failed.');
  });

  it('lists a workflow no record tells the end of where it was at work, never where that was noticed', async () => {
    const { calls, summary, workflows } = await setup();
    await workflows([
      // Its process died at -100; the scheduled pass noticed at -80, and the app came back at -60.
      { id: 'lost', status: 'failed', code: 'interrupted', claimed: 100, finished: 80 },
      { id: 'waits', status: 'blocked', claimed: 60 },
      { id: 'other', owner: 'user-2', status: 'blocked', claimed: 60 },
    ]);
    await calls([{ ago: 101, detail: { effect: 'read' } }, { ago: 60 }]);
    const answer = await summary();
    expect(agents(answer).map((run) => run.workflows.map((item) => [item.status, item.errorCode]))).toEqual([
      [['blocked', null]],
      [['failed', 'interrupted']],
    ]);
    // What it was doing when its process died has no record.
    expect(agents(answer)[1]?.headline).toBe(
      'assistant.example made 1 call: no change was confirmed, 1 workflow or code run failed.',
    );
    expect(JSON.stringify(answer)).not.toContain('not yours');
  });

  it("shows of a service client only what it did since it was the person's, also what ended later", async () => {
    const { summary, workflows, calls } = await setup();
    await workflows([
      { id: 'before', owner: 'user-2', status: 'failed', code: 'interrupted', claimed: 100, finished: 40 },
      { id: 'own', status: 'blocked', claimed: 100 },
    ]);
    await calls([{ ago: 70, owner: 'user-2' }]);
    const client = (ago: number) => ({
      serviceClients: async () => [{ subject: 'user-2', name: 'build', ownedSince: NOW - ago * MINUTE }],
    });
    const names = async (ago: number) =>
      agents(await summary({}, client(ago))).map((run) => [run.app, run.workflows.map(({ name }) => name)]);
    expect(await names(60)).toEqual([['assistant.example', ['weekly report']]]);
    expect(await names(110)).toEqual([
      ['build', ['not yours']],
      ['assistant.example', ['weekly report']],
    ]);
  });

  it("keeps the person's own workflows when a client has too many, and says that some are missing", async () => {
    const { summary, workflows } = await setup();
    await workflows([
      { id: 'own', status: 'running', claimed: 500 },
      ...Array.from({ length: 200 }, (_, n) => ({
        id: `c${n}`,
        owner: 'user-2',
        status: 'failed',
        code: 'interrupted',
        claimed: 100,
        finished: 90,
      })),
    ]);
    const answer = await summary(
      {},
      { serviceClients: async () => [{ subject: 'user-2', name: 'build', ownedSince: 0 }] },
    );
    expect(agents(answer).map((run) => run.workflows.map(({ name, count }) => [name, count]))).toEqual([
      [['not yours', 199]],
      [['weekly report', 1]],
    ]);
    expect(answer.partialReasons).toEqual(['record_limit']);
  });

  it('reads only the newest records of a service client, and says so', async () => {
    const { summary, calls } = await setup();
    const reader = { serviceClients: async () => [{ subject: 'user-2', name: 'build', ownedSince: 0 }] };
    await calls(Array.from({ length: MAX_SERVICE_RUN_RECORDS }, (_, n) => ({ ago: 1 + n / 1000, owner: 'user-2' })));
    const first = await summary({}, reader);
    expect(agents(first)[0]?.calls.total).toBe(MAX_SERVICE_RUN_RECORDS);
    await calls([{ ago: 5, owner: 'user-2' }]);
    const answer = await summary({}, reader);
    expect(agents(answer)[0]?.calls.total).toBe(MAX_SERVICE_RUN_RECORDS);
    expect(answer.partialReasons).toEqual(['record_limit']);
  });

  it('shows a resume that came too late once, also when nobody was at work', async () => {
    const { calls, summary, workflows } = await setup();
    const late = { status: 'failed', code: 'resume_expired', claimed: 30 * 60 } as const;
    await workflows([
      { id: 'purged', ...late, finished: 200 },
      { id: 'purged2', ...late, finished: 200 },
      { id: 'refused', ...late, finished: 50 },
    ]);
    await calls([
      {
        ago: 50,
        action: 'gateway.workflow.run',
        target: 'w1',
        outcome: 'denied',
        rawDetail: JSON.stringify({ runId: 'refused', reason: 'resume_expired', resumed: true }),
      },
    ]);
    const answer = agents(await summary());
    expect(answer.map((run) => run.workflows.map((item) => [item.errorCode, item.count]))).toEqual([
      [['resume_expired', 1]],
      [['resume_expired', 2]],
    ]);
    expect(answer[0]?.headline).toBe('assistant.example made no tool call: 1 workflow or code run failed.');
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

  it('refuses a window longer than 7 days, but not one asked for a moment ago', async () => {
    const { summary } = await setup();
    const asked = new Date(NOW - 7 * 24 * 60 * MINUTE - 400).toISOString();
    expect((await summary({ since: asked })).window.since).toBe(new Date(NOW - 7 * 24 * 60 * MINUTE).toISOString());
    await expect(summary({ since: new Date(NOW - 8 * 24 * 60 * MINUTE).toISOString() })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});
