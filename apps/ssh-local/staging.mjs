// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
// Launch via test-staging.sh only. Never consume an existing browser profile or API token.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { acceptance, initialize } from './issuer/acceptance.mjs';

const gateway = 'https://staging.mcp.agentkit.best';
const issuer = 'https://staging.agentkit.best';
const resource = `${gateway}/mcp`;
const agentScopes = ['ssh:discover', 'ssh:run', 'ssh:files:read', 'ssh:files:write', 'ssh:files:export', 'skills:read'];
const consoleScopes = ['ssh:manage', 'ssh:approve'];
const preflight = process.argv[2] === '--preflight';
const random = () => randomBytes(32).toString('base64url');
let phase = 'disposable target setup';
function scopes(values, wanted) {
  assert.ok(wanted.every((s) => values.includes(s)));
  assert.ok(values.filter((s) => s.startsWith('ssh:')).every((s) => wanted.includes(s)));
}
async function request(url, options = {}) {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
  assert.ok(res.ok);
  return res;
}

function fixtureConfig() {
  const dir = process.env.SSH_STAGING_DIR;
  assert.ok(dir && process.platform === 'linux');
  const state = join(dir, 'state'),
    identities = join(dir, 'private'),
    evidence = join(dir, 'evidence');
  const runnerPath = join(dir, 'public', 'ssh-runner');
  const fixture = {
    address: `${readFileSync(join(state, 'ip'), 'utf8').trim()}:2222`,
    hostKey: readFileSync(join(state, 'pin'), 'utf8').trim(),
  };
  const cfg = join(state, 'check.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      gateway,
      targets: [
        {
          ...fixture,
          os: 'Linux',
          targetId: 'check',
          alias: 'Acceptance probe',
          environment: 'test',
          helper: { user: 'operations', identityFile: join(identities, 'operations') },
          taskDigests: JSON.parse(readFileSync(join(evidence, 'digests.json'), 'utf8')),
          actions: ['system.summary', 'task.record', 'task.pause'].map((actionId) => ({ actionId })),
          roots: [{ rootId: 'project', backend: 'managed', read: true, write: true, replace: true, export: true }],
          sftp: { project: { user: 'managed', identityFile: join(identities, 'managed') } },
        },
      ],
    }),
    { mode: 0o600, flag: 'wx' },
  );
  const checked = spawnSync(runnerPath, ['check', cfg], { stdio: 'ignore', timeout: 40000 });
  assert.ok(checked.status === 0);
  console.log('PASS private Docker OpenSSH, pinned target, task policy and managed file probes');
  return { gateway, state, identities, evidence, runnerPath, fixture };
}

