import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { APP_ID, CLIENT_ID, CLIENT_SECRET, type FakeGitHub } from './support/fake-github.js';
import { BRANCH, deliverable, PKCS1, start } from './support/fixture.js';

const APP = fileURLToPath(new URL('../', import.meta.url));

/** Node and the Workers runtime differ in WebCrypto, streams and what a service binding can carry. */
it('works in the Workers runtime over service bindings', { timeout: 120_000 }, async () => {
  const { github, request } = start({ 'large.bin': Buffer.alloc(100_000, 'abc') });
  const { tree, ...wanted } = request({
    'src/total.ts': 'export const total = (a, b) => a + b;\n',
    'large.bin': Buffer.concat([Buffer.alloc(100_000, 'abc'), randomBytes(4 * 1024 * 1024), Buffer.alloc(10)]),
  });
  const upstream = await listen(serve(github));
  const worker = await startWorkers(github.directory, `http://127.0.0.1:${portOf(upstream)}`);
  try {
    const { patch, ...rest } = deliverable({ ...wanted, tree });
    const response = await fetch(worker.url, {
      method: 'POST',
      body: JSON.stringify({ ...rest, patch: Buffer.from(patch).toString('base64') }),
    });
    expect(response.status, worker.log()).toBe(200);
    expect(await response.json()).toMatchObject({
      resolved: { ok: true, target: wanted.target, issue: { title: 'Total is wrong' } },
      refused: { ok: false, reason: 'stopped' },
      broken: { ok: false, reason: 'stopped' },
      asked: 2,
      first: { ok: true, created: true, pullRequest: { number: 100, branch: BRANCH, draft: true } },
      again: { ok: true, created: false, pullRequest: { number: 100 } },
      damaged: { ok: false, reason: 'patch_invalid', error: { code: 'checkpoint_invalid' } },
      inspected: { ok: true, ci: 'none' },
      token: github.issuedTokens.at(-1)?.value,
    });
    expect(github.tree(BRANCH)).toBe(tree);
    expect(github.issuedTokens.at(-1)?.permissions).toEqual({ contents: 'read' });

    const codeVerifier = randomBytes(32).toString('base64url');
    const redirectUri = 'https://gateway.example/console/swarm/github';
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const query = new URLSearchParams({ code_challenge: challenge, redirect_uri: redirectUri });
    const code = github.signInAs(501, `https://github.com/login/oauth/authorize?${query}`);
    const signedIn = await fetch(worker.url, {
      method: 'POST',
      body: JSON.stringify({ code, codeVerifier, redirectUri }),
    });
    expect(await signedIn.json()).toMatchObject({
      person: { ok: true, userId: 501, login: 'ada' },
      resolved: { ok: true, installationId: 77, target: wanted.target },
    });
    expect(github.issuedUserTokens).toHaveLength(1);
    expect(github.userTokens.size).toBe(0);
  } finally {
    await worker.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});

function serve(github: FakeGitHub): RequestListener {
  return async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    // The Worker reaches both hosts of GitHub through this one server.
    const host = incoming.url?.startsWith('/login/') ? 'github.com' : 'api.github.com';
    const response = await github.send(
      new Request(`https://${host}${incoming.url}`, {
        method: incoming.method ?? 'GET',
        headers: incoming.headers as Record<string, string>,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  };
}

async function startWorkers(directory: string, upstream: string) {
  const reserved = await listen();
  const port = portOf(reserved);
  await new Promise((resolve) => reserved.close(resolve));
  const config = (name: string, main: string, more: object) => {
    const path = join(directory, `${name}.json`);
    const content = { name, main: join(APP, 'test/support', main), compatibility_date: '2026-11-01', ...more };
    writeFileSync(path, JSON.stringify(content));
    return path;
  };
  const caller = config('caller', 'caller-worker.ts', {
    services: [
      { binding: 'GITHUB', service: 'github', entrypoint: 'GitHubDelivery' },
      { binding: 'CONNECTION', service: 'github', entrypoint: 'GitHubConnection' },
      { binding: 'CREDENTIALS', service: 'github', entrypoint: 'RepositoryCredentials' },
    ],
  });
  const worker = config('github', 'github-worker.ts', {
    vars: {
      UPSTREAM: upstream,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: PKCS1,
      GITHUB_APP_CLIENT_ID: CLIENT_ID,
      GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    },
  });
  const { CLOUDFLARE_API_TOKEN: _, CLOUDFLARE_ACCOUNT_ID: __, ...env } = process.env;
  const args = ['exec', 'wrangler', 'dev', '-c', caller, '-c', worker, '--port', String(port)];
  const child = spawn('pnpm', [...args, '--inspector-port', '0', '--persist-to', directory], {
    cwd: APP,
    env: { ...env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (log += chunk));
  const url = `http://127.0.0.1:${port}`;
  const close = async () => {
    if (child.exitCode === null && child.pid) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      process.kill(-child.pid, 'SIGTERM');
      await exited;
    }
    for (const path of [caller, worker]) rmSync(path, { force: true });
  };
  for (const end = Date.now() + 60_000; !(await fetch(url).catch(() => null))?.ok; ) {
    if (child.exitCode !== null || Date.now() > end) {
      await close();
      throw new Error(`wrangler dev did not start:\n${log}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { url, log: () => log, close };
}

function listen(listener?: RequestListener): Promise<Server> {
  return new Promise((resolve) => {
    const server = createServer(listener).listen(0, '127.0.0.1', () => resolve(server));
  });
}

function portOf(server: Server): number {
  return (server.address() as AddressInfo).port;
}
