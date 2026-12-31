import { describe, expect, it } from 'vitest';
import { SSH_ERRORS } from '../src/modules/ssh/errors.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import { ensureSchema } from '../src/store/sql.js';
import { KEYRING } from './gateway/gateway-harness.js';
import { connectClient, createTestApp } from './helpers.js';

// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever a call answers
type Answer = Record<string, any>;
const env = {
  MODULES: 'gateway,ssh',
  DATA_ENCRYPTION_KEYS: KEYRING,
  CONSOLE_OAUTH_CLIENT_ID: 'console',
  CONSOLE_ENABLED: 'true',
};
const TASK = 'a'.repeat(64);
const target = {
  targetId: 'box',
  alias: 'Checkout',
  environment: 'staging',
  os: 'Linux',
  hostKey: `SHA256:${'A'.repeat(43)}`,
  roots: [{ rootId: 'logs', read: true, write: false, export: false }],
  taskDigests: { 'task.reindex': TASK },
  actions: [
    { actionId: 'system.summary' },
    { actionId: 'task.reindex' },
    { actionId: 'service.restart', services: ['web', 'worker'] },
  ],
};

const b64url = (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

/** A paired, active runner with one grant for the agent, plus the calls a test makes against it. */
async function setup() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const { issuer, fetchApp } = await createTestApp(env, { db });
  const consoleToken = (claims: Record<string, unknown> = {}) =>
    issuer.sign({ client_id: 'console', scope: 'ssh:manage ssh:approve', grant_id: 'console-grant', ...claims });
  const api = async (path: string, body?: object, token?: string) => {
    const res = await fetchApp(`https://gw.test/api/v1/ssh${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token ?? (await consoleToken())}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as Answer };
  };
  const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const key = b64url(await crypto.subtle.exportKey('raw', keys.publicKey));
  const runner = async (op: string, body: object) => {
    const stamp = Math.floor(Date.now() / 1000);
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(24)).buffer);
    const raw = JSON.stringify(body);
    const message = new TextEncoder().encode(['ak-ssh-v1', op, stamp, nonce, raw].join('\n'));
    const proof = await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, message);
    const res = await fetchApp(`https://gw.test/api/v1/ssh/runner/${op}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-SSH-Key': key,
        'X-SSH-Time': String(stamp),
        'X-SSH-Nonce': nonce,
        'X-SSH-Signature': b64url(proof),
      },
      body: raw,
    });
    return (await res.json()) as Answer;
  };
  const { code } = (await api('/pair', {})).data;
  const { runnerId } = await runner('pair', { code, targets: [target] });
  await api('/runners', { runnerId, action: 'activate' });
  await api('/grants', {
    targetId: 'box',
    clientId: 'client-1',
    actions: ['system.summary', 'task.reindex', 'service.restart'],
    services: ['web'],
    read: ['logs'],
    write: [],
    export: [],
    expiresAt: Date.now() + 3600000,
  });
  const agent = await connectClient(
    fetchApp,
    await issuer.sign({ scope: 'ssh:discover ssh:run ssh:files:read', grant_id: 'agent-grant' }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const out = await agent.callTool({ name, arguments: args });
    if (!out.isError) return out.structuredContent as Answer;
    return JSON.parse((out.content as { text: string }[])[0]?.text ?? '{}') as Answer;
  };
  const grant = async () => (await api('')).data.grants[0];
  const allow = async (actionId: string, serviceId?: string, approved = true) => {
    const g = await grant();
    const choice = g.preapprovals.find(
      (c: { actionId: string; serviceId?: string }) => c.actionId === actionId && c.serviceId === serviceId,
    );
    return api('/preapprovals', {
      grantId: g.grantId,
      actionId,
      ...(serviceId ? { serviceId } : {}),
      definition: choice?.definition,
      approved,
    });
  };
  const run = async (outcome: object) => {
    const offer = await runner('poll', {});
    await runner('confirm', offer);
    await runner('result', { ...offer, ...outcome });
    return offer.jobId as string;
  };
  return { db, api, runner, run, call, grant, allow, consoleToken, fetchApp, issuer, agent };
}
const restart = { targetId: 'box', actionId: 'service.restart', params: { serviceId: 'web' } };
const restarted = { status: 'succeeded', result: { verified: true, before: 'running', after: 'running' } };

