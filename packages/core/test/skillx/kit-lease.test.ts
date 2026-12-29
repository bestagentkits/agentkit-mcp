import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Principal } from '../../src/auth/principal.js';
import type { TokenExchanger } from '../../src/auth/token-exchange.js';
import { canonicalJson, type JsonObject, signingPayload } from '../../src/skillx/canonical-json.js';
import { verifyKitBinding } from '../../src/skillx/kit-binding.js';
import { KitLeaseClient, KitLeaseError, leaseApiResource, verifyLease } from '../../src/skillx/kit-lease.js';
import { createTrustSet, type VerifiedRelease, verifyReleaseManifest } from '../../src/skillx/verify.js';
import v2 from './fixtures/release-manifest-v2.json' with { type: 'json' };

// Synthetic kit only: no commercial content.
const ISSUER = 'https://agentkit.best';
const AUDIENCE = 'https://mcp.agentkit.best/mcp';
const SKILLX = 'https://skillx.sh';
const KIT = 'synthetic-kit';
const KIT_DIGEST = `sha256:${'a'.repeat(64)}`;
const PKG = { id: KIT, digest: KIT_DIGEST };
const NOW = Date.parse('2026-12-16T00:00:00Z');
const principal = { subject: 'user-1', clientId: 'c', scopes: ['skills:read'] } as unknown as Principal;

let leaseKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
let signer: { keyId: string; publicKey: Uint8Array; sign(o: JsonObject): Promise<string> };
let manifestDoc: string;
let bindingDoc: string;
let fileBytes: Uint8Array;

async function edSigner(keyId: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    keyId,
    publicKey,
    async sign(obj: JsonObject) {
      const unsigned: JsonObject = { ...obj, keyId };
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: 'Ed25519' },
          pair.privateKey,
          signingPayload(unsigned) as Uint8Array<ArrayBuffer>,
        ),
      );
      return canonicalJson({ ...unsigned, signature: btoa(String.fromCharCode(...sig)) });
    },
  };
}

const trust = () => createTrustSet({ [signer.keyId]: signer.publicKey });

async function lease(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const now = Math.floor(NOW / 1000);
  return new SignJWT({ packages: [PKG], ...claims })
    .setProtectedHeader({ alg: 'ES256', typ: 'agentkit-lease+jwt', kid: 'k1', ...header })
    .setIssuer(ISSUER)
    .setAudience((claims.aud as string) ?? AUDIENCE)
    .setSubject('user-1')
    .setJti((claims.jti as string) ?? 'lease-1')
    .setIssuedAt(now)
    .setExpirationTime((claims.exp as number) ?? now + 900)
    .sign(leaseKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  leaseKey = pair.privateKey as CryptoKey;
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] });
  signer = await edSigner('skillx-test-kit-binding');
  const vector = v2.valid[0] as { document: string; fileContentsBase64: Record<string, string> };
  const base = JSON.parse(vector.document) as JsonObject;
  fileBytes = Uint8Array.from(atob(vector.fileContentsBase64['SKILL.md'] ?? ''), (c) => c.charCodeAt(0));
  const { signature: _s, ...unsigned } = base;
  manifestDoc = await signer.sign({
    ...unsigned,
    sourceProvenance: { ...(base.sourceProvenance as JsonObject), path: `kits/${KIT}/skills/review` },
  });
  const manifest = await verifyReleaseManifest(new TextEncoder().encode(manifestDoc), trust());
  bindingDoc = await signer.sign({
    schemaVersion: 'skillx.kit-binding/v1',
    identity: manifest.identity,
    version: manifest.version,
    releaseDigest: manifest.releaseDigest,
    manifestDigest: manifest.manifestDigest,
    kit: KIT,
    kitReleaseDigests: [KIT_DIGEST],
    issuedAt: manifest.createdAt,
    signatureAlgorithm: 'ed25519',
  });
});

