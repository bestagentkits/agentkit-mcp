// Apache-2.0. Single-owner loopback profile. Only the local operator grants access.
import { generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { errors, Provider } from 'oidc-provider';

const owner = 'ee208fc6-c71f-48c9-be29-888dfadcea56';
export const resource = 'http://127.0.0.1:8787/mcp';
export const issuer = 'http://127.0.0.1:4545';
const callbacks = {
  'ssh-console': 'http://127.0.0.1:8787/console/callback',
  'ssh-agent': 'http://127.0.0.1:4546/callback',
};
const scopes = {
  'ssh-console': ['mcp:manage', 'observability:read', 'ssh:manage', 'ssh:approve'],
  'ssh-agent': ['skills:read', 'ssh:discover', 'ssh:files:read', 'ssh:files:write', 'ssh:files:export', 'ssh:run'],
};

export function localIssuer(passphrase) {
  if (passphrase.length < 32) throw Error('Provide a private, random owner passphrase of at least 32 characters');
  const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const provider = new Provider(issuer, {
    clients: Object.entries(callbacks).map(([client_id, redirect]) => ({
      client_id,
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      id_token_signed_response_alg: 'ES256',
    })),
    jwks: { keys: [{ ...signingKey, alg: 'ES256', use: 'sig', kid: randomBytes(16).toString('hex') }] },
    cookies: { keys: [randomBytes(32).toString('hex')] },
    extraTokenClaims: (_ctx, token) => ({ grant_id: token.grantId }),
    pkce: { required: () => true },
    interactions: { url: (_ctx, interaction) => `/consent/${interaction.uid}` },
    async findAccount(_ctx, sub) {
      return sub === owner ? { accountId: sub, claims: async () => ({ sub }) } : undefined;
    },
    features: {
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo(_ctx, indicator, client) {
          if (indicator !== resource || !Object.hasOwn(scopes, client.clientId)) throw new errors.InvalidTarget();
          return {
            scope: scopes[client.clientId].join(' '),
            audience: resource,
            accessTokenFormat: 'jwt',
            accessTokenTTL: 600,
            jwt: { sign: { alg: 'ES256' } },
          };
        },
      },
    },
    // When the operator signs out the gateway drops its browser session. Tokens expire in ten minutes.
    ttl: { AccessToken: 600, Session: 600, Grant: 600, Interaction: 300, AuthorizationCode: 60 },
  });
  const handle = provider.callback();
  const origin = new URL(issuer);
  const send = (res, status, text) => {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(text);
  };
  return createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; form-action 'self' http://127.0.0.1:8787 http://127.0.0.1:4546; frame-ancestors 'none'; base-uri 'none'",
    );
    if (req.headers.host !== origin.host) return send(res, 400, 'Unknown host');
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.setHeader('content-type', 'application/json');
      return res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/auth`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          scopes_supported: Object.values(scopes).flat(),
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
        }),
      );
    }
    if (!req.url.startsWith('/consent/')) return handle(req, res);
    try {
      const { uid, prompt, params, session, grantId } = await provider.interactionDetails(req, res);
      const id = params.client_id;
      if (
        req.url !== `/consent/${uid}` ||
        !Object.hasOwn(scopes, id) ||
        params.resource !== resource ||
        !params.scope ||
        !params.scope.split(' ').every((scope) => scopes[id].includes(scope)) ||
        !['login', 'consent'].includes(prompt.name)
      )
        return send(res, 403, 'This client cannot request that access.');
      if (req.method === 'GET') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(
          `<!doctype html><html lang="en"><title>AgentKit local sign-in</title><meta name="viewport" content="width=device-width"><main><h1>Allow ${id} on this computer?</h1><p>Requested permissions</p><p>${params.scope}</p><form method="post">${prompt.name === 'login' ? '<label>Owner passphrase <input name="owner" type="password" autocomplete="current-password" required></label>' : ''}<button>Continue</button></form><p>Close this window to decline.</p></main></html>`,
        );
      }
      if (
        req.method !== 'POST' ||
        req.headers.origin !== issuer ||
        req.headers['content-type'] !== 'application/x-www-form-urlencoded'
      )
        return send(res, 403, 'Confirm on the issuer page');
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 1024) return send(res, 413, 'Input too long');
      }
      if (prompt.name === 'login') {
        const provided = Buffer.from(new URLSearchParams(body).get('owner') || '');
        if (provided.length !== passphrase.length || !timingSafeEqual(provided, passphrase))
          return send(res, 403, 'Sign-in declined');
        await provider.interactionFinished(
          req,
          res,
          { login: { accountId: owner, remember: false } },
          { mergeWithLastSubmission: false },
        );
      } else {
        if (session?.accountId !== owner) return send(res, 403, 'Owner session required');
        const grant = grantId
          ? await provider.Grant.find(grantId)
          : new provider.Grant({ accountId: owner, clientId: id });
        grant.addResourceScope(resource, params.scope);
        await provider.interactionFinished(
          req,
          res,
          { consent: { grantId: await grant.save() } },
          { mergeWithLastSubmission: true },
        );
      }
    } catch {
      if (!res.headersSent) send(res, 400, 'Restart sign-in from the gateway.');
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const path = process.env.OWNER_PASSPHRASE_FILE;
  if (!path || (statSync(path).mode & 0o077) !== 0)
    throw Error('Set OWNER_PASSPHRASE_FILE to a private file (mode 600)');
  const passphrase = Buffer.from(readFileSync(path, 'utf8').trim());
  localIssuer(passphrase).listen(4545, '127.0.0.1');
}
