import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type EvaluateInput, evaluatePolicy, type InstancePolicy } from '../../src/policy/index.js';
import { addPolicy, openDb, tool } from './fixtures.js';

let db: Awaited<ReturnType<typeof openDb>>;
beforeEach(async () => {
  db = await openDb();
});
afterEach(() => db.close());

const invoke = (overrides: Partial<EvaluateInput> = {}) =>
  evaluatePolicy(db, { subject: 'user-1', action: 'invoke', tool: tool(), now: 2_000, ...overrides });

describe('policy lattice', () => {
  it('lets a deny at any level win over approve and allow', async () => {
    await addPolicy(db, { id: 'p-user', level: 'user', target: '*', action: 'invoke', effect: 'allow' });
    await addPolicy(db, { id: 'p-conn', level: 'connection', target: 'conn-1', action: 'invoke', effect: 'approve' });
    await addPolicy(db, { id: 'p-tool', level: 'tool', target: 'conn-1/search', action: 'invoke', effect: 'deny' });
    expect(await invoke()).toEqual({ effect: 'deny', reason: 'policy_deny', matched: ['p-tool'] });
  });

  it('applies instance denies over user allows', async () => {
    await addPolicy(db, { id: 'p-user', level: 'user', target: '*', action: 'invoke', effect: 'allow' });
    const instancePolicies: InstancePolicy[] = [{ id: 'i-1', target: 'conn-1', action: 'invoke', effect: 'deny' }];
    expect(await invoke({ instancePolicies })).toMatchObject({ effect: 'deny', matched: ['i-1'] });
  });

  it('requires approval when any level says approve, even for a read tool', async () => {
    await addPolicy(db, { id: 'p-tool', level: 'tool', target: 'conn-1/search', action: 'invoke', effect: 'allow' });
    await addPolicy(db, { id: 'p-user', level: 'user', target: '*', action: 'invoke', effect: 'approve' });
    expect(await invoke()).toEqual({ effect: 'approval_required', reason: 'policy_approve', matched: ['p-user'] });
  });

  it('lets an explicit allow override the risk default for a write tool', async () => {
    const write = tool({ risk: 'write', annotations: null });
    expect(await invoke({ tool: write })).toMatchObject({ effect: 'approval_required', reason: 'risk_write' });
    await addPolicy(db, { id: 'p-tool', level: 'tool', target: 'conn-1/search', action: 'invoke', effect: 'allow' });
    expect(await invoke({ tool: write })).toEqual({ effect: 'allow', reason: 'policy_allow', matched: ['p-tool'] });
  });

  it('applies environment rules only for the environment a call is sent in, deny still winning', async () => {
    await addPolicy(db, {
      id: 'p-env',
      level: 'environment',
      target: 'conn-1/env-dev',
      action: 'invoke',
      effect: 'deny',
    });
    await addPolicy(db, {
      id: 'p-ask',
      level: 'environment',
      target: 'conn-1/env-stg',
      action: 'invoke',
      effect: 'approve',
    });
    await addPolicy(db, {
      id: 'p-other',
      level: 'environment',
      target: 'conn-2/env-dev',
      action: 'invoke',
      effect: 'deny',
    });
    await addPolicy(db, { id: 'p-tool', level: 'tool', target: 'conn-1/search', action: 'invoke', effect: 'allow' });
    // Without an environment, no environment rule matches.
    expect(await invoke()).toEqual({ effect: 'allow', reason: 'policy_allow', matched: ['p-tool'] });
    expect(await invoke({ environmentId: 'env-dev' })).toEqual({
      effect: 'deny',
      reason: 'policy_deny',
      matched: ['p-env'],
    });
    expect(await invoke({ environmentId: 'env-stg' })).toEqual({
      effect: 'approval_required',
      reason: 'policy_approve',
      matched: ['p-ask'],
    });
    expect(await invoke({ environmentId: 'env-prod' })).toMatchObject({ effect: 'allow' });
  });

  it('ignores rules for other targets and actions', async () => {
    await addPolicy(db, { id: 'a', level: 'tool', target: 'conn-1/other', action: 'invoke', effect: 'deny' });
    await addPolicy(db, { id: 'b', level: 'connection', target: 'conn-2', action: 'invoke', effect: 'deny' });
    await addPolicy(db, { id: 'c', level: 'user', target: '*', action: 'discover', effect: 'deny' });
    await addPolicy(db, { id: 'd', level: 'user', target: 'conn-1', action: 'invoke', effect: 'deny' });
    expect(await invoke()).toMatchObject({ effect: 'allow' });
  });

  it('fails closed on an unrecognised stored effect', async () => {
    await addPolicy(db, { id: 'p-bad', level: 'user', target: '*', action: 'invoke', effect: 'allow-all' });
    expect(await invoke()).toEqual({ effect: 'deny', reason: 'policy_invalid', matched: ['p-bad'] });
  });

  it('allows discover unless denied, regardless of approve rules or tool state', async () => {
    const discover = { action: 'discover' as const, tool: tool({ enabled: 0, risk: 'destructive' }) };
    await addPolicy(db, { id: 'p-a', level: 'user', target: '*', action: 'discover', effect: 'approve' });
    expect(await invoke(discover)).toEqual({ effect: 'allow', reason: 'discover_allowed' });
    await addPolicy(db, { id: 'p-d', level: 'connection', target: 'conn-1', action: 'discover', effect: 'deny' });
    expect(await invoke(discover)).toMatchObject({ effect: 'deny', reason: 'policy_deny', matched: ['p-d'] });
  });
});