describe('verifyKitBinding', () => {
  it('accepts a signed binding of the manifest and refuses tampering or another release', async () => {
    const manifest = await verifyReleaseManifest(new TextEncoder().encode(manifestDoc), trust());
    expect((await verifyKitBinding(bindingDoc, trust(), manifest)).valid).toBe(true);
    const tampered = bindingDoc.replace(KIT_DIGEST, `sha256:${'b'.repeat(64)}`);
    expect(await verifyKitBinding(tampered, trust(), manifest)).toMatchObject({
      valid: false,
      code: 'signature.mismatch',
    });
    const other = { ...manifest, manifestDigest: `sha256:${'c'.repeat(64)}` };
    expect(await verifyKitBinding(bindingDoc, trust(), other)).toMatchObject({ code: 'kit_binding.manifest_mismatch' });
    expect(await verifyKitBinding(`${bindingDoc} `, trust(), manifest)).toMatchObject({
      code: 'kit_binding.non_canonical',
    });
    expect(await verifyKitBinding(bindingDoc, createTrustSet({}), manifest)).toMatchObject({ valid: false });
  });
});

describe('verifyLease', () => {
  const at = { issuer: ISSUER, audience: AUDIENCE, now: Math.floor(NOW / 1000) };
  it('accepts a lease for this gateway', async () => {
    await expect(verifyLease(await lease(), jwks, at)).resolves.toMatchObject({ leaseId: 'lease-1', packages: [PKG] });
  });
  it.each([
    ['foreign audience', () => lease({ aud: 'https://skillx.sh/api' })],
    ['wrong typ', () => lease({}, { typ: 'at+jwt' })],
    ['expired', () => lease({ exp: Math.floor(NOW / 1000) - 120 })],
    ['over 24 h', () => lease({ exp: Math.floor(NOW / 1000) + 25 * 3600 })],
    ['tampered', async () => `${(await lease()).slice(0, -4)}AAAA`],
  ])('refuses a %s lease with entitlement_required', async (_name, make) => {
    await expect(verifyLease(await make(), jwks, at)).rejects.toMatchObject({ code: 'entitlement_required' });
  });
});

function harness(options: { leaseToken?: () => Promise<string>; revoked?: string[]; leaseStatus?: number } = {}) {
  const calls: { url: string; auth: string | null; body?: string }[] = [];
  let now = NOW;
  const exchanger: TokenExchanger = {
    configured: true,
    async exchange(rq) {
      expect(rq.audience).toBe(leaseApiResource(ISSUER));
      return { accessToken: 'delegated', scopes: ['skills:read'], expiresAt: now / 1000 + 60 };
    },
  };
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url: url.toString(), auth, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.toString() === leaseApiResource(ISSUER)) {
      if (options.leaseStatus) return new Response('{}', { status: options.leaseStatus });
      return Response.json({ lease: await (options.leaseToken ?? (() => lease()))() }, { status: 201 });
    }
    if (url.pathname === '/oauth/token') return Response.json({ access_token: 'client-token' });
    if (url.pathname === '/api/agentkit/leases/revoked') {
      return Response.json({
        audience: AUDIENCE,
        revoked: (options.revoked ?? []).map((leaseId) => ({ leaseId, expiresAt: '2026-12-17T00:00:00Z' })),
        nextCursor: 'c1',
        hasMore: false,
      });
    }
    const priv = { 'cache-control': 'private, no-store' };
    if (url.pathname === `/api/v1/agentkit/kit-releases/${KIT}/${KIT_DIGEST}/bindings`) {
      const m = JSON.parse(manifestDoc);
      return Response.json(
        {
          kit: KIT,
          kitReleaseDigest: KIT_DIGEST,
          bindings: [
            {
              identity: m.identity,
              version: m.version,
              releaseDigest: m.releaseDigest,
              state: 'published',
              binding: bindingDoc,
            },
            {
              identity: m.identity,
              version: m.version,
              releaseDigest: m.releaseDigest,
              state: 'published',
              binding: '{}',
            },
          ],
        },
        { headers: priv },
      );
    }
    if (url.pathname.endsWith('/manifest')) return new Response(manifestDoc, { headers: priv });
    if (url.pathname.includes('/files/')) return new Response(fileBytes as Uint8Array<ArrayBuffer>, { headers: priv });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const client = new KitLeaseClient(
    {
      issuer: ISSUER,
      audience: AUDIENCE,
      skillxBaseUrl: SKILLX,
      gatewayClient: { clientId: 'agentkit-mcp-gateway', clientSecret: 's'.repeat(32) },
    },
    { exchanger, trust: trust(), fetch: fetchImpl, now: () => now, jwks },
  );
  return { client, calls, advance: (ms: number) => (now += ms) };
}

