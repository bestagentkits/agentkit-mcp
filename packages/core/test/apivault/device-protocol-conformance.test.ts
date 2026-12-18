import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonical, keyIdOf, signingKeyFromSeed, toB64url } from '../../src/apivault/device/device-crypto.js';
import {
  bodyDigest,
  type DeviceGrant,
  parseProofHeader,
  proofString,
  signGrant,
  verifyProof,
} from '../../src/apivault/device/device-grant.js';
import { ROTATE_PREFIX } from '../../src/modules/gateway/rest-api-device-runtime.js';
import {
  canonicalJson,
  ed25519Key,
  ed25519Verify,
  type GrantCheck,
  pathMatchesTemplate,
  proofHeader,
  sha256,
  verifyGrant,
} from './reference-device.js';

/**
 * docs/conformance/api-vault-device-protocol.json is the byte-level contract of the device route
 * (ADR 0041): key ids, the signed grant, the request proof, the rotation statement, path templates
 * and the order of grant refusals. The `ak` device runner must reproduce every vector. This test
 * builds the vectors from fixed synthetic seeds with the gateway code, checks the reference device
 * agrees with them, and compares the result with the committed file (CONFORMANCE_WRITE=1 rewrites it).
 */
const FIXTURE = fileURLToPath(new URL('../../../../docs/conformance/api-vault-device-protocol.json', import.meta.url));

/** Synthetic, public test seeds: byte i of seed n is (n * 32 + i) mod 256. Never a real key. */
const seedOf = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (n * 32 + i) % 256);
const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

const NOW = 1_797_000_000_000;

