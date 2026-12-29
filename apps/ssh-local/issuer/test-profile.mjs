// Run with node --test apps/ssh-local/issuer/test-profile.mjs on a machine where port 4545 is free.
import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { issuer, localIssuer, resource } from './server.mjs';

const secret = randomBytes(32).toString('hex');
const clients = [
  [
    'ssh-agent',
    'http://127.0.0.1:4546/callback',
    'skills:read ssh:discover ssh:run ssh:files:read ssh:files:write ssh:files:export',
  ],
  ['ssh-console', 'http://127.0.0.1:8787/console/callback', 'mcp:manage observability:read ssh:manage ssh:approve'],
];

/** Minimal same-origin browser for the local profile. Never print a callback, cookie or token. */
function browser() {
  const jar = new Map();
  return async (url, data, origin = issuer) => {
    assert.ok(new URL(url, issuer).origin === issuer);
    const headers = { cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (data) {
      if (url !== '/token') headers.origin = origin;
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const response = await fetch(new URL(url, issuer), {
      method: data ? 'POST' : 'GET',
      body: data && new URLSearchParams(data),
      redirect: 'manual',
      headers,
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const location = response.headers.get('location');
    return { status: response.status, body: await response.text(), redirect: location && new URL(location, issuer) };
  };
}

function auth([client_id, redirect_uri, scope], verifier) {
  const params = new URLSearchParams({
    client_id,
    redirect_uri,
    scope,
    response_type: 'code',
    state: 'test-state',
    resource,
  });
  if (verifier) {
    params.set('code_challenge_method', 'S256');
    params.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  }
  return `/auth?${params}`;
}

async function signIn(client, verifier, passphrase = secret) {
  const request = browser();
  const [client_id, redirect_uri, scope] = client;
  const start = await request(auth(client, verifier));
  assert.equal(start.status, 303);
  const login = await request(start.redirect);
  assert.ok(login.body.includes('name="owner"'));
  const accepted = await request(start.redirect, { owner: passphrase });
  const consent = await request(accepted.redirect);
  const review = await request(consent.redirect);
  assert.ok(review.body.includes(scope));
  const approved = await request(consent.redirect, {});
  const result = await request(approved.redirect);
  assert.ok(result.redirect?.href.startsWith(`${redirect_uri}?`));
  const code = result.redirect.searchParams.get('code');
  assert.ok(code);
  const exchange = await request('/token', {
    grant_type: 'authorization_code',
    client_id,
    redirect_uri,
    code,
    code_verifier: verifier,
    resource,
  });
  assert.equal(exchange.status, 200);
  const response = JSON.parse(exchange.body);
  const claims = JSON.parse(Buffer.from(response.access_token.split('.')[1], 'base64url'));
  assert.equal(claims.client_id, client_id);
  assert.equal(claims.aud, resource);
  assert.deepEqual(claims.scope.split(' ').sort(), scope.split(' ').sort());
  assert.ok(claims.sub && claims.grant_id && !response.refresh_token);
  assert.ok(response.expires_in <= 600);
  return response.access_token;
}

test('single-owner SSH OAuth profile', async (t) => {
  assert.throws(() => localIssuer(Buffer.from('short')));
  let server = localIssuer(Buffer.from(secret));
  server.listen(4545, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const request = browser();
  const metadata = JSON.parse((await request('/.well-known/oauth-authorization-server')).body);
  assert.equal(metadata.issuer, issuer);
  assert.ok(metadata.scopes_supported.includes('ssh:discover'));
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  const verifier = () => randomBytes(32).toString('base64url');
  const tokens = {};
  for (const client of clients) {
    const missingPKCE = await request(auth(client));
    assert.ok(missingPKCE.status >= 400 || missingPKCE.redirect?.searchParams.has('error'));
    const mixed = await request(auth([client[0], client[1], 'ssh:manage ssh:run'], verifier()));
    assert.ok(
      mixed.status >= 400 ||
        mixed.redirect?.searchParams.has('error') ||
        (await request(mixed.redirect)).status === 403,
    );
    const login = await request(auth(client, verifier()));
    assert.equal((await request(login.redirect, { owner: secret }, 'https://foreign.example')).status, 403);
    assert.equal((await request(login.redirect, { owner: 'wrong' })).status, 403);
    tokens[client[0]] = await signIn(client, verifier());
  }
  if (process.env.SSH_DOCKER_FIXTURE === 'yes') {
    const { offline } = await import('./offline.mjs');
    await offline(tokens, async () => {
      // A disaster recovery starts a new issuer and owner session. Never carry authorization tokens in a backup.
      await new Promise((resolve) => server.close(resolve));
      const fresh = randomBytes(32).toString('hex');
      server = localIssuer(Buffer.from(fresh));
      server.listen(4545, '127.0.0.1');
      await once(server, 'listening');
      for (const client of clients) tokens[client[0]] = await signIn(client, verifier(), fresh);
    });
  }
});
