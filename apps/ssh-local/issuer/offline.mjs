// Single-use integration test. Run only inside the disposable local Docker fixture.
import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { acceptance, initialize } from './acceptance.mjs';
import { issuer, resource } from './server.mjs';

const gateway = new URL(resource).origin;
const file = { targetId: 'staging', rootId: 'inbox', path: 'inbox/read.txt' };
const rpcHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function ready() {
  for (let i = 0; i < 90; i++) {
    const response = await fetch(`${gateway}/api/v1/capabilities`).catch(() => null);
    if (response?.ok) return;
    await wait(500);
  }
  throw Error('Offline gateway failed to start');
}

async function stop(child) {
  const exited = once(child, 'exit');
  assert.ok(child.kill());
  await exited;
}

// Use the SQLite backup API. Restore only the snapshot and matching files into a new directory.
// The profile is disposable. Runner identities, tokens and database sidecars stay behind.
async function restoreSnapshot() {
  const archive = '/state/snapshot';
  const restored = '/state/restored';
  mkdirSync(archive);
  mkdirSync(restored);
  const source = new DatabaseSync('/state/local.sqlite', { readOnly: true });
  try {
    await backup(source, `${archive}/local.sqlite`);
  } finally {
    source.close();
  }
  cpSync('/state/files', `${archive}/files`, { recursive: true });
  copyFileSync('/state/keyring', '/state/saved-keyring');
  cpSync(archive, restored, { recursive: true });
  copyFileSync('/state/saved-keyring', `${restored}/keyring`);
  const db = new DatabaseSync(`${restored}/local.sqlite`, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
  const artifacts = readdirSync('/state/files', { recursive: true }).filter((path) =>
    statSync(`/state/files/${path}`).isFile(),
  );
  assert.ok(artifacts.length > 0);
  for (const path of artifacts) {
    assert.ok(readFileSync(`/state/files/${path}`).equals(readFileSync(`${restored}/files/${path}`)));
  }
  return restored;
}

export async function offline(tokens, renew) {
  process.umask(0o077);
  writeFileSync('/state/keyring', JSON.stringify({ local: randomBytes(32).toString('base64') }), { flag: 'wx' });
  const start = (dir) =>
    spawn(process.execPath, ['/gateway/main.js'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {
        AGENTKIT_MCP_HOST: '127.0.0.1',
        PORT: '8787',
        AUTH_MODE: 'required',
        MODULES: 'gateway,ssh',
        MCP_RESOURCE_URL: resource,
        OAUTH_ISSUER: issuer,
        OAUTH_JWKS_URL: `${issuer}/jwks`,
        GATEWAY_OWNER_SUBJECT: 'ee208fc6-c71f-48c9-be29-888dfadcea56',
        CONSOLE_ENABLED: 'true',
        CONSOLE_OAUTH_CLIENT_ID: 'ssh-console',
        OBSERVABILITY_ENABLED: 'true',
        DATA_ENCRYPTION_KEYS_FILE: `${dir}/keyring`,
        DATABASE_PATH: `${dir}/local.sqlite`,
        ARTIFACTS_ENABLED: 'true',
        ARTIFACTS_DIR: `${dir}/files`,
      },
    });
  let server = start('/state');
  const manage = async (route = '', body) => {
    const response = await fetch(`${gateway}/api/v1/ssh${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${tokens['ssh-console']}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, 200, `SSH console API ${route} failed (${response.status})`);
    return response.json();
  };
  const rpc = async (method, params) => {
    const native = method === 'skills/list';
    const headers = {
      ...rpcHeaders,
      authorization: `Bearer ${tokens['ssh-agent']}`,
      'mcp-protocol-version': native ? '2026-07-28' : '2025-11-25',
    };
    if (native) headers['mcp-method'] = method;
    const response = await fetch(resource, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: method === 'notifications/initialized' ? undefined : 1,
        method,
        params,
      }),
    });
    if (method === 'notifications/initialized') {
      assert.equal(response.status, 202);
      return;
    }
    assert.equal(response.status, 200, `${method} HTTP ${response.status}`);
    const text = await response.text();
    const data = text.split('\n').find((line) => line.startsWith('data:'));
    const { result } = JSON.parse(data ? data.slice(5) : text);
    assert.ok(result && !result.isError, params.name ?? method);
    return result;
  };
  const tool = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const follow = async ({ jobId }) => {
    for (let i = 0; i < 90; i++) {
      const job = await tool('ssh_get_job', { jobId });
      if (job.status === 'succeeded') return job.result;
      assert.ok(['queued', 'dispatched', 'running', 'executing'].includes(job.status), job.status);
      await wait(500);
    }
    throw Error('Timed out waiting for offline SSH job');
  };
  let runner;
  try {
    await ready();
    assert.ok((await fetch(`${gateway}/console/ssh`)).ok);
    await initialize(rpc);
    assert.equal((await manage()).runners.length, 0);
    assert.equal((await tool('ssh_list_targets', {})).targets.length, 0);
    const { skills } = await rpc('skills/list', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
      },
    });
    for (const id of ['ssh-operations', 'ssh-files']) {
      const skill = skills.find((s) => s.uri.includes(`/${id}/`));
      assert.ok(skill, `${id} not listed`);
      const { uri, digest } = skill.resources.find((r) => r.uri.endsWith('/SKILL.md'));
      const native = await rpc('resources/read', { uri });
      const legacy = await tool('skills_read', { uri });
      assert.ok(native.contents[0].text === legacy.text && legacy.digest === digest);
    }
    console.log('Local OAuth, gateway, SSH console API, native and compatibility Skills passed');
    if (!process.env.SSH_FIXTURE) return;
    if (process.env.SSH_TEST_RECOVERY === '1') {
      await acceptance({
        manage,
        tool,
        clientId: 'ssh-agent',
        gateway,
        fixture: { address: process.env.SSH_FIXTURE, hostKey: process.env.SSH_FIXTURE_PIN },
        runnerPath: '/ssh-runner',
        state: '/state',
        identities: '/etc/agentkit',
        evidence: '/evidence',
        transfer: async ({ targetId, text, artifactId }) => {
          const auth = { authorization: `Bearer ${tokens['ssh-agent']}` };
          const files = `${gateway}/api/v1/ssh/files`;
          const r = artifactId
            ? await fetch(`${files}/${artifactId}`, { headers: auth })
            : await fetch(files, {
                method: 'POST',
                headers: { ...auth, 'x-ssh-target': targetId, 'content-type': 'application/octet-stream' },
                body: text,
              });
          assert.ok(r.ok);
          return artifactId ? r.text() : r.json();
        },
      });
    }
    const config = JSON.parse(readFileSync('/example.json', 'utf8'));
    config.gateway = gateway;
    const target = config.targets[0];
    target.address = process.env.SSH_FIXTURE;
    target.hostKey = process.env.SSH_FIXTURE_PIN;
    target.actions = target.actions.filter((a) => !a.actionId.startsWith('service.'));
    const pair = async (configPath) => {
      writeFileSync(configPath, JSON.stringify(config), { flag: 'wx' });
      const code = await manage('/pair', {});
      const paired = spawnSync('/ssh-runner', ['pair', configPath], {
        input: code.code,
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(paired.status, 0, 'Runner pairing failed');
      const registered = (await manage()).runners[0];
      assert.ok(registered.key && paired.stdout.trim().endsWith(registered.key));
      return registered;
    };
    const configPath = '/state/runner.json';
    const registered = await pair(configPath);
    const runnerId = registered.runnerId;
    await manage('/runners', { runnerId, action: 'activate' });
    await manage('/grants', {
      targetId: 'staging',
      clientId: 'ssh-agent',
      actions: ['system.summary'],
      read: ['inbox'],
      write: ['inbox'],
      export: ['inbox'],
      expiresAt: Date.now() + 300000,
    });
    runner = spawn('/ssh-runner', ['run', configPath], { stdio: 'ignore' });
    const summary = await follow(await tool('ssh_run_action', { targetId: 'staging', actionId: 'system.summary' }));
    assert.ok(summary.verified);
    const read = await follow(await tool('ssh_read_file', file));
    const download = await tool('ssh_download_file', file);
    assert.equal(download.status, 'pending_approval');
    const request = (await manage()).jobs.find((j) => j.jobId === download.jobId);
    assert.ok(request?.plan?.args?.path === file.path);
    await manage('/decide', { jobId: download.jobId, decision: 'approve' });
    const approved = await follow(download);
    const files = `${gateway}/api/v1/ssh/files`;
    const auth = { authorization: `Bearer ${tokens['ssh-agent']}` };
    const bytes = await fetch(`${files}/${approved.artifactId}`, { headers: auth });
    assert.ok(bytes.ok && read.text && (await bytes.text()) === read.text);
    const stage = await fetch(files, {
      method: 'POST',
      headers: { ...auth, 'x-ssh-target': 'staging', 'content-type': 'application/octet-stream' },
      body: 'offline fixture\n',
    });
    assert.ok(stage.ok);
    const artifact = await stage.json();
    const upload = await tool('ssh_upload_file', {
      ...file,
      path: 'inbox/output.txt',
      mode: 'create',
      artifactId: artifact.artifactId,
      idempotencyKey: randomUUID(),
    });
    assert.equal(upload.status, 'pending_approval');
    await manage('/decide', { jobId: upload.jobId, decision: 'approve' });
    const result = await follow(upload);
    assert.ok(result.verified && result.sha256 === artifact.sha256);
    if (process.env.SSH_TEST_RESTORE === '1') {
      await stop(runner);
      // Include a pending request in a synthetic snapshot. The restored gateway must never dispatch it.
      const pending = await tool('ssh_download_file', file);
      assert.equal(pending.status, 'pending_approval');
      await stop(server);
      const restored = await restoreSnapshot();
      await renew();
      server = start(restored);
      await ready();
      const snapshot = await manage();
      assert.ok(snapshot.jobs.some((j) => j.jobId === upload.jobId && j.receipt?.verification?.verified));
      assert.ok(snapshot.jobs.some((j) => j.jobId === pending.jobId && j.plan?.args?.path === file.path));
      // Revoke old access while the old runner is offline, before allowing a new identity to poll.
      await manage('/runners', { runnerId, action: 'revoke' });
      const revoked = await manage();
      assert.equal(revoked.grants.length, 0);
      assert.ok(revoked.jobs.some((j) => j.jobId === pending.jobId && j.status === 'cancelled' && !j.dispatchedAt));
      const path = `${restored}/runner.json`;
      const fresh = await pair(path);
      assert.ok(fresh.key !== registered.key && fresh.runnerId !== runnerId);
      await manage('/runners', { runnerId: fresh.runnerId, action: 'activate' });
      assert.equal((await tool('ssh_list_targets', {})).targets.length, 0);
      await manage('/grants', {
        targetId: 'staging',
        clientId: 'ssh-agent',
        actions: [],
        read: ['inbox'],
        write: [],
        export: [],
        expiresAt: Date.now() + 300000,
      });
      runner = spawn('/ssh-runner', ['run', path], { stdio: 'ignore' });
      const next = await follow(await tool('ssh_read_file', { ...file, path: 'inbox/output.txt' }));
      assert.ok(next.text === 'offline fixture\n');
      const previous = await fetch(`${files}/${approved.artifactId}`, {
        headers: { authorization: `Bearer ${tokens['ssh-agent']}` },
      });
      assert.equal(previous.status, 404);
      await manage('/runners', { runnerId: fresh.runnerId, action: 'revoke' });
      console.log('Backup, clean restore, revocation of stale work, new identity and read-only grant passed');
    } else {
      await manage('/runners', { runnerId, action: 'revoke' });
    }
    assert.equal((await tool('ssh_list_targets', {})).targets.length, 0);
    console.log('Offline OpenSSH action, read, approved export, verified upload and revocation passed');
  } finally {
    runner?.kill();
    server.kill();
  }
}