async function buildVectors() {
  const gateway = await signingKeyFromSeed(seedOf(1));
  const device = await signingKeyFromSeed(seedOf(2));
  const rotated = await signingKeyFromSeed(seedOf(3));
  const body = '{"name":"widget","qty":2}';
  const grant: DeviceGrant = {
    v: 1,
    typ: 'akgw.http-grant',
    cap: 'http.request',
    jti: 'djob_00000000000000000000000001',
    iss: 'https://gateway.example.test',
    kid: gateway.kid,
    iat: NOW,
    exp: NOW + 30_000,
    owner: 'user-1',
    subject: 'user-1',
    device: { id: 'dev_000000000000000000000001', keyId: device.kid },
    connection: 'conn_billing',
    operation: 'create_item',
    fingerprint: 'sha256-fingerprint-of-create-item',
    environment: 'env_prod',
    destination: {
      origin: 'https://api.example.test',
      basePath: '/v1',
      method: 'POST',
      pathTemplate: '/items/{id}',
    },
    request: {
      url: 'https://api.example.test/v1/items/42?dry=1',
      headers: [
        ['accept', 'application/json'],
        ['content-type', 'application/json'],
      ],
      bodySha256: await bodyDigest(body),
    },
    argsDigest: 'sha256-of-canonical-arguments',
    credential: {
      ref: 'akvault://BILLING_TOKEN',
      scope: 'personal',
      vault: null,
      workspace: null,
      placement: { in: 'header', name: 'authorization', scheme: 'bearer' },
    },
    limits: { timeoutMs: 15_000, maxResponseBytes: 1_048_576 },
  };
  const token = await signGrant(gateway, grant);
  const [payload = '', signature = ''] = token.split('.');

  const proofParts = {
    method: 'POST',
    path: `/api/v1/api-vault-device/devices/${grant.device.id}/poll?waitMs=20000`,
    deviceId: grant.device.id,
    keyId: device.kid,
    ts: NOW,
    nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
    bodySha256: (await bodyDigest('{}')) as string,
  };
  const proofText = proofString(proofParts);
  const proofSig = toB64url(await device.sign(new TextEncoder().encode(proofText)));

  const enrollParts = { ...proofParts, path: '/api/v1/api-vault-device/enrollments', deviceId: '-' };
  const enrollText = proofString(enrollParts);

  const rotation = [ROTATE_PREFIX, grant.device.id, device.kid, rotated.kid].join('\n');
  const rotationSig = toB64url(await rotated.sign(new TextEncoder().encode(rotation)));

  return {
    $comment:
      'API Vault device route protocol vectors (ADR 0041). Seeds are synthetic public test values (byte i of seed n is (n*32+i) mod 256), never real keys; this file holds no secret. Key ids are base64url(SHA-256(raw Ed25519 public key)). A grant token is b64url(canonical JSON) "." b64url(Ed25519 signature of "akgw-grant-v1." + payload). A proof signs the newline-joined proof string; its header is "v1 kid=<keyId> ts=<ms> nonce=<nonce> sig=<sig>". grantRefusals apply `set` (dotted paths) to the grant, re-sign it with the gateway seed unless `resign` is false, and expect the device to refuse it with `refusal` before reading any secret; the device checks in the order the refusal list in the ADR gives. packages/core/test/apivault/device-protocol-conformance.test.ts regenerates and checks this file.',
    schema: 'agentkit.api-vault-device-protocol/v1',
    keys: {
      gateway: { seedHex: hex(seedOf(1)), kid: gateway.kid, x: toB64url(gateway.publicKey) },
      device: { seedHex: hex(seedOf(2)), keyId: device.kid, publicKey: toB64url(device.publicKey) },
      rotated: { seedHex: hex(seedOf(3)), keyId: rotated.kid, publicKey: toB64url(rotated.publicKey) },
    },
    grant: {
      claims: grant,
      canonicalJson: canonical(grant),
      body,
      payload,
      signature,
      token,
      check: {
        owner: 'user-1',
        deviceId: grant.device.id,
        deviceKeyId: device.kid,
        jobId: grant.jti,
        now: NOW + 1_000,
      },
    },
    proof: {
      parts: proofParts,
      string: proofText,
      signature: proofSig,
      header: `v1 kid=${device.kid} ts=${NOW} nonce=${proofParts.nonce} sig=${proofSig}`,
      enrollmentString: enrollText,
    },
    rotation: { statement: rotation, signature: rotationSig },
    pathTemplates: [
      { basePath: '/v1', template: '/items/{id}', path: '/v1/items/42', match: true },
      { basePath: '/v1', template: '/items/{id}', path: '/v1/items/42/delete', match: false },
      { basePath: '/v1', template: '/items/{id}', path: '/v1/items/', match: false },
      { basePath: '/v1', template: '/items/{id}', path: '/v2/items/42', match: false },
      { basePath: '/v1', template: '/items/{id}', path: '/v1/items/..%2Fadmin', match: true },
      { basePath: '', template: '/orgs/{org}/users/{{user}}', path: '/orgs/a/users/b', match: true },
      { basePath: '/api.v1', template: '/x', path: '/apixv1/x', match: false },
    ],
    grantRefusals: [
      { name: 'edited without the key', set: { operation: 'delete_item' }, resign: false, refusal: 'bad_signature' },
      { name: 'unknown gateway key', set: { kid: 'A'.repeat(43) }, refusal: 'unknown_key' },
      { name: 'general capability', set: { cap: 'shell.exec' }, refusal: 'wrong_type' },
      { name: 'another device', set: { 'device.id': 'dev_000000000000000000000002' }, refusal: 'wrong_device' },
      { name: 'old device key', set: { 'device.keyId': rotated.kid }, refusal: 'wrong_device' },
      { name: 'another owner', set: { owner: 'user-2' }, refusal: 'wrong_owner' },
      { name: 'expired', set: { exp: NOW }, refusal: 'expired' },
      { name: 'issued in the future', set: { iat: NOW + 120_000 }, refusal: 'not_yet_valid' },
      { name: 'used before', set: {}, seen: true, refusal: 'replayed' },
      { name: 'another job', set: { jti: 'djob_00000000000000000000000002' }, refusal: 'job_mismatch' },
      {
        name: 'another origin',
        set: { 'request.url': 'https://evil.example.test/v1/items/42' },
        refusal: 'destination_mismatch',
      },
      {
        name: 'plain http',
        set: { 'request.url': 'http://api.example.test/v1/items/42', 'destination.origin': 'http://api.example.test' },
        refusal: 'destination_mismatch',
      },
      {
        name: 'another path',
        set: { 'request.url': 'https://api.example.test/v1/admin/keys' },
        refusal: 'destination_mismatch',
      },
      { name: 'body changed', set: { 'request.bodySha256': 'A'.repeat(43) }, refusal: 'request_mismatch' },
      {
        name: 'request sets the credential header',
        set: { 'request.headers': [['authorization', 'Bearer x']] },
        refusal: 'request_mismatch',
      },
      { name: 'personal secret for another subject', set: { subject: 'user-2' }, refusal: 'scope_mismatch' },
      {
        name: 'organization secret without a vault',
        set: { 'credential.scope': 'organization', 'credential.workspace': 'acme' },
        refusal: 'scope_mismatch',
      },
    ],
  };
}

