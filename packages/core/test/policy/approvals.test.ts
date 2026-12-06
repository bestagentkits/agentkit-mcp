import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/verifier.js';
import {
  type ApprovalRequest,
  type ApprovalService,
  argsDigest,
  canonicalJson,
  createApprovalService,
  DEFAULT_APPROVAL_TTL_MS,
} from '../../src/policy/index.js';
import { openDb } from './fixtures.js';

let db: Awaited<ReturnType<typeof openDb>>;
let clock: number;
let approvals: ApprovalService;
let request: ApprovalRequest;

const human = (overrides: Partial<Principal> = {}): Principal => ({
  subject: 'user-1',
  clientId: 'dashboard',
  kind: 'user',
  scopes: ['mcp:manage'],
  expiresAt: 0,
  ...overrides,
});

beforeEach(async () => {
  db = await openDb();
  clock = 1_000_000;
  approvals = createApprovalService(db, { now: () => clock });
  request = {
    owner: 'user-1',
    requesterClientId: 'agent',
    connectionId: 'conn-1',
    toolName: 'send_email',
    fingerprint: 'fp-1',
    argsDigest: await argsDigest({ to: 'a@example.test', body: 'hi' }),
  };
});
afterEach(() => db.close());

const tupleOf = (r: ApprovalRequest) => ({
  connectionId: r.connectionId,
  toolName: r.toolName,
  fingerprint: r.fingerprint,
  argsDigest: r.argsDigest,
  requesterClientId: r.requesterClientId,
});

async function approved(): Promise<string> {
  const id = await approvals.requestApproval(request);
  expect(await approvals.decideApproval(id, human(), 'approved')).toMatchObject({ ok: true });
  return id;
}

