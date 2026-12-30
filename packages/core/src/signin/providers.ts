import { base64Url } from '../console/session.js';
import { readBoundedText } from '../net/bounded-body.js';
import type { ProviderCredentials, ProviderId } from './config.js';

/**
 * The gateway as an OAuth client of GitHub and Google: authorization code with PKCE. Only the
 * account id and a verified email are read; provider tokens are used once and dropped.
 */

export interface Identity {
  /** `github:<numeric id>` or `google:<sub>`; never a login or an email, which can change hands. */
  subject: string;
  /** Lower-case, and only when the provider says it is verified. */
  email: string | null;
  label: string;
}

export interface ProviderRequest {
  credentials: ProviderCredentials;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 128 * 1024;

export function providerAuthorizeUrl(provider: ProviderId, request: ProviderRequest): string {
  const url = new URL(
    provider === 'github' ? 'https://github.com/login/oauth/authorize' : 'https://accounts.google.com/o/oauth2/v2/auth',
  );
  url.searchParams.set('client_id', request.credentials.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('state', request.state);
  url.searchParams.set('code_challenge', request.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (provider === 'github') {
    url.searchParams.set('scope', 'read:user user:email');
  } else {
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email');
    url.searchParams.set('nonce', request.nonce);
  }
  return url.href;
}

async function json(request: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
  const response = await request(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`provider answered ${response.status}`);
  }
  return JSON.parse(await readBoundedText(response, MAX_BYTES)) as unknown;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/**
 * The id token came straight from Google's token endpoint over TLS, so its claims are checked
 * without the signature (OpenID Connect Core 3.1.3.7).
 */
function idTokenClaims(idToken: string): Record<string, unknown> {
  const payload = idToken.split('.')[1] ?? '';
  const binary = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
  return record(JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))));
}

export async function providerIdentity(
  provider: ProviderId,
  request: ProviderRequest & { code: string; verifier: string },
  fetcher: typeof fetch,
  now: number,
): Promise<Identity> {
  const body = new URLSearchParams({
    client_id: request.credentials.clientId,
    client_secret: request.credentials.clientSecret,
    code: request.code,
    code_verifier: request.verifier,
    redirect_uri: request.redirectUri,
    grant_type: 'authorization_code',
  });
  const tokens = record(
    await json(
      fetcher,
      provider === 'github' ? 'https://github.com/login/oauth/access_token' : 'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': 'agentkit-mcp',
        },
        body: body.toString(),
      },
    ),
  );

  if (provider === 'google') {
    const claims = idTokenClaims(text(tokens.id_token) ?? '');
    const sub = text(claims.sub);
    if (
      !sub ||
      !/^\d{1,64}$/.test(sub) ||
      (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') ||
      claims.aud !== request.credentials.clientId ||
      claims.nonce !== request.nonce ||
      typeof claims.exp !== 'number' ||
      claims.exp * 1000 <= now
    ) {
      throw new Error('invalid id token');
    }
    const email = claims.email_verified === true ? text(claims.email)?.toLowerCase() : null;
    return { subject: `google:${sub}`, email: email ?? null, label: email ?? `google:${sub}` };
  }

  const accessToken = text(tokens.access_token);
  if (!accessToken) throw new Error('no access token');
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${accessToken}`,
    'user-agent': 'agentkit-mcp',
  };
  const [user, emails] = await Promise.all([
    json(fetcher, 'https://api.github.com/user', { headers }),
    json(fetcher, 'https://api.github.com/user/emails', { headers }),
  ]);
  const id = record(user).id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('no account id');
  const primary = (Array.isArray(emails) ? emails : [])
    .map(record)
    .find((e) => e.primary === true && e.verified === true);
  const email = text(primary?.email)?.toLowerCase() ?? null;
  const login = text(record(user).login);
  return { subject: `github:${id}`, email, label: login ?? email ?? `github:${id}` };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}