describe('tool state gates', () => {
  it('denies a disabled tool before any allow policy', async () => {
    await addPolicy(db, { id: 'p', level: 'tool', target: 'conn-1/search', action: 'invoke', effect: 'allow' });
    expect(await invoke({ tool: tool({ enabled: 0 }) })).toEqual({ effect: 'deny', reason: 'tool_disabled' });
  });

  it('quarantines fingerprint drift and unapproved fingerprints', async () => {
    expect(await invoke({ tool: tool({ fingerprint: 'fp-2' }) })).toMatchObject({ reason: 'schema_drift' });
    expect(await invoke({ tool: tool({ approved_fingerprint: null }) })).toMatchObject({ reason: 'schema_drift' });
    expect(await invoke({ tool: tool({ state: 'quarantined' }) })).toMatchObject({ reason: 'schema_drift' });
  });

  it('denies a stale catalog by state or by age', async () => {
    expect(await invoke({ tool: tool({ state: 'stale' }) })).toEqual({ effect: 'deny', reason: 'catalog_stale' });
    expect(await invoke({ maxCatalogAgeMs: 500 })).toEqual({ effect: 'deny', reason: 'catalog_stale' });
    expect(await invoke({ maxCatalogAgeMs: 5_000 })).toMatchObject({ effect: 'allow' });
  });
});

describe('risk defaults', () => {
  it('allows reads and flags hinted reads', async () => {
    expect(await invoke()).toEqual({ effect: 'allow', reason: 'risk_read_hinted' });
    expect(await invoke({ tool: tool({ annotations: null }) })).toEqual({ effect: 'allow', reason: 'risk_read' });
  });

  it('requires approval for write, destructive and unknown risk', async () => {
    for (const risk of ['write', 'destructive', 'unknown']) {
      expect(await invoke({ tool: tool({ risk, annotations: null }) })).toEqual({
        effect: 'approval_required',
        reason: `risk_${risk}`,
      });
    }
  });

  it('classifies from annotations when the stored risk is not a known class', async () => {
    const annotations = JSON.stringify({ destructiveHint: true });
    expect(await invoke({ tool: tool({ risk: '', annotations }) })).toMatchObject({ reason: 'risk_destructive' });
    expect(await invoke({ tool: tool({ risk: '', annotations: null }) })).toMatchObject({ reason: 'risk_unknown' });
  });
});

describe('owner isolation', () => {
  it("never applies another owner's policies", async () => {
    await addPolicy(db, { id: 'x', owner: 'user-2', level: 'user', target: '*', action: 'invoke', effect: 'deny' });
    expect(await invoke()).toMatchObject({ effect: 'allow' });
    await addPolicy(db, { id: 'y', owner: 'user-2', level: 'user', target: '*', action: 'invoke', effect: 'allow' });
    expect(await invoke({ tool: tool({ risk: 'write' }) })).toMatchObject({ effect: 'approval_required' });
  });

  it("denies evaluation of another owner's catalog row as not found", async () => {
    const decision = await invoke({ subject: 'user-2', action: 'discover' });
    expect(decision).toEqual({ effect: 'deny', reason: 'tool_not_found' });
  });
});