describe('SSH jobs', () => {
  it('says what happened and what to do for each refusal, without host details', async () => {
    const { call, api, issuer, agent } = await setup();
    const answers = [
      await call('ssh_run_action', { targetId: 'box', actionId: 'disk.usage' }),
      await call('ssh_read_file', { targetId: 'box', rootId: 'other', path: 'a' }),
      await call('ssh_read_file', { targetId: 'box', rootId: 'logs', path: '.' }),
      await call('ssh_get_target', { targetId: 'nope' }),
      await call('ssh_get_job', { jobId: 'ssh_nope' }),
    ];
    expect(answers.map((a) => a.error.code)).toEqual([
      'action_denied',
      'path_denied',
      'invalid_path',
      'target_not_found',
      'job_not_found',
    ]);
    for (const { error } of answers) {
      expect(error.remediation).toBe(SSH_ERRORS[error.code as keyof typeof SSH_ERRORS].remediation);
      expect(error.message).not.toContain('could not proceed');
    }
    const words = Object.values(SSH_ERRORS).map((e) => e.message);
    expect(new Set(words).size).toBe(words.length);
    const refused = await api('/pair', {}, await issuer.sign({ scope: 'ssh:manage', grant_id: 'x' }));
    expect(refused.data).toMatchObject({ code: 'separation_of_duties' });
    expect(refused.data.message).toContain(refused.data.remediation);
    await agent.close();
  });

  it('hands back a link and a deadline, waits for the result, and needs no key to preview', async () => {
    const { call, api, run, agent } = await setup();
    expect(await call('ssh_run_action', { ...restart, dryRun: true })).toMatchObject({
      status: 'preview',
      approvalRequired: true,
    });
    const pending = await call('ssh_run_action', restart);
    expect(pending).toMatchObject({
      status: 'pending_approval',
      approvalUrl: `https://gw.test/console/ssh/requests/${pending.jobId}`,
    });
    expect(Date.parse(pending.expiresAt)).toBeGreaterThan(Date.now());
    expect(pending.nextStep).toContain('approvalUrl');
    // Without a key, the same request is the same open job, also when two arrive at once.
    expect((await call('ssh_run_action', restart)).jobId).toBe(pending.jobId);
    const waited = Date.now();
    expect((await call('ssh_get_job', { jobId: pending.jobId, waitMs: 300 })).status).toBe('pending_approval');
    expect(Date.now() - waited).toBeGreaterThanOrEqual(290);
    const waiting = call('ssh_get_job', { jobId: pending.jobId, waitMs: 20000 });
    await api('/decide', { jobId: pending.jobId, decision: 'approve' });
    await run(restarted);
    expect(await waiting).toMatchObject({ status: 'succeeded', verification: { verified: true } });
    // Once it has finished, the same words are a new request, and it asks again.
    const again = await Promise.all([call('ssh_run_action', restart), call('ssh_run_action', restart)]);
    expect(again[0]?.jobId).not.toBe(pending.jobId);
    expect(again[1]?.jobId).toBe(again[0]?.jobId);
    await agent.close();
  });

  it('runs a pre-approved action without asking until the owner takes it back', async () => {
    const { db, call, api, run, runner, grant, allow, agent } = await setup();
    expect((await grant()).preapprovals.map((c: { approved: boolean }) => c.approved)).toEqual([false, false]);
    expect((await allow('service.restart', 'web')).status).toBe(200);
    expect((await grant()).preapprovals).toContainEqual(
      expect.objectContaining({ actionId: 'service.restart', serviceId: 'web', approved: true }),
    );
    const listed = (await call('ssh_list_targets')).targets[0].actions;
    expect(listed).toContainEqual(expect.objectContaining({ preApprovedServices: ['web'] }));
    expect(await call('ssh_run_action', { ...restart, dryRun: true })).toMatchObject({
      approvalRequired: false,
      preApproved: true,
    });
    expect((await call('ssh_run_action', restart)).error.code).toBe('idempotency_key_required');
    // The other task still asks.
    const task = await call('ssh_run_action', { targetId: 'box', actionId: 'task.reindex' });
    expect(task.status).toBe('pending_approval');
    const first = await call('ssh_run_action', { ...restart, idempotencyKey: 'intent-0001' });
    expect(first).toMatchObject({ status: 'queued', preApproved: true });
    expect(first.approvalUrl).toBeUndefined();
    // A second one while the first is open asks a person.
    const second = await call('ssh_run_action', { ...restart, idempotencyKey: 'intent-0002' });
    expect(second.status).toBe('pending_approval');
    await api('/decide', { jobId: second.jobId, decision: 'deny' });
    await run(restarted);
    const done = await call('ssh_get_job', { jobId: first.jobId });
    expect(done).toMatchObject({ status: 'succeeded', receipt: { decision: 'preapproved', decidedBy: 'console' } });
    const audit = await db
      .prepare("SELECT action FROM audit_events WHERE action LIKE 'ssh.preapproval.%' ORDER BY at")
      .all();
    expect(audit.results).toEqual([{ action: 'ssh.preapproval.create' }]);

    // Queued and not yet sent: taking the approval back stops it.
    const queued = await call('ssh_run_action', { ...restart, idempotencyKey: 'intent-0003' });
    expect(queued.status).toBe('queued');
    expect((await allow('service.restart', 'web', false)).status).toBe(200);
    expect(await runner('poll', {})).toEqual({});
    expect((await call('ssh_get_job', { jobId: queued.jobId })).status).toBe('cancelled');
    expect((await call('ssh_run_action', { ...restart, idempotencyKey: 'intent-0004' })).status).toBe(
      'pending_approval',
    );
    await agent.close();
  });

  it('asks again after an unknown outcome or a changed definition, and never runs while stopped', async () => {
    const { db, call, api, run, allow, agent } = await setup();
    const task = { targetId: 'box', actionId: 'task.reindex' };
    await allow('task.reindex');
    await call('ssh_run_action', { ...task, idempotencyKey: 'intent-0001' });
    await run({ status: 'outcome_unknown', code: 'outcome_unknown' });
    expect((await call('ssh_run_action', { ...task, idempotencyKey: 'intent-0002' })).status).toBe('pending_approval');
    await db.prepare("UPDATE ssh_jobs SET status='succeeded'").run();
    await db.prepare("UPDATE ssh_preapprovals SET definition='0'").run();
    expect((await call('ssh_run_action', { ...task, idempotencyKey: 'intent-0003' })).status).toBe('pending_approval');
    await db.prepare("UPDATE ssh_jobs SET status='succeeded'").run();
    expect((await allow('task.reindex')).status).toBe(200);
    expect((await call('ssh_run_action', { ...task, idempotencyKey: 'intent-0005' })).status).toBe('queued');
    await db.prepare("UPDATE ssh_jobs SET status='succeeded'").run();
    await db.prepare('INSERT INTO owner_stops(owner,stopped_at) VALUES (?,?)').bind('user-1', Date.now()).run();
    expect((await call('ssh_run_action', { ...task, idempotencyKey: 'intent-0004' })).error.code).toBe(
      'target_not_found',
    );
    expect((await api('')).status).toBe(200);
    await agent.close();
  });

  it('lets only the owner in the console pre-approve, only fixed actions, and only as reviewed', async () => {
    const { api, grant, consoleToken, issuer, agent } = await setup();
    const g = await grant();
    const choice = g.preapprovals.find((c: { actionId: string }) => c.actionId === 'task.reindex');
    const body = { grantId: g.grantId, actionId: 'task.reindex', definition: choice.definition, approved: true };
    for (const token of [
      await issuer.sign({ scope: 'ssh:manage ssh:approve', grant_id: 'x' }),
      await consoleToken({ scope: 'ssh:manage' }),
      await consoleToken({ scope: 'ssh:manage ssh:approve ssh:run' }),
      await consoleToken({ grant_id: undefined }),
    ])
      expect((await api('/preapprovals', body, token)).status).toBe(403);
    for (const bad of [
      { actionId: 'system.summary' },
      { actionId: 'service.restart' },
      { actionId: 'ssh_upload_file' },
      { definition: undefined },
    ])
      expect((await api('/preapprovals', { ...body, ...bad })).status).toBe(400);
    expect((await api('/preapprovals', { ...body, definition: 'f'.repeat(64) })).data.code).toBe('definition_changed');
    expect((await api('/preapprovals', { ...body, actionId: 'service.restart', serviceId: 'worker' })).data.code).toBe(
      'right_not_offered',
    );
    expect((await grant()).preapprovals.every((c: { approved: boolean }) => !c.approved)).toBe(true);
    await agent.close();
  });
});
