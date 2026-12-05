import { generateKeyPairSync, sign as signData } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeGateway, type NodeGatewayOptions } from '../src/index.js';

const ORIGIN = 'http://127.0.0.1:8787';
const ISSUER = 'https://as.test';
/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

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

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('artifact pull egress on Node', () => {
  it('refuses a transfer host that resolves to loopback at connect time, whatever UPSTREAM_ALLOW_PRIVATE_NETWORKS says', async () => {
    const issuer = createIssuer();
    const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-pull-'));
    dirs.push(dir);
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
    const gateway = await createNodeGateway(
      {
        MCP_RESOURCE_URL: `${ORIGIN}/mcp`,
        OAUTH_ISSUER: ISSUER,
        AUTH_MODE: 'required',
        DEPLOY_ENV: 'node-test',
        DATABASE_PATH: ':memory:',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ARTIFACTS_ENABLED: 'true',
        ARTIFACTS_DIR: join(dir, 'artifacts'),
        ARTIFACTS_TRANSFER_HOSTS: 'rebind.example',
        // The upstream opt-in for self-hosted development: it must never reach artifact pulls.
        UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
      },
      { lookup },
    );
    try {
      const bearer = issuer.token({ sub: 'user-1', client_id: 'console', scope: 'mcp:manage' });
      const res = await gateway.app.fetch(
        new Request(`${ORIGIN}/api/v1/artifacts/pull`, {
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://rebind.example/report.txt' }),
        }),
      );
      const json = (await res.json()) as { error: string; message: string };
      expect([res.status, json.error]).toEqual([502, 'transfer_failed']);
      expect(json.message).toBe('rebind.example: blocked_destination');
      // The gateway's DNS check passed; the connect-time lookup refused the loopback answer.
      expect(looked).toContain('rebind.example');
      const listed = await gateway.app.fetch(
        new Request(`${ORIGIN}/api/v1/artifacts`, { headers: { authorization: `Bearer ${bearer}` } }),
      );
      expect(((await listed.json()) as { items: unknown[] }).items).toEqual([]);
    } finally {
      gateway.close();
    }
  });
});
