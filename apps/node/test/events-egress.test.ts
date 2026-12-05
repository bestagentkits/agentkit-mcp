import { generateKeyPairSync, sign as signData } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeGateway, type NodeGatewayOptions } from '../src/index.js';

const ORIGIN = 'http://127.0.0.1:8787';
const ISSUER = 'https://as.test';
/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const ENV = {
  MCP_RESOURCE_URL: `${ORIGIN}/mcp`,
  OAUTH_ISSUER: ISSUER,
  AUTH_MODE: 'required',
  DEPLOY_ENV: 'node-test',
  DATABASE_PATH: ':memory:',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
  MCP_EVENTS_ENABLED: 'true',
  // The upstream opt-in for self-hosted development: it must never reach webhook delivery.
  UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
};

interface ApiBody {
  error?: string;
  subscription: { id: string; status: string; lastErrorCode: string | null };
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** A test issuer with a key generated per run: its JWKS and an ES256 access token signer. */
function createIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'ES256', use: 'sig' }] };
  const token = (claims: Record<string, unknown>) => {
    const header = base64url(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid: 'test-key' }));
    const iat = Math.floor(Date.now() / 1000);
    const body = base64url(JSON.stringify({ iss: ISSUER, aud: `${ORIGIN}/mcp`, iat, exp: iat + 300, ...claims }));
    const signature = signData('sha256', Buffer.from(`${header}.${body}`), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${header}.${body}.${base64url(signature)}`;
  };
  return { jwks, token };
}

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** A loopback TCP listener that counts the connections it accepts and closes each at once. */
async function loopbackListener() {
  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('listener has no port');
  return { port: address.port, accepted };
}

describe('MCP Events webhook egress on Node', () => {
  it('refuses a webhook host that resolves to loopback at connect time, whatever UPSTREAM_ALLOW_PRIVATE_NETWORKS says', async () => {
    const issuer = createIssuer();
    const listener = await loopbackListener();
    // DNS-over-HTTPS (the gateway's destination check) answers with a public address, and the token
    // verifier reads the issuer's keys; nothing else may use the global fetch.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.href === `${ISSUER}/.well-known/jwks.json`) return Response.json(issuer.jwks);
        if (url.hostname === 'cloudflare-dns.com') {
          const type = url.searchParams.get('type');
          const answer = type === 'A' ? [{ name: url.searchParams.get('name'), type: 1, data: '93.184.215.14' }] : [];
          return Response.json({ Status: 0, Answer: answer });
        }
        throw new TypeError(`unexpected global fetch to ${url.host}`);
      }),
    );
    // The resolver the sockets use answers with loopback, as a rebinding name would moments later.
    const looked: string[] = [];
    const lookup: NonNullable<NodeGatewayOptions['lookup']> = (hostname, _options, callback) => {
      looked.push(hostname);
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    };
    const gateway = await createNodeGateway(ENV, { lookup });
    try {
      const bearer = issuer.token({ sub: 'user-1', client_id: 'console', scope: 'mcp:manage' });
      const api = async (method: string, path: string, body?: unknown) => {
        const res = await gateway.app.fetch(
          new Request(`${ORIGIN}/api/v1${path}`, {
            method,
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
        return { status: res.status, json: (await res.json()) as ApiBody };
      };
      const created = await api('POST', '/events/subscriptions', {
        url: `https://rebind.example:${listener.port}/hook`,
        types: ['approval.required'],
      });
      expect(created.status).toBe(201);
      const id = created.json.subscription.id;
      const verified = await api('POST', `/events/subscriptions/${id}/verify`);
      expect([verified.status, verified.json.error]).toEqual([422, 'challenge_failed']);
      const read = await api('GET', `/events/subscriptions/${id}`);
      expect(read.json.subscription).toMatchObject({
        status: 'pending_verification',
        lastErrorCode: 'blocked_destination',
      });
      expect(looked).toContain('rebind.example');
      expect(listener.accepted).toHaveLength(0);
    } finally {
      gateway.close();
    }
  });
});
