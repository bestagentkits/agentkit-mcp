import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_KEY,
  ACCOUNT_KEY_PREFIX,
  effectiveRemaining,
  MAX_CLOCK_SKEW_SECONDS,
  MAX_SNAPSHOT_BYTES,
  mergeObservations,
  parseSnapshot,
  retainedObservations,
  SubscriptionSnapshotError,
  validateSnapshot,
} from '../../src/subscriptions/snapshot.js';

const FIXTURES = fileURLToPath(
  new URL('../../../../docs/conformance/subscriptions/v1/snapshots.json', import.meta.url),
);

interface Fixtures {
  limits: { maxSnapshotBytes: number; maxPools: number; maxWindowsPerPool: number; maxClockSkewSeconds: number };
  valid: Array<{ name: string; document: unknown }>;
  invalid: Array<{ name: string; document: unknown; expectedCode: string; expectedPath: string }>;
  inputs: Array<{
    name: string;
    input?: string;
    inputBase64?: string;
    padding?: number;
    equals?: string;
    expectedCode?: string;
    expectedPath?: string;
  }>;
  merge: Array<{
    name: string;
    now: string;
    maxAgeSeconds: number;
    samples: Array<{ bindingId: string; receivedAt: string; document: unknown }>;
    expected: unknown;
  }>;
}

const fixtures = JSON.parse(readFileSync(FIXTURES, 'utf8')) as Fixtures;
const README = fileURLToPath(new URL('../../../../docs/conformance/subscriptions/v1/README.md', import.meta.url));

function refusal(run: () => unknown): SubscriptionSnapshotError {
  try {
    run();
  } catch (error) {
    if (error instanceof SubscriptionSnapshotError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('subscriptions/v1 fixtures', () => {
  it('match the sha256 their README records, so a change is a deliberate contract change', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(readFileSync(FIXTURES, 'utf8')));
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(readFileSync(README, 'utf8')).toContain(hex);
  });

  it('publish the limits the validator enforces', () => {
    expect(fixtures.limits.maxSnapshotBytes).toBe(MAX_SNAPSHOT_BYTES);
    expect(fixtures.limits.maxClockSkewSeconds).toBe(MAX_CLOCK_SKEW_SECONDS);
  });

  it('pin one account key digest form: the prefix and an HMAC-SHA-256 in unpadded base64url', async () => {
    const mac = await crypto.subtle.sign(
      'HMAC',
      await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ]),
      new TextEncoder().encode('synthetic-provider-account'),
    );
    const encoded = btoa(String.fromCharCode(...new Uint8Array(mac)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(encoded).toHaveLength(43);
    expect(`${ACCOUNT_KEY_PREFIX}${encoded}`).toMatch(ACCOUNT_KEY);
    expect(encoded).not.toMatch(ACCOUNT_KEY);
  });

  it.each(fixtures.valid.map((tc) => [tc.name, tc] as const))('accepts: %s', (_name, tc) => {
    const snapshot = validateSnapshot(tc.document);
    expect(snapshot).toEqual(tc.document);
    // The serialized form parses to the same snapshot.
    expect(parseSnapshot(JSON.stringify(tc.document))).toEqual(snapshot);
  });

  it.each(fixtures.invalid.map((tc) => [tc.name, tc] as const))('refuses: %s', (_name, tc) => {
    const error = refusal(() => validateSnapshot(tc.document));
    expect({ code: error.code, path: error.path }).toEqual({ code: tc.expectedCode, path: tc.expectedPath });
    // A refusal names the member, never its value.
    expect(error.message).not.toContain('@');
  });

  it.each(fixtures.inputs.map((tc) => [tc.name, tc] as const))('reads input: %s', (_name, tc) => {
    const body =
      tc.inputBase64 !== undefined
        ? Uint8Array.from(atob(tc.inputBase64), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(tc.input ?? '');
    const bytes = new Uint8Array(body.byteLength + (tc.padding ?? 0)).fill(0x20);
    bytes.set(body);
    if (tc.equals !== undefined) {
      const expected = fixtures.valid.find((valid) => valid.name === tc.equals)?.document;
      expect(expected).toBeDefined();
      expect(parseSnapshot(bytes)).toEqual(expected);
      return;
    }
    const error = refusal(() => parseSnapshot(bytes));
    expect({ code: error.code, path: error.path }).toEqual({ code: tc.expectedCode, path: tc.expectedPath });
  });

  it.each(fixtures.merge.map((tc) => [tc.name, tc] as const))('merges: %s', (_name, tc) => {
    // Each binding's samples apply in order, as the store applies them (`retainedObservations`).
    const held = new Map<string, ReturnType<typeof retainedObservations>>();
    for (const sample of tc.samples) {
      const document = validateSnapshot(sample.document);
      held.set(
        sample.bindingId,
        retainedObservations(held.get(sample.bindingId) ?? [], document, sample.bindingId, sample.receivedAt),
      );
    }
    const observations = [...held.values()].flat();
    const merged = mergeObservations(observations, Date.parse(tc.now), tc.maxAgeSeconds * 1000);
    expect(merged).toEqual(tc.expected);
    // Sample order never changes the answer.
    expect(mergeObservations([...observations].reverse(), Date.parse(tc.now), tc.maxAgeSeconds * 1000)).toEqual(
      tc.expected,
    );
  });

  it('covers the required scenarios', () => {
    const names = [...fixtures.valid, ...fixtures.merge].map((tc) => tc.name).join('\n');
    const codes = [...fixtures.invalid, ...fixtures.inputs].map((tc) => tc.expectedCode);
    for (const code of ['too_large', 'malformed', 'type', 'format', 'range', 'inconsistent', 'duplicate', 'too_many']) {
      expect(codes).toContain(code);
    }
    for (const scenario of [
      'weekly-only',
      'multiple model groups',
      'true zero',
      'unknown',
      'three devices',
      'session window',
      'error status',
      'smaller binding id wins',
      'error report keeps',
      'partial report replaces',
    ]) {
      expect(names).toContain(scenario);
    }
  });
});

describe('parseSnapshot', () => {
  const weekly = JSON.stringify(fixtures.valid[0]?.document);

  it('refuses oversized input before parsing it', () => {
    const padded = `${weekly}${' '.repeat(MAX_SNAPSHOT_BYTES)}`;
    expect(refusal(() => parseSnapshot(padded)).code).toBe('too_large');
  });

  it('refuses input that is not UTF-8 JSON', () => {
    expect(refusal(() => parseSnapshot('{"schemaVersion":')).code).toBe('malformed');
    expect(refusal(() => parseSnapshot(new Uint8Array([0x7b, 0xff, 0x7d]))).code).toBe('malformed');
  });

  it('accepts bytes', () => {
    expect(parseSnapshot(new TextEncoder().encode(weekly)).provider).toBe('codex');
  });
});

describe('effectiveRemaining', () => {
  it('keeps a true zero apart from unknown', () => {
    expect(effectiveRemaining({ usedPercent: 100, remainingPercent: 0 })).toBe(0);
    expect(effectiveRemaining({ usedPercent: 100, remainingPercent: null })).toBe(0);
    expect(effectiveRemaining({ usedPercent: 0, remainingPercent: null })).toBe(100);
    expect(effectiveRemaining({ usedPercent: null, remainingPercent: null })).toBeNull();
  });
});
