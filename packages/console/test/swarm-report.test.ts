import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { API_BASE, createClient } from '../src/app/api.js';
import { canReport, readReport, reportSpec } from '../src/app/swarm-report.js';

const now = 1_000;
const unsafe = '<b>synthetic</b> https://example.invalid/private/a.md';
const revoked = { code: 'access_revoked', message: unsafe, retryable: false } as const;

type Assignment = SwarmRunView['assignments'][number] & SwarmResultView['assignments'][number];

function fixture() {
  const states: Assignment['state'][] = ['succeeded', 'failed', 'blocked', 'cancelled', 'succeeded'];
  const spend: SwarmRunView['spend'] = {
    actualMicros: 88231,
    heldMicros: 0,
    unknownMicros: 0,
    simulated: true,
    chargedMicros: 0,
    capMicros: null,
    remainingMicros: null,
    noticePercent: 80,
  };
  const common = {
    runId: 'private-run',
    state: 'partial' as const,
    reason: null,
    expiresAt: now + 500,
    content: { state: 'available' as const, availableUntil: now + 400, runtimeDeletion: null },
    assignments: states.map<Assignment>((state, index) => ({
      id: `private-${index}`,
      title: unsafe,
      state,
      reason: null,
      summary: unsafe,
      attempts: 1,
      dependsOn: [],
      actualMicros: 123,
      artifacts: [],
      checkpoint: null,
      effects: [
        { kind: 'pull_request', state: index === 0 ? 'applied' : 'unknown', target: unsafe, receipt: unsafe },
        { kind: 'branch_push', state: 'applied', target: unsafe, receipt: unsafe },
      ],
    })),
  };
  const run: SwarmRunView = {
    ...common,
    finished: true,
    stale: false,
    goal: unsafe,
    repository: unsafe,
    profile: 'coding',
    clientId: unsafe,
    cancelRequested: false,
    pausedByOwner: false,
    createdAt: 1,
    updatedAt: 2,
    deadlineAt: now,
    lastSeq: 5,
    jobId: unsafe,
    spend,
  };
  const file: SwarmResultView['files'][number] = {
    kind: 'file',
    assignmentId: unsafe,
    version: 1,
    bytes: 736,
    mediaType: 'text/plain',
    sha256: 'a'.repeat(64),
    reason: null,
    direction: 'output',
    state: 'ready',
    name: unsafe,
    artifactId: unsafe,
    expiresAt: now + 400,
  };
  const result: SwarmResultView = {
    spendSettled: true,
    ...common,
    filesUrl: unsafe,
    spend,
    files: [
      file,
      { ...file, direction: 'input' },
      { ...file, state: 'quarantined' },
      { ...file, artifactId: null },
      { ...file, expiresAt: now },
    ],
  };
  return { run, result };
}

describe('optional AK Render report', () => {
  it('builds only fixed labels and counts, including review, without copying any content, identifiers or charges', () => {
    const { run, result } = fixture();
    expect(reportSpec(run, result, now)).toEqual({
      meta: { title: 'AgentKit Swarm' },
      blocks: [
        {
          type: 'stats',
          items: [
            { label: 'Assignments', value: '5' },
            { label: 'Draft PRs opened', value: '1' },
            { label: 'Outputs available', value: '1' },
          ],
        },
        {
          type: 'table',
          columns: ['Assignment status', 'Count'],
          rows: [
            ['Succeeded', '2'],
            ['Failed', '1'],
            ['Blocked', '1'],
            ['Cancelled', '1'],
          ],
        },
        { type: 'text', text: 'Counts include the closing review when present. Open the original run for evidence.' },
      ],
    });
  });

  it('refuses a different, unfinished, stale, expired or revoked run and a nonterminal assignment', () => {
    const { run, result } = fixture();
    for (const change of [
      { runId: 'another' },
      { state: 'active' },
      { finished: false },
      { stale: true },
      { reason: revoked },
      { expiresAt: now },
    ] as const)
      expect(canReport({ ...run, ...change }, result, now)).toBe(false);
    for (const state of ['expired', 'active', 'starting'] as const)
      expect(reportSpec({ ...run, state }, { ...result, state }, now)).toBeNull();
    const assignment = result.assignments[0] ?? expect.fail();
    for (const change of [{ state: 'pending' }, { reason: revoked }] as const)
      expect(reportSpec(run, { ...result, assignments: [{ ...assignment, ...change }] }, now)).toBeNull();
  });

  it('requires available content on both sides through the instant of export', () => {
    const { run, result } = fixture();
    for (const state of ['working', 'collecting', 'deleting', 'deleted'] as const) {
      const content = { ...run.content, state };
      expect(reportSpec({ ...run, content }, result, now)).toBeNull();
      expect(reportSpec(run, { ...result, content }, now)).toBeNull();
    }
    expect(reportSpec(run, result, now + 400)).toBeNull();
    expect(reportSpec(run, { ...result, content: { ...result.content, availableUntil: null } }, now)).toBeNull();
  });

  it('does one fresh owner read per download and never uses a previous answer after deletion or a lost connection', async () => {
    const { run, result } = fixture();
    const until = Date.now() + 60_000;
    run.expiresAt = result.expiresAt = until;
    run.content.availableUntil = until;
    const answers = [
      Response.json(result),
      Response.json({ ...result, runId: 'another' }),
      Response.json({ ...result, content: { ...result.content, state: 'deleted' } }),
      Response.json({ ...result, expiresAt: Date.now() }),
      Response.json({ ...result, reason: revoked }),
      ...[403, 404, 410, 401].map((status) => Response.json({ error: 'denied' }, { status })),
    ];
    const fetch = async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${API_BASE}/swarm/runs/private-run/result`);
      expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      const response = answers.shift();
      if (!response) throw new Error('offline');
      return response;
    };
    const client = createClient({ fetch });
    const read = () => readReport(client, run, new AbortController().signal);
    expect(await read()).toEqual(reportSpec(run, result, Date.now()));
    for (let i = 0; i < 7; i++) expect(await read()).toBeNull();
    expect(await read()).toBe('signed_out');
    expect(await read()).toBeNull();
    expect(answers).toHaveLength(0);
  });

  it('discards the response if the owner navigates away mid-request', async () => {
    const { run, result } = fixture();
    const until = Date.now() + 60_000;
    run.expiresAt = result.expiresAt = until;
    run.content.availableUntil = until;
    const controller = new AbortController();
    const client = createClient({
      fetch: async () => {
        controller.abort();
        return Response.json(result);
      },
    });
    expect(await readReport(client, run, controller.signal)).toBeNull();
  });
});
