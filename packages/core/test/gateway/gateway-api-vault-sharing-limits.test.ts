import { afterEach, describe, expect, it, vi } from 'vitest';
import { payload, recordingDatabase, stoppedClock } from './gateway-harness.js';
import { PUBLIC_ADDRESS, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * Share limits (ADR 0039) that must hold as configured: parameter constraints that could never
 * apply are refused when saved, body fields can be constrained, and each count window counts a call
 * once.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault sharing: parameter constraints', () => {
  const refused: Array<[string, Record<string, unknown>]> = [
    ['an argument the operation does not have', { get_user: { idd: { enum: ['1'] } } }],
    ['number bounds on a string argument', { get_user: { id: { maximum: 10 } } }],
    ['a string keyword on an integer body field', { create_item: { 'body.qty': { pattern: '^1$' } } }],
    ['maxItems on an argument that is not an array', { get_user: { id: { maxItems: 1 } } }],
    ['an enum value of another type than the argument', { get_user: { id: { enum: [1] } } }],
    ['string and number keywords together', { create_item: { 'body.label': { pattern: 'a', minimum: 1 } } }],
    ['a dotted name outside the body', { get_user: { 'id.part': { enum: ['1'] } } }],
    ['a body field the body does not declare', { create_item: { 'body.missing': { enum: ['x'] } } }],
    ['a nested body path', { create_item: { 'body.label.inner': { enum: ['x'] } } }],
    ['an operation the collection does not have', { delete_all: { id: { enum: ['1'] } } }],
  ];
  for (const [label, parameters] of refused) {
    it(`refuses ${label} when the limits are saved`, async () => {
      const h = await sharingSetup();
      const ws = await sharedWorkspace(h);
      const saved = await ws.limits({ parameters });
      expect(saved.status).toBe(400);
      expect(saved.json.error).toBe('invalid_limits');
    });
  }

  it('refuses a constraint on an operation the share does not cover', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h, { operations: ['get_user', 'whoami'] });
    const saved = await ws.limits({ parameters: { create_item: { 'body.label': { enum: ['ok'] } } } });
    expect(saved.status).toBe(400);
    expect(saved.json.error).toBe('invalid_limits');
  });

  it('enforces a constraint on a top-level body field before anything is sent', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    const saved = await ws.limits({
      parameters: { create_item: { 'body.label': { enum: ['ok'] }, 'body.tags': { maxItems: 1, pattern: '^t' } } },
    });
    expect(saved.status).toBe(200);
    for (const body of [{ label: 'not-allowed' }, { label: 'ok', tags: ['t1', 't2'] }, { label: 'ok', tags: ['x'] }]) {
      const refusedCall = payload(await h.call('alice', 'create_item', { body }));
      expect(refusedCall.error).toMatchObject({ code: 'share_limit_exceeded', limit: 'parameter' });
    }
    expect(h.sent()).toHaveLength(0);
    // Within the constraints the write passes the share's checks and waits for an approver.
    const args = { body: { label: 'ok', tags: ['t1'] } };
    const held = payload(await h.call('alice', 'create_item', args));
    expect(held.status).toBe('approval_required');
    expect((await ws.decide('carol', held.approvalId)).status).toBe(200);
    const sent = await h.call('alice', 'create_item', args, { approvalId: held.approvalId });
    expect(sent.isError ?? false).toBe(false);
    expect(h.sent()).toHaveLength(1);
  });

  it('refuses a value of another type than a stored constraint bounds, instead of letting it through', async () => {
    const h = await sharingSetup();
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    // A limits document stored before constraints were checked against the operation's schema.
    await h.db
      .prepare('UPDATE api_workspace_shares SET limits = ? WHERE id = ?')
      .bind(JSON.stringify({ parameters: { get_user: { id: { maximum: 10 } } } }), ws.shareId)
      .run();
    const result = payload(await h.call('alice', 'get_user', { id: '999' }));
    expect(result.error).toMatchObject({ code: 'share_limit_exceeded', limit: 'parameter' });
    expect(h.sent()).toHaveLength(0);
  });
});

describe('API Vault sharing: count windows', () => {
  it('counts a call once in each of two windows of the same length and scope', async () => {
    const h = await sharingSetup({ moduleOptions: { now: stoppedClock() } });
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    const saved = await ws.limits({
      count: [
        { max: 2, windowSeconds: 3600, per: 'member' },
        { max: 5, windowSeconds: 3600, per: 'member' },
      ],
    });
    expect(saved.status).toBe(200);
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await h.call('alice', 'whoami');
      outcomes.push(result.isError ? String(payload(result).error.limit) : 'ok');
    }
    expect(outcomes).toEqual(['ok', 'ok', 'count']);
    expect(h.sent()).toHaveLength(2);
  });
});

describe('API Vault sharing: unsent calls', () => {
  it('gives the counters back when the SSRF guard refuses the destination at send time', async () => {
    const h = await sharingSetup({ moduleOptions: { now: stoppedClock() } });
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    const saved = await ws.limits({
      rate: { perMinute: 1, per: 'member' },
      count: [{ max: 1, windowSeconds: 3600, per: 'member' }],
      cost: { budget: 1, windowSeconds: 3600, per: 'member' },
    });
    expect(saved.status).toBe(200);
    h.resolved.address = '10.0.0.7';
    const blocked = payload(await h.call('alice', 'whoami'));
    expect(blocked.error.code).toBe('blocked_destination');
    expect(h.sent()).toHaveLength(0);
    h.resolved.address = PUBLIC_ADDRESS;
    const sent = await h.call('alice', 'whoami');
    expect(sent.isError ?? false).toBe(false);
    expect(h.sent()).toHaveLength(1);
    expect(payload(await h.call('alice', 'whoami')).error).toMatchObject({ code: 'share_limit_exceeded' });
  });
});

describe('API Vault sharing: workspace approval queries', () => {
  it('reads a workspace approval queue through the approvals owner index, never a full scan', async () => {
    let recorded: ReturnType<typeof recordingDatabase> | undefined;
    const h = await sharingSetup({
      wrapDb: (db) => {
        recorded = recordingDatabase(db);
        return recorded.db;
      },
    });
    const ws = await sharedWorkspace(h);
    await ws.setCredential('alice');
    const held = payload(await h.call('alice', 'create_item', { body: { label: 'x' } }));
    expect(held.status).toBe('approval_required');
    const carol = await h.manage('carol');
    const before = recorded?.log.length ?? 0;
    expect((await h.api('GET', `/api-workspaces/${ws.id}/approvals`, carol)).status).toBe(200);
    expect((await h.api('GET', `/api-workspaces/${ws.id}/approvals/${held.approvalId}`, carol)).status).toBe(200);
    expect((await ws.decide('carol', held.approvalId)).status).toBe(200);
    const queries = (recorded?.log.slice(before) ?? []).filter(
      (query) => /\bapprovals\b/.test(query.sql) && /^\s*(SELECT|UPDATE)/i.test(query.sql),
    );
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      const { results } = await h.db
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .bind(...query.values)
        .all<{ detail: string }>();
      const plan = results.map((row) => row.detail).join('\n');
      expect(plan, query.sql).not.toMatch(/SCAN approvals\b/);
    }
  });
});