type Vectors = Awaited<ReturnType<typeof buildVectors>>;

function withSet(claims: DeviceGrant, set: Record<string, unknown>): DeviceGrant {
  const copy = JSON.parse(JSON.stringify(claims)) as Record<string, unknown>;
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split('.');
    let target = copy;
    for (const key of keys.slice(0, -1)) target = target[key] as Record<string, unknown>;
    target[keys.at(-1) as string] = value;
  }
  return copy as unknown as DeviceGrant;
}

describe('API Vault device protocol conformance', () => {
  it('matches the committed vectors (CONFORMANCE_WRITE=1 rewrites them)', async () => {
    const built = await buildVectors();
    // Compared as data: the committed file is formatted by the repository's formatter.
    if (process.env.CONFORMANCE_WRITE === '1') writeFileSync(FIXTURE, `${JSON.stringify(built, null, 2)}\n`);
    expect(JSON.parse(readFileSync(FIXTURE, 'utf8')), 'api-vault-device-protocol.json is stale').toEqual(built);
  });

  it('the reference device derives the same keys and accepts the grant and proof', async () => {
    const vectors = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Vectors;
    const fromHex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
    const device = await ed25519Key(fromHex(vectors.keys.device.seedHex));
    const rotated = await ed25519Key(fromHex(vectors.keys.rotated.seedHex));
    expect(device.keyId).toBe(vectors.keys.device.keyId);
    expect(rotated.keyId).toBe(vectors.keys.rotated.keyId);
    const gatewayKey = Uint8Array.from(atob(vectors.keys.gateway.x.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0),
    );
    expect(await keyIdOf(gatewayKey)).toBe(vectors.keys.gateway.kid);

    expect(canonicalJson(vectors.grant.claims)).toBe(vectors.grant.canonicalJson);
    const check: GrantCheck = {
      ...vectors.grant.check,
      gatewayKeys: new Map([[vectors.keys.gateway.kid, gatewayKey]]),
      seen: new Set(),
      body: vectors.grant.body,
    };
    expect(await verifyGrant(vectors.grant.token, check)).toEqual(vectors.grant.claims);

    const { parts } = vectors.proof;
    expect(await sha256('{}')).toBe(parts.bodySha256);
    const header = await proofHeader(device, { ...parts, body: '{}' });
    expect(header).toBe(vectors.proof.header);
    const parsed = parseProofHeader(header);
    expect(parsed).toMatchObject({ kid: parts.keyId, ts: parts.ts, nonce: parts.nonce });
    expect(await verifyProof(device.publicKey, parts, parsed?.sig ?? '')).toBe(true);
    expect(await verifyProof(device.publicKey, { ...parts, path: `${parts.path}0` }, parsed?.sig ?? '')).toBe(false);

    expect(await ed25519Verify(rotated.publicKey, vectors.rotation.statement, vectors.rotation.signature)).toBe(true);
    expect(await ed25519Verify(device.publicKey, vectors.rotation.statement, vectors.rotation.signature)).toBe(false);

    for (const vector of vectors.pathTemplates) {
      expect(pathMatchesTemplate(vector.path, vector.basePath, vector.template), JSON.stringify(vector)).toBe(
        vector.match,
      );
    }
  });

  it('the reference device refuses every grant refusal vector with the listed reason', async () => {
    const vectors = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Vectors;
    const gateway = await signingKeyFromSeed(seedOf(1));
    for (const vector of vectors.grantRefusals) {
      const claims = withSet(vectors.grant.claims, vector.set);
      let token: string;
      if ('resign' in vector && vector.resign === false) {
        const payload = toB64url(new TextEncoder().encode(canonical(claims)));
        token = `${payload}.${vectors.grant.signature}`;
      } else token = await signGrant(gateway, claims);
      const check: GrantCheck = {
        ...vectors.grant.check,
        gatewayKeys: new Map([[gateway.kid, gateway.publicKey]]),
        seen: new Set('seen' in vector && vector.seen ? [claims.jti] : []),
        body: vectors.grant.body,
      };
      expect(await verifyGrant(token, check), vector.name).toEqual({ refused: vector.refusal });
    }
  });
});
