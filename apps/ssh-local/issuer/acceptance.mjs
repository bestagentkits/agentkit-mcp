// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
// Same journey on the offline profile and hosted staging. The target, state and
// local counters belong to this disposable test. No operator secrets in output.
import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export async function initialize(rpc) {
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'ssh-acceptance', version: '1' },
    capabilities: {},
  });
  assert.ok(init.protocolVersion === '2025-11-25' && init.capabilities?.tools);
  await rpc('notifications/initialized', {});
}

export async function acceptance({
  manage,
  tool,
  clientId,
  gateway,
  transfer,
  fixture,
  runnerPath,
  state,
  identities,
  evidence,
}) {
  const targetId = `acceptance-${randomUUID()}`;
  const taskDigests = JSON.parse(readFileSync(join(evidence, 'digests.json'), 'utf8'));
  const ids = ['system.summary', 'task.record', 'task.pause'];
  const target = {
    targetId,
    alias: 'Disposable SSH acceptance',
    environment: 'test',
    os: 'Linux',
    ...fixture,
    taskDigests,
    actions: ids.map((actionId) => ({ actionId })),
    roots: [{ rootId: 'project', backend: 'managed', read: true, export: true, write: true, replace: true }],
    helper: { user: 'operations', identityFile: join(identities, 'operations') },
    sftp: { project: { user: 'managed', identityFile: join(identities, 'managed') } },
  };
  const cfg = join(state, 'acceptance.json');
  writeFileSync(cfg, JSON.stringify({ gateway, targets: [target] }), { mode: 0o600, flag: 'wx' });
  const start = () => spawn(runnerPath, ['run', cfg], { stdio: 'ignore' });
  const count = (key) => {
    const path = join(evidence, 'events', key);
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  };
  const read = (jobId) => tool('ssh_get_job', { jobId });
  const decision = (jobId, decision = 'approve') => manage('/decide', { jobId, decision });
  const follow = async (job, expected = 'succeeded') => {
    const until = Date.now() + 90000;
    do {
      const result = await read(job.jobId);
      if (result.status === expected) return result;
      assert.ok(['queued', 'dispatched'].includes(result.status), 'unexpected job status');
      await wait(1300);
    } while (Date.now() < until);
    throw new Error('Timed out waiting for a receipt');
  };
  const action = (actionId) => ({ targetId, actionId, idempotencyKey: randomUUID() });
  const pair = await manage('/pair', {});
  const paired = spawnSync(runnerPath, ['pair', cfg], { input: pair.code, encoding: 'utf8', timeout: 45000 });
  assert.ok(paired.status === 0, 'runner preflight or pairing failed');
  const registered = (await manage()).runners.find((r) => r.targets.some((t) => t.targetId === targetId));
  assert.ok(registered?.key && paired.stdout.trim().endsWith(registered.key) && registered.status === 'pending');
  const { runnerId } = registered;
  let runner;
  try {
    const visible = async () => (await tool('ssh_list_targets', {})).targets.some((t) => t.targetId === targetId);
    assert.ok(!(await visible()));
    await manage('/runners', { runnerId, action: 'activate' });
    assert.ok(!(await visible()));
    const root = ['project'];
    const acl = {
      targetId,
      clientId,
      read: root,
      write: root,
      export: root,
      actions: ids,
      expiresAt: Date.now() + 600000,
    };
    await manage('/grants', acl);
    const destination = async () => (await tool('ssh_get_target', { targetId })).target;
    assert.ok(!(await destination()).roots[0].replace);
    const grant = async () => (await manage()).grants.find((g) => g.targetId === targetId && g.clientId === clientId);
    await manage('/revoke', { grantId: (await grant()).grantId });
    assert.ok(!(await visible()));
    await manage('/grants', { ...acl, replace: root });
    assert.ok((await destination()).roots[0].replace);
    runner = start();
    const diagnostic = async () => follow(await tool('ssh_run_action', { targetId, actionId: 'system.summary' }));
    assert.ok((await diagnostic()).result.verified);
    console.log('PASS pairing, activation, scoped grants, revocation and diagnostics');
    const record = action('task.record');
    const denied = await tool('ssh_run_action', action('task.record'));
    await decision(denied.jobId, 'deny');
    assert.ok((await read(denied.jobId)).status === 'denied');
    const cancel = await tool('ssh_run_action', action('task.record'));
    assert.ok((await tool('ssh_cancel_job', { jobId: cancel.jobId })).status === 'cancelled');
    const job = await tool('ssh_run_action', record);
    const details = (await manage()).jobs.find((x) => x.jobId === job.jobId);
    assert.ok(job.status === 'pending_approval' && details.plan.args.taskDigest === taskDigests['task.record']);
    assert.ok(count('normal') === 0);
    await decision(job.jobId);
    const confirmed = await follow(job);
    assert.ok(confirmed.verification.verified && confirmed.receipt.decision === 'approved' && confirmed.traceId);
    assert.ok((await tool('ssh_run_action', record)).jobId === job.jobId && count('normal') === 1);
    console.log('PASS denial, cancellation, owner approval, execution, verified receipt and deduplication');
    const file = { targetId, rootId: 'project', path: 'report.txt' };
    const listing = await follow(await tool('ssh_list_files', { ...file, path: '.' }));
    assert.ok(listing.result);
    const write = async (text, version, expected) => {
      const artifact = await transfer({ targetId, text });
      const args = {
        ...file,
        artifactId: artifact.artifactId,
        idempotencyKey: randomUUID(),
        ...(version ? { mode: 'replace', expectedVersion: version } : {}),
      };
      const preview = await tool('ssh_upload_file', { ...args, dryRun: true });
      assert.ok(preview.approvalRequired && preview.plan.sourceDigest === artifact.sha256);
      const upload = await tool('ssh_upload_file', args);
      assert.ok(upload.status === 'pending_approval');
      await decision(upload.jobId);
      const result = await follow(upload, expected);
      if (expected === 'failed') assert.ok(result.receipt.code === 'version_conflict');
      else
        assert.ok(
          result.result.sha256 === artifact.sha256 && result.verification.after === (version ? 'replaced' : 'created'),
        );
      return artifact.sha256;
    };
    const original = await write('original\n');
    assert.ok((await follow(await tool('ssh_read_file', file))).result.version === original);
    const next = await write('replacement\n', original);
    await write('stale\n', original, 'failed');
    const download = await tool('ssh_download_file', { ...file, expectedVersion: next });
    assert.ok(download.status === 'pending_approval');
    await decision(download.jobId);
    const exported = await follow(download);
    const body = await transfer({ artifactId: exported.result.artifactId });
    assert.ok(body === 'replacement\n');
    console.log('PASS managed list, create, read, replacement, stale refusal and approved export');

    // Wait for a real effect on the target, then sever the runner before
    // verification. Its new process must recover without a second dispatch.
    const pause = action('task.pause');
    const lost = await tool('ssh_run_action', pause);
    assert.ok(lost.status === 'pending_approval' && count('pause') === 0);
    await decision(lost.jobId);
    for (let i = 0; i < 240 && count('pause') === 0; i++) await wait(100);
    assert.ok(count('pause') === 1, 'target did not observe the approved change');
    const stopped = once(runner, 'exit');
    assert.ok(runner.kill('SIGKILL'));
    await stopped;
    const sent = await read(lost.jobId);
    assert.ok(sent.status === 'dispatched' && sent.receipt.dispatchedAt);
    runner = start();
    assert.ok((await diagnostic()).result.verified);
    await wait(Math.max(0, sent.receipt.deadline - Date.now() + 1200));
    const recovered = await follow(lost, 'outcome_unknown');
    const same = await tool('ssh_run_action', pause);
    assert.ok(same.jobId === lost.jobId && same.status === 'outcome_unknown' && recovered.retryable === false);
    const evidenceJob = (await manage()).jobs.find((j) => j.jobId === lost.jobId);
    assert.ok(
      evidenceJob.status === 'outcome_unknown' &&
        evidenceJob.traceId === lost.traceId &&
        evidenceJob.receipt.certainty === 'unknown',
    );
    assert.ok(count('pause') === 1 && count('normal') === 1);
    await manage('/revoke', { grantId: (await grant()).grantId });
    assert.ok(!(await visible()));
    console.log(
      'PASS runner killed after effect, recovery, independent health, unknown outcome, one change and revocation',
    );
  } finally {
    runner?.kill();
    await manage('/runners', { runnerId, action: 'revoke' });
  }
}
