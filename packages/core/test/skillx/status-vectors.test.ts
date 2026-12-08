import { describe, expect, it } from 'vitest';
import {
  parseCanonicalObject,
  SkillxVerifyError,
  sha256Hex,
  signingPayload,
  verifyReleaseManifest,
  verifyReleaseStatus,
} from '../../src/skillx/index.js';
import { encoder, fixtureTrust } from './fixture-helpers.js';
import vectors from './fixtures/release-status-v1.json' with { type: 'json' };

const trust = fixtureTrust();

interface StatusCase {
  name: string;
  manifest: string;
  now: string;
  previous: string | null;
  document: string;
  expectedCode?: string;
  signingPayloadSha256?: string;
}

async function check(tc: StatusCase) {
  const manifest = vectors.manifests.find((m) => m.name === tc.manifest);
  if (!manifest) throw new Error(`no manifest named ${tc.manifest}`);
  const release = await verifyReleaseManifest(encoder.encode(manifest.document), trust);
  expect(release.manifestDigest).toBe(manifest.manifestDigest);
  const options = { trust, now: Date.parse(tc.now), ...(tc.previous ? { previous: encoder.encode(tc.previous) } : {}) };
  return verifyReleaseStatus(encoder.encode(tc.document), release, options);
}

describe('SkillX release status vectors', () => {
  it.each((vectors.valid as StatusCase[]).map((v) => [v.name, v] as const))('accepts: %s', async (_n, tc) => {
    const status = await check(tc);
    expect(status.manifestDigest).toMatch(/^sha256:/);
    if (tc.signingPayloadSha256) {
      const payload = signingPayload(parseCanonicalObject(encoder.encode(tc.document)));
      expect(await sha256Hex(payload)).toBe(tc.signingPayloadSha256);
    }
  });

  it.each((vectors.invalid as StatusCase[]).map((v) => [v.name, v] as const))('refuses: %s', async (_n, tc) => {
    const err = await check(tc).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SkillxVerifyError);
    expect((err as SkillxVerifyError).reason).toBe(tc.expectedCode);
  });
});
