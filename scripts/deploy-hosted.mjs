// Only the protected main job has these secrets. Keep them out of subprocess environments and arguments.
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { appId, clientId, endpoint, verifyHostedApp } from './lib/hosted-github-app.mjs';

const env = process.env;

async function checkWebhook(secret) {
  const body = JSON.stringify({ zen: 'Swarm deployment check' });
  const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  for (let attempt = 0; attempt < 18; attempt++) {
    const answer = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      body,
      headers: { 'x-github-event': 'ping', 'content-type': 'application/json', 'x-hub-signature-256': signature },
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (answer?.status === 202 && (await answer.json()).reason === 'unsupported_event') {
      console.log('Verified production signed ping (202, ignored). No run started.');
      return true;
    }
    await answer?.body?.cancel().catch(() => {});
    await wait(5000);
  }
  return false;
}

async function deploy() {
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_JOB !== 'deploy-production' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    env.GITHUB_REPOSITORY !== 'bestagentkits/agentkit-mcp'
  )
    throw new Error('Expected protected production deployment.');
  const {
    SWARM_GITHUB_APP_PRIVATE_KEY: key,
    SWARM_GITHUB_APP_CLIENT_SECRET: client,
    SWARM_GITHUB_WEBHOOK_SECRET: hook,
  } = env;
  for (const name of ['SWARM_GITHUB_APP_PRIVATE_KEY', 'SWARM_GITHUB_APP_CLIENT_SECRET', 'SWARM_GITHUB_WEBHOOK_SECRET'])
    delete env[name];
  if (!key || !client || !hook || hook.length < 32)
    throw new Error('Check production App secrets and webhook secret length.');
  await verifyHostedApp(key, hook);
  console.log('Verified production GitHub App identity, private key and webhook destination.');
  const dir = mkdtempSync(join(tmpdir(), 'swarm-deploy-'));
  try {
    const save = (name, values) => {
      const file = join(dir, `${name}.json`);
      writeFileSync(file, JSON.stringify(values), { mode: 0o600, flag: 'wx' });
      return file;
    };
    const files = {
      SWARM_APP_FILE: save('github', {
        GITHUB_APP_ID: appId,
        GITHUB_APP_CLIENT_ID: clientId,
        GITHUB_APP_PRIVATE_KEY: key,
        GITHUB_APP_CLIENT_SECRET: client,
      }),
      SWARM_WEBHOOK_FILE: save('gateway', { SWARM_GITHUB_WEBHOOK_SECRET: hook }),
    };
    const result = spawnSync(process.execPath, ['scripts/deploy.mjs', '--env', 'production'], {
      stdio: 'inherit',
      env: { ...env, ...files },
    });
    if (result.status !== 0) throw new Error('Protected Worker deployment failed.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!(await checkWebhook(hook))) throw new Error('Could not verify the signed production webhook ping.');
}
deploy().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