async function discovery() {
  const metadata = await (await request(`${issuer}/.well-known/oauth-authorization-server`)).json();
  const protectedResource = await (await request(`${gateway}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.ok(protectedResource.resource === resource && protectedResource.authorization_servers.includes(issuer));
  assert.ok(
    metadata.issuer === issuer &&
      metadata.registration_endpoint === `${issuer}/oauth/register` &&
      metadata.authorization_endpoint === `${issuer}/oauth/authorize` &&
      metadata.token_endpoint === `${issuer}/oauth/token` &&
      metadata.revocation_endpoint === `${issuer}/oauth/revoke`,
  );
  for (const info of [metadata, protectedResource]) scopes(info.scopes_supported, agentScopes);
}

async function signIn(context) {
  const page = await context.newPage();
  const login = `${gateway}/console/login`;
  const redirect = page.waitForResponse(login, { timeout: 30000 });
  if (!preflight) console.log('Sign in to the staging test account and review the console consent in Chromium.');
  const [first] = await Promise.all([redirect, page.goto(login, { waitUntil: 'domcontentloaded' })]);
  const auth = new URL(first.headers().location);
  const q = auth.searchParams;
  assert.ok(
    auth.origin === issuer &&
      auth.pathname === '/oauth/authorize' &&
      q.get('redirect_uri') === `${gateway}/console/callback` &&
      q.get('resource') === resource &&
      q.get('code_challenge_method') === 'S256' &&
      q.has('code_challenge') &&
      q.has('state'),
  );
  scopes(q.get('scope').split(' '), consoleScopes);
  if (preflight) {
    assert.ok(atLogin(page));
    console.log('PASS console PKCE and management/approval scopes reached sign-in');
  } else {
    await page.waitForURL(
      (u) => u.origin === gateway && u.pathname.startsWith('/console') && u.pathname !== '/console/callback',
      { timeout: 300000 },
    );
    assert.ok(!new URL(page.url()).searchParams.has('signin_error'));
  }
  return page;
}

function atLogin(page) {
  const url = new URL(page.url());
  return url.origin === issuer && url.pathname === '/oauth/login';
}

// Only the browser accesses the console session. Use the same origin and CSRF checks as the UI.
function consoleCall(page, path = '', body) {
  return page.evaluate(
    async ({ gateway, path, body, consoleScopes }) => {
      if (location.origin !== gateway) throw Error();
      const call = async (route, method = 'GET', session, data) => {
        const response = await fetch(`/console/${route}`, {
          method,
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(30000),
          headers: session ? { 'x-console-csrf': session.csrf, 'content-type': 'application/json' } : {},
          body: data && JSON.stringify(data),
        });
        if (!response.ok) throw Error();
        return response.status === 204 ? null : response.json();
      };
      let { session } = await call('session');
      if (path === 'signout') return call('session', 'DELETE', session);
      if (session.refreshRequired) ({ session } = await call('session/refresh', 'POST', session));
      if (
        !consoleScopes.every((s) => session.scopes.includes(s)) ||
        session.scopes.some((s) => s.startsWith('ssh:') && !consoleScopes.includes(s))
      )
        throw Error();
      return call(`api/v1/ssh${path}`, body ? 'POST' : 'GET', session, body);
    },
    { gateway, path, body, consoleScopes },
  );
}

// Bind before DCR and accept exactly one matching loopback callback. Keep the code out of logs.
async function agentClient(context) {
  const state = random(),
    verifier = random();
  let code;
  const server = createServer((req, res) => {
    const url = new URL(req.url, origin);
    const q = url.searchParams;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (
      req.headers.host !== new URL(origin).host ||
      req.method !== 'GET' ||
      url.origin !== origin ||
      url.pathname !== '/callback' ||
      code ||
      q.get('state') !== state ||
      q.getAll('state').length !== 1 ||
      (q.has('iss') && q.get('iss') !== issuer)
    ) {
      res.writeHead(400).end();
      return;
    }
    code = q.getAll('code').length === 1 && !q.has('error') ? q.get('code') : '';
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Return to the staging test terminal.');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`,
    redirect_uri = `${origin}/callback`;
  try {
    phase = 'staging dynamic registration';
    const reg = await (
      await request(`${issuer}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'SSH staging acceptance',
          redirect_uris: [redirect_uri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      })
    ).json();
    const clientId = reg.client_id;
    assert.ok(clientId && reg.redirect_uris.includes(redirect_uri) && reg.token_endpoint_auth_method === 'none');
    const url =
      issuer +
      '/oauth/authorize?' +
      new URLSearchParams({
        resource,
        client_id: clientId,
        response_type: 'code',
        redirect_uri,
        scope: agentScopes.join(' '),
        state,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
    phase = 'agent authorization';
    const page = await context.newPage();
    if (!preflight) console.log('Review the SSH staging acceptance request and consent as the same test account.');
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (preflight) {
      assert.ok(atLogin(page) && !code);
      console.log('PASS fresh public DCR and S256 PKCE reached sign-in with five agent SSH scopes and skills:read');
      return;
    }
    await page.waitForURL((u) => u.origin === origin && u.pathname === '/callback', { timeout: 300000 });
    assert.ok(code);
    await page.close();
    return { clientId, code, code_verifier: verifier, redirect_uri };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function agent({ clientId, ...grant }) {
  let token, expiresAt;
  async function exchange(form) {
    const response = await request(`${issuer}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({ resource, client_id: clientId, ...form }),
    });
    const previous = token;
    token = await response.json();
    assert.ok(
      token.access_token &&
        token.refresh_token &&
        token.expires_in > 15 &&
        token.refresh_token !== previous?.refresh_token,
    );
    scopes(token.scope.split(' '), agentScopes);
    expiresAt = Date.now() + (token.expires_in - 15) * 1000;
  }
  const rotate = () => exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token });
  async function send(path, options = {}) {
    if (Date.now() >= expiresAt) await rotate();
    return request(gateway + path, {
      ...options,
      headers: { ...options.headers, authorization: `Bearer ${token.access_token}` },
    });
  }
  async function rpc(method, params = {}) {
    const res = await send('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: method === 'notifications/initialized' ? undefined : 1,
        method,
        params,
      }),
    });
    if (method === 'notifications/initialized') {
      assert.equal(res.status, 202);
      return;
    }
    const text = await res.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    const { result } = JSON.parse(line ? line.slice(5) : text);
    assert.ok(result && !result.isError);
    return result;
  }
  const tool = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  return {
    clientId,
    tool,
    async initialize() {
      await exchange({ grant_type: 'authorization_code', ...grant });
      await rotate();
      await initialize(rpc);
      assert.ok((await rpc('tools/list')).tools.filter((t) => t.name.startsWith('ssh_')).length === 9);
      for (const name of ['ssh-files', 'ssh-operations']) {
        const skill = await tool('skills_read', { uri: `skill://${name}/SKILL.md` });
        assert.ok(skill.text && skill.digest === `sha256:${createHash('sha256').update(skill.text).digest('hex')}`);
      }
      console.log('PASS independent direct-user grants, token rotation, nine SSH tools and both Skills');
    },
    async transfer({ targetId, text, artifactId }) {
      const path = '/api/v1/ssh/files';
      if (artifactId) return (await send(`${path}/${encodeURIComponent(artifactId)}`)).text();
      return (
        await send(path, {
          method: 'POST',
          headers: { 'x-ssh-target': targetId, 'content-type': 'application/octet-stream' },
          body: text,
        })
      ).json();
    },
    async revoke() {
      if (token?.refresh_token)
        await request(`${issuer}/oauth/revoke`, {
          method: 'POST',
          body: new URLSearchParams({
            token: token.refresh_token,
            client_id: clientId,
            token_type_hint: 'refresh_token',
          }),
        });
    },
  };
}

