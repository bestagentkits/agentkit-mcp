import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  decodeManifest,
  defaultTrustSet,
  type JsonObject,
  parseCanonicalObject,
  SKILLX_PRODUCTION_KEY,
  SkillxVerifyError,
  serializeTree,
  sha256Hex,
  verifyReleaseManifest,
} from '../../src/skillx/index.js';
import { encoder, fixtureTrust } from './fixture-helpers.js';
import v1 from './fixtures/release-manifest-v1.json' with { type: 'json' };
import v2 from './fixtures/release-manifest-v2.json' with { type: 'json' };

const files = [
  ['release-manifest-v1.json', v1],
  ['release-manifest-v2.json', v2],
] as const;

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof SkillxVerifyError) return err.reason;
    throw err;
  }
  return 'verified';
}

function structureReason(manifest: unknown): string {
  try {
    decodeManifest(manifest as JsonObject);
  } catch (err) {
    if (err instanceof SkillxVerifyError) return err.reason;
    throw err;
  }
  return 'valid';
}

describe.each(files)('SkillX manifest vectors %s', (_name, vectors) => {
  const trust = fixtureTrust();

  it.each(vectors.valid.map((v) => [v.name, v] as const))('verifies valid: %s', async (_n, tc) => {
    const release = await verifyReleaseManifest(encoder.encode(tc.document), trust);
    const payload = 'signingPayloadSha256' in tc ? tc.signingPayloadSha256 : await sha256Hex(tc.signingPayload);
    expect(release.manifestDigest).toBe(`sha256:${payload}`);
    expect(await sha256Hex(tc.signingPayload)).toBe(payload);
    expect(serializeTree(release.files)).toBe(tc.treeSerialization);
    expect(release.identity).toBe(tc.manifest.identity);
    expect(canonicalJson(tc.manifest as unknown as JsonObject)).toBe(tc.document);
    if ('provenance' in tc.manifest) {
      const p = tc.manifest.provenance as { provider: string; origin?: string };
      expect(release.provider).toBe(p.provider);
      expect(release.kitOrigin).toBe(p.origin);
    }
  });

  it.each(vectors.rejected.map((v) => [v.name, v] as const))('rejects: %s', async (_n, tc) => {
    expect(await reasonOf(verifyReleaseManifest(encoder.encode(tc.document), trust))).toBe(tc.expectedCode);
  });

  it.each(vectors.invalidManifest.map((v) => [v.name, v] as const))('refuses structure: %s', (_n, tc) => {
    expect(structureReason(tc.manifest)).toBe(tc.expectedCode);
  });
});

describe('SkillX trust', () => {
  it('embeds the production key as 32 raw bytes and never trusts the fixture key by default', async () => {
    const trust = defaultTrustSet();
    expect(trust.keys.get(SKILLX_PRODUCTION_KEY.keyId)?.length).toBe(32);
    expect(trust.keys.has(v1.testKey.keyId)).toBe(false);
    const doc = encoder.encode(v1.valid[0]?.document);
    expect(await reasonOf(verifyReleaseManifest(doc, trust))).toBe('signature.unknown_key');
  });

  it('never verifies with a revoked key, even when trusted', async () => {
    const doc = encoder.encode(v1.valid[0]?.document);
    expect(await reasonOf(verifyReleaseManifest(doc, fixtureTrust([v1.testKey.keyId])))).toBe('signature.revoked_key');
  });

  it('refuses invalid UTF-8 and non-object documents as non-canonical', async () => {
    const trust = fixtureTrust();
    expect(await reasonOf(verifyReleaseManifest(new Uint8Array([0x7b, 0xff, 0x7d]), trust))).toBe(
      'release.non_canonical',
    );
    expect(await reasonOf(verifyReleaseManifest(encoder.encode('[]'), trust))).toBe('release.non_canonical');
    expect(() => parseCanonicalObject(encoder.encode('{"b":1,"a":2}'))).toThrow(/canonical/);
  });

  it('maps verification reasons to contract codes', async () => {
    const doc = encoder.encode(v1.valid[0]?.document);
    const err = await verifyReleaseManifest(doc, defaultTrustSet()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkillxVerifyError);
    expect((err as SkillxVerifyError).code).toBe('source.untrusted');
    const tree = v1.invalidManifest.find((v) => v.expectedCode === 'tree.unsafe_path');
    try {
      decodeManifest(tree?.manifest as unknown as JsonObject);
    } catch (e) {
      expect((e as SkillxVerifyError).code).toBe('tree.unsafe_path');
    }
  });
});
