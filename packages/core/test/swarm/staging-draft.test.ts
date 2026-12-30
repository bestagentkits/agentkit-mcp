import { swarmError } from '@agentkit-mcp/swarm';
import { expect, it } from 'vitest';
import { previewInternalDraft, stagingDraftInbox } from '../../src/swarm/staging-draft.js';
import { agent, createSwarmHarness, value } from './swarm-harness.js';

async function setup() {
  const h = await createSwarmHarness([{ do: 'hang' }]);
  const { runId } = await h.started();
  const input = {
    action: 'draft.create',
    destination: 'owner.inbox',
    resource: 'fixture',
    runId,
    body: 'private draft',
  };
  const preview = await previewInternalDraft(input);
  const decision = {
    policy: preview.policy,
    owner: 'user-1',
    clientId: 'agent-client',
    grantId: 'grant-1',
    requestId: crypto.randomUUID(),
    digest: preview.digest,
    issuedAt: h.clock.now,
    expiresAt: h.clock.now + 300000,
  };
  const proof = Symbol('verified');
  const seal = async () => 'opaque envelope';
  const options = {
    environment: 'staging' as const,
    db: h.db,
    now: () => h.clock.now,
    verifyOwnerDecision: async (p: unknown) => (p === proof ? decision : null),
    seal,
  };
  const inbox = await stagingDraftInbox(options);
  return { h, input, decision, proof, options, inbox };
}

it('creates only an authorized private draft and reconciles a lost response with the same receipt', async () => {
  const { inbox, input, decision, proof, h } = await setup();
  expect((await inbox.create(proof, input)).ok).toBe(false);
  expect((await inbox.approve(decision, input)).ok).toBe(false);
  expect((await inbox.approve(proof, input)).ok).toBe(true);
  for (const edit of [{ destination: 'outside' }, { body: 'changed' }, { action: 'send' }, { resource: 'different' }])
    expect((await inbox.create(proof, { ...input, ...edit })).ok).toBe(false);
  const [a, b] = await Promise.all([inbox.create(proof, input), inbox.create(proof, input)]);
  expect(a).toMatchObject({ ok: true, draftId: expect.any(String) });
  expect(a).toEqual(b);
  const rows = await h.rows('SELECT * FROM swarm_trial_draft');
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(input.body);
  expect(await inbox.discard('other', decision.requestId)).toBe(false);
  expect(await inbox.discard(decision.owner, decision.requestId)).toBe(true);
  expect((await inbox.approve(proof, input)).ok).toBe(false);
  expect((await inbox.create(proof, input)).ok).toBe(false);
});
it('orders an overlapping resume after a pause whose initial dispatch is delayed', async () => {
  const { h, input, proof, inbox } = await setup();
  expect((await inbox.approve(proof, input)).ok).toBe(true);
  const command = h.link.runtime.command.bind(h.link.runtime);
  let delayed = true;
  h.link.runtime.command = async (access, id, request) => {
    if (request.kind === 'pause' && delayed) {
      delayed = false;
      value(await h.service.control(agent(), input.runId, { action: 'resume', requestId: 'next' }));
    }
    return command(access, id, request);
  };
  const result = value(await h.service.control(agent(), input.runId, { action: 'pause', requestId: 'first' }));
  expect(result.state).not.toBe('paused');
  expect((await inbox.create(proof, input)).ok).toBe(true);
});

it('keeps the draft blocked across a lost pause response until a confirmed resume', async () => {
  const { h, input, proof, inbox } = await setup();
  expect((await inbox.approve(proof, input)).ok).toBe(true);
  const command = h.link.runtime.command.bind(h.link.runtime);
  let blocked = false;
  h.link.runtime.command = async (access, id, request) => {
    const answer = await command(access, id, request);
    if (request.kind !== 'pause' || !answer.ok) return answer;
    h.link.runtime.command = command;
    blocked = !(await inbox.create(proof, input)).ok;
    return { ok: false, error: swarmError('runtime_unavailable', 'Lost pause response') };
  };
  expect((await h.service.control(agent(), input.runId, { action: 'pause' })).ok).toBe(false);
  expect(blocked).toBe(true);
  expect((await inbox.create(proof, input)).ok).toBe(false);
  value(await h.service.control(agent(), input.runId, { action: 'resume' }));
  expect((await inbox.create(proof, input)).ok).toBe(true);
});

it('requires an unpaused run at approval and again when the draft is written', async () => {
  const { h, input, proof, options, inbox } = await setup();
  const state = (value: string) =>
    h.db.prepare('UPDATE swarm_runs SET state=? WHERE id=?').bind(value, input.runId).run();
  await state('paused');
  expect((await inbox.approve(proof, input)).ok).toBe(false);
  await state('active');
  expect((await inbox.approve(proof, input)).ok).toBe(true);
  const interrupted = await stagingDraftInbox({
    ...options,
    seal: async () => {
      await state('paused');
      return 'opaque';
    },
  });
  expect((await interrupted.create(proof, input)).ok).toBe(false);
  expect(await h.rows('SELECT state, sealed FROM swarm_trial_draft')).toEqual([{ state: 'approved', sealed: null }]);
  await state('active');
  expect((await inbox.create(proof, input)).ok).toBe(true);
});

it('fails closed for another owner, a concurrent run stop, and expiry', async () => {
  const { inbox, input, decision, proof, h, options } = await setup();
  decision.owner = 'other';
  expect((await inbox.approve(proof, input)).ok).toBe(false);
  decision.owner = 'user-1';
  expect((await inbox.approve(proof, input)).ok).toBe(true);
  const interrupted = await stagingDraftInbox({
    ...options,
    seal: async () => {
      await h.db.prepare('UPDATE swarm_runs SET owner_paused=1 WHERE id=?').bind(input.runId).run();
      return 'opaque';
    },
  });
  expect((await interrupted.create(proof, input)).ok).toBe(false);
  h.clock.now += 300000;
  expect((await inbox.create(proof, input)).ok).toBe(false);
  expect(await inbox.purge()).toBe(1);
  expect((await h.rows('SELECT * FROM swarm_trial_draft')).length).toBe(0);
});