// The normal acceptance finally block revokes the runner. Cover a lost pairing
// response too, using both the generated target UUID and the disposable host pin.
async function cleanupRunner(manage, { state, fixture }) {
  const cfg = join(state, 'acceptance.json');
  if (!existsSync(cfg)) return;
  const [{ targetId }] = JSON.parse(readFileSync(cfg, 'utf8')).targets;
  const ours = (r) =>
    r.targets.length === 1 && r.targets[0].targetId === targetId && r.targets[0].hostKey === fixture.hostKey;
  const current = (await manage()).runners.filter(ours);
  for (const runner of current) await manage('/runners', { runnerId: runner.runnerId, action: 'revoke' });
  const after = await manage();
  assert.ok(!after.runners.some(ours) && !after.grants.some((g) => g.targetId === targetId));
}

async function main() {
  const fixture = fixtureConfig();
  phase = 'staging OAuth discovery';
  await discovery();
  phase = 'starting Chromium';
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({
    headless: preflight,
    executablePath: existsSync(chromium.executablePath()) ? undefined : '/usr/bin/chromium',
  });
  let page, client;
  try {
    const context = await browser.newContext();
    phase = 'console PKCE authorization';
    page = await signIn(context);
    const manage = (path, body) => consoleCall(page, path, body);
    if (!preflight) await manage();
    const registration = await agentClient(context);
    if (preflight) return;
    client = agent(registration);
    phase = 'agent token exchange, rotation and tool discovery';
    await client.initialize();
    phase = 'SSH acceptance';
    try {
      await acceptance({ ...fixture, ...client, manage });
    } finally {
      await cleanupRunner(manage, fixture);
    }
    phase = 'revocation and sign-out';
  } finally {
    try {
      const results = await Promise.allSettled([
        client?.revoke(),
        page && !preflight ? consoleCall(page, 'signout') : undefined,
      ]);
      assert.ok(results.every((r) => r.status === 'fulfilled'));
    } finally {
      await browser.close();
    }
  }
}
main().catch(() => {
  // Exceptions from HTTP and browser libraries can contain private URLs and authorization codes.
  console.error(`FAIL SSH staging test during ${phase}. Check the fixture, consent and staging health.`);
  process.exitCode = 1;
});