describe('argsDigest', () => {
  it('hashes canonical JSON independent of key order and whitespace', async () => {
    expect(canonicalJson({ b: [1, { d: null, c: 'x' }], a: true, u: undefined })).toBe(
      '{"a":true,"b":[1,{"c":"x","d":null}]}',
    );
    expect(await argsDigest({ b: 1, a: 2 })).toBe(await argsDigest({ a: 2, b: 1 }));
    expect(await argsDigest({ a: 1 })).not.toBe(await argsDigest({ a: '1' }));
    expect(await argsDigest({})).toBe('sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  });

  it('rejects values without a faithful JSON form', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const value of [Number.NaN, 1n, undefined, cyclic]) await expect(argsDigest(value)).rejects.toThrow(TypeError);
  });
});

describe('requestApproval', () => {
  it('creates a pending row with the default ten minute expiry and reuses it for the same tuple', async () => {
    const id = await approvals.requestApproval(request);
    expect(await approvals.requestApproval(request)).toBe(id);
    expect(await approvals.get('user-1', id)).toMatchObject({
      status: 'pending',
      expiresAt: clock + DEFAULT_APPROVAL_TTL_MS,
      requesterClientId: 'agent',
    });
    expect(await approvals.requestApproval({ ...request, argsDigest: 'sha256:other' })).not.toBe(id);
  });

  it('does not reuse an expired pending row', async () => {
    const id = await approvals.requestApproval(request);
    clock += DEFAULT_APPROVAL_TTL_MS;
    expect(await approvals.requestApproval(request)).not.toBe(id);
  });
});

describe('decideApproval', () => {
  it('rejects agent self-approval by the requesting client', async () => {
    const id = await approvals.requestApproval(request);
    expect(await approvals.decideApproval(id, human({ clientId: 'agent' }), 'approved')).toEqual({
      ok: false,
      reason: 'self_approval',
    });
    expect((await approvals.get('user-1', id))?.status).toBe('pending');
  });

  it('rejects any decision by a service, delegated or system principal, even on its own subject', async () => {
    const id = await approvals.requestApproval(request);
    for (const kind of ['service', 'delegated', 'system'] as const) {
      for (const decision of ['approved', 'denied'] as const) {
        expect(await approvals.decideApproval(id, human({ kind, clientId: 'console' }), decision)).toEqual({
          ok: false,
          reason: 'principal_not_allowed',
        });
      }
    }
    expect((await approvals.get('user-1', id))?.status).toBe('pending');
  });

  it('hides approvals of other owners', async () => {
    const id = await approvals.requestApproval(request);
    expect(await approvals.decideApproval(id, human({ subject: 'user-2' }), 'approved')).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(await approvals.get('user-2', id)).toBeNull();
    expect((await approvals.listApprovals('user-2')).items).toEqual([]);
  });

  it('decides only once and never after expiry', async () => {
    const id = await approvals.requestApproval(request);
    const result = await approvals.decideApproval(id, human(), 'denied');
    expect(result).toMatchObject({ ok: true, approval: { status: 'denied', decidedByClientId: 'dashboard' } });
    expect(await approvals.decideApproval(id, human(), 'approved')).toEqual({ ok: false, reason: 'not_pending' });

    const late = await approvals.requestApproval({ ...request, toolName: 'other' });
    clock += DEFAULT_APPROVAL_TTL_MS;
    expect(await approvals.decideApproval(late, human(), 'approved')).toEqual({ ok: false, reason: 'expired' });
  });

  it('with evidence, answers the state its own decision committed, not a later one', async () => {
    const id = await approvals.requestApproval(request);
    // The requester consumes the approval the moment the decision's batch commits.
    const racing = {
      ...db,
      prepare: db.prepare,
      async batch(statements: Parameters<typeof db.batch>[0]) {
        const results = await db.batch(statements);
        await db.prepare("UPDATE approvals SET status = 'consumed' WHERE id = ?").bind(id).run();
        return results;
      },
    };
    const service = createApprovalService(racing, { now: () => clock });
    const result = await service.decideApproval(id, human(), 'approved', {
      sink: sqlAuditSink(db),
      event: { action: 'gateway.approval.decide', outcome: 'success', target: id },
    });
    expect(result).toMatchObject({ ok: true, approval: { id, status: 'approved', decidedByClientId: 'dashboard' } });
    const audit = await db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>();
    expect(audit?.n).toBe(1);
    expect(
      await service.decideApproval(id, human(), 'denied', {
        sink: sqlAuditSink(db),
        event: { action: 'gateway.approval.decide', outcome: 'success', target: id },
      }),
    ).toEqual({ ok: false, reason: 'not_pending' });
  });
});

describe('consumeApproval', () => {
  it('consumes an approved call once and rejects replay', async () => {
    const id = await approved();
    const first = await approvals.consumeApproval(id, 'user-1', tupleOf(request));
    expect(first).toMatchObject({ ok: true, approval: { status: 'consumed', consumedAt: clock } });
    expect(await approvals.consumeApproval(id, 'user-1', tupleOf(request))).toEqual({
      ok: false,
      reason: 'not_approved',
    });
  });

  it('rejects pending, expired and foreign-owner approvals', async () => {
    const pending = await approvals.requestApproval(request);
    expect(await approvals.consumeApproval(pending, 'user-1', tupleOf(request))).toMatchObject({
      reason: 'not_approved',
    });
    const id = await approved();
    expect(await approvals.consumeApproval(id, 'user-2', tupleOf(request))).toMatchObject({ reason: 'not_found' });
    clock += DEFAULT_APPROVAL_TTL_MS;
    expect(await approvals.consumeApproval(id, 'user-1', tupleOf(request))).toMatchObject({ reason: 'expired' });
  });

  it('rejects a different args digest, fingerprint, tool, connection or requesting client', async () => {
    const id = await approved();
    for (const change of [
      { argsDigest: await argsDigest({ to: 'b@example.test', body: 'hi' }) },
      { fingerprint: 'fp-2' },
      { toolName: 'delete_email' },
      { connectionId: 'conn-2' },
      { requesterClientId: 'another-client' },
    ]) {
      expect(await approvals.consumeApproval(id, 'user-1', { ...tupleOf(request), ...change })).toEqual({
        ok: false,
        reason: 'mismatch',
      });
    }
    expect(await approvals.consumeApproval(id, 'user-1', tupleOf(request))).toMatchObject({ ok: true });
  });

  it('lets exactly one of many concurrent consumers win', async () => {
    const id = await approved();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => approvals.consumeApproval(id, 'user-1', tupleOf(request))),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });
});

describe('listApprovals', () => {
  it('filters by effective status and paginates newest first', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      clock += 1;
      ids.push(await approvals.requestApproval({ ...request, toolName: `tool-${i}` }));
    }
    await approvals.decideApproval(ids[0] as string, human(), 'approved');
    const first = await approvals.listApprovals('user-1', undefined, { limit: 2 });
    expect(first.items.map((a) => a.id)).toEqual([ids[2], ids[1]]);
    expect(first.nextOffset).toBe(2);
    const second = await approvals.listApprovals('user-1', undefined, { limit: 2, offset: 2 });
    expect(second).toMatchObject({ items: [{ id: ids[0] }], nextOffset: null });
    expect((await approvals.listApprovals('user-1', 'pending')).items).toHaveLength(2);
    expect((await approvals.listApprovals('user-1', 'approved')).items).toHaveLength(1);
    clock += DEFAULT_APPROVAL_TTL_MS;
    expect((await approvals.listApprovals('user-1', 'pending')).items).toHaveLength(0);
    expect((await approvals.listApprovals('user-1', 'expired')).items).toHaveLength(3);
  });
});
