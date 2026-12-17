/**
 * A fake REST API that authenticates with the protocol credentials of ADR 0044: an OAuth client
 * credentials token endpoint, a login endpoint issuing token and cookie sessions, template HMAC
 * signatures and AWS SigV4 signed requests. Every secret is built at runtime, so no literal secret is committed.
 */

export const PROTO_HOST = 'api.proto.test';
export const PROTO_BASE_URL = `https://${PROTO_HOST}/v1`;
export const PROTO_TOKEN_URL = `https://${PROTO_HOST}/oauth/token`;

const random = (label: string) =>
  `${label}-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

/** The client secret, login password and HMAC key the fake accepts; fresh for every fake. */
export function protoSecrets() {
  return {
    clientSecret: random('proto-client-secret'),
    password: random('proto-login-password'),
    hmacKey: random('proto-hmac-key'),
    cookie: random('proto-cookie'),
    awsAccessKeyId: random('AKID').replace('-', '').toUpperCase(),
    awsSecretAccessKey: random('proto-aws-secret'),
    awsSessionToken: random('proto-aws-session'),
  };
}

export const HMAC_TEMPLATE = '{method}\n{path}\n{timestamp}\n{body_sha256}';

async function hex(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(key: string, message: string): Promise<string> {
  const imported = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(message)));
}

export interface ProtoRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export function createFakeProtocols(clock: { now: number }, secrets = protoSecrets()) {
  let sequence = 0;
  /** Bearer token or session -> expiry (Unix ms). */
  const tokens = new Map<string, number>();
  const cookies = new Map<string, number>([[secrets.cookie, Number.MAX_SAFE_INTEGER]]);
  const issued: string[] = [];
  const requests: ProtoRequest[] = [];
  const state = { ttlSeconds: 120, tokenCalls: 0, loginCalls: 0, failLogin: false, failToken: false };

  const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });

  const issue = (label: string) => {
    sequence += 1;
    const value = `${label}-${sequence}-${crypto.randomUUID()}`;
    tokens.set(value, clock.now + state.ttlSeconds * 1000);
    issued.push(value);
    return value;
  };

  const live = (value: string | undefined) => {
    if (!value) return false;
    const expiry = tokens.get(value) ?? cookies.get(value);
    return expiry !== undefined && expiry > clock.now;
  };

  async function authorized(request: Request, url: URL, body: string): Promise<boolean> {
    const bearer = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (live(bearer)) return true;
    const sid = /(?:^|;\s*)sid=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
    if (live(sid)) return true;
    // An AWS Signature Version 4 request naming the key id and carrying the session token: the
    // signature's bytes are checked by the signer's own vectors, not here.
    const aws = request.headers.get('authorization') ?? '';
    if (
      aws.startsWith(`AWS4-HMAC-SHA256 Credential=${secrets.awsAccessKeyId}/`) &&
      /Signature=[0-9a-f]{64}$/.test(aws)
    ) {
      return request.headers.get('x-amz-security-token') === secrets.awsSessionToken;
    }
    const signature = request.headers.get('x-signature');
    const timestamp = request.headers.get('x-timestamp');
    if (signature && timestamp) {
      if (Math.abs(Number(timestamp) * 1000 - clock.now) > 300_000) return false;
      const digest = await hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
      const expected = await hmacHex(
        secrets.hmacKey,
        `${request.method.toUpperCase()}\n${url.pathname}\n${timestamp}\n${digest}`,
      );
      return signature === expected;
    }
    return false;
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.hostname !== PROTO_HOST) return undefined;
    const body = request.body ? await request.text() : '';
    requests.push({ method: request.method, path: url.pathname, headers: Object.fromEntries(request.headers), body });
    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      state.tokenCalls += 1;
      if (state.failToken) return json(400, { error: 'invalid_client' });
      const form = new URLSearchParams(body);
      const basic = /^Basic (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
      const [id, secret] = basic ? atob(basic).split(':') : [form.get('client_id'), form.get('client_secret')];
      if (form.get('grant_type') !== 'client_credentials' || id !== 'proto-client' || secret !== secrets.clientSecret) {
        return json(401, { error: 'invalid_client' });
      }
      return json(200, { access_token: issue('cc'), token_type: 'Bearer', expires_in: state.ttlSeconds });
    }
    if (url.pathname === '/v1/login' && request.method === 'POST') {
      state.loginCalls += 1;
      const fields = JSON.parse(body || '{}') as Record<string, string>;
      if (state.failLogin || fields.user !== 'ada' || fields.password !== secrets.password) {
        return json(401, { error: 'bad_login' });
      }
      const session = issue('ls');
      return json(
        200,
        { data: { token: session }, expires_in: state.ttlSeconds },
        { 'set-cookie': `sid=${session}; Path=/v1; Secure; HttpOnly` },
      );
    }
    if (!(await authorized(request, url, body))) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/v1/me') return json(200, { user: 'ada' });
    if (url.pathname === '/v1/rotate') {
      // A cookie session the API rotates: the jar keeps the new value, scoped to /v1.
      const next = issue('ck');
      cookies.set(next, Number.MAX_SAFE_INTEGER);
      return json(200, { rotated: true }, { 'set-cookie': `sid=${next}; Path=/v1; Secure` });
    }
    if (url.pathname === '/v1/graphql' && request.method === 'POST') {
      return json(200, { data: { ok: true }, received: JSON.parse(body || 'null') });
    }
    return json(404, { error: 'not_found' });
  }

  return {
    handle,
    secrets,
    state,
    requests,
    /** Every token, session and cookie value the fake issued or accepts, for leak checks. */
    issued: () => [
      ...issued,
      secrets.clientSecret,
      secrets.password,
      secrets.hmacKey,
      secrets.cookie,
      secrets.awsAccessKeyId,
      secrets.awsSecretAccessKey,
      secrets.awsSessionToken,
    ],
    /** The server forgets every token and session before it expires (a 401 the gateway did not expect). */
    revokeAll: () => {
      tokens.clear();
    },
  };
}