describe('KitLeaseClient', () => {
  it('requests a lease naming the kit release and this audience, then reads only verified bound releases', async () => {
    const { client, calls } = harness();
    const candidate = { ...PKG, channel: 'stable', version: '1.0.0' };
    const held = await client.lease('person-token', principal, candidate);
    const request = calls.find((c) => c.url === leaseApiResource(ISSUER));
    expect(request?.auth).toBe('Bearer delegated');
    expect(JSON.parse(request?.body ?? '{}')).toEqual({ packages: [PKG], audience: AUDIENCE, ttlSeconds: 900 });
    const releases = await client.boundReleases(held, PKG);
    expect(releases).toHaveLength(1);
    expect(releases[0]?.binding.kit).toBe(KIT);
    const skillxCalls = calls.filter((c) => c.url.startsWith(SKILLX));
    expect(skillxCalls.every((c) => c.auth?.startsWith('AgentKit-Lease '))).toBe(true);
    expect(
      skillxCalls.some((c) =>
        c.url.includes(`/api/v1/releases/${releases[0]?.manifest.releaseDigest}/manifest?package=`),
      ),
    ).toBe(true);
    const bytes = await client.file(held, releases[0]?.manifest as VerifiedRelease, 'SKILL.md');
    expect(bytes).toEqual(fileBytes);
  });

  it('reuses a held lease and renews it before the 15-minute SkillX window ends', async () => {
    const { client, calls, advance } = harness({ leaseToken: () => lease({ exp: Math.floor(NOW / 1000) + 86_400 }) });
    await client.lease('t', principal, PKG);
    await client.lease('t', principal, PKG);
    expect(calls.filter((c) => c.url === leaseApiResource(ISSUER))).toHaveLength(1);
    advance(14 * 60 * 1000 + 1);
    await expect(client.lease('t', principal, PKG)).rejects.toThrow(KitLeaseError); // fresh lease has old iat
  });

  it('stops presenting a lease once the revocation list names it', async () => {
    const { client, calls } = harness({ revoked: ['lease-1'] });
    const held = await client.lease('t', principal, PKG);
    expect(await client.revocations.poll()).toBe(1);
    expect(calls.find((c) => c.url.endsWith('/revoked'))?.auth).toBe('Bearer client-token');
    await expect(client.boundReleases(held, PKG)).rejects.toMatchObject({ code: 'entitlement_required' });
  });

  it('refuses when agentkit.best does not entitle the person', async () => {
    const { client } = harness({ leaseStatus: 403 });
    await expect(client.lease('t', principal, PKG)).rejects.toMatchObject({ code: 'entitlement_required' });
  });

  it('refuses a lease for another kit release or audience', async () => {
    const other = harness({ leaseToken: () => lease({ packages: [{ id: 'other', digest: KIT_DIGEST }] }) });
    await expect(other.client.lease('t', principal, PKG)).rejects.toMatchObject({ code: 'entitlement_required' });
    const foreign = harness({ leaseToken: () => lease({ aud: 'https://staging.mcp.agentkit.best/mcp' }) });
    await expect(foreign.client.lease('t', principal, PKG)).rejects.toMatchObject({ code: 'entitlement_required' });
  });
});
