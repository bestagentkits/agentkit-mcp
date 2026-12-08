import {
  canonicalJson,
  createTrustSet,
  type JsonObject,
  type SkillxTrustSet,
  signingPayload,
} from '../../src/skillx/index.js';
import v1 from './fixtures/release-manifest-v1.json' with { type: 'json' };

export const encoder = new TextEncoder();
export const ORIGIN = 'https://skillx.sh';
/** A synthetic token; tests assert it never leaks into errors. */
export const TEST_TOKEN = 'sx_test_token_never_echoed_0123456789';

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16));
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** Trust the public fixture test key (never the production key), plus any extra keys. */
export function fixtureTrust(revoked: string[] = [], extra: Record<string, Uint8Array> = {}): SkillxTrustSet {
  return createTrustSet({ [v1.testKey.keyId]: hexToBytes(v1.testKey.publicKeyHex), ...extra }, revoked);
}

export interface TestSigner {
  keyId: string;
  publicKey: Uint8Array;
  /** Canonical, signed manifest document bytes for `manifest` (its keyId is replaced). */
  sign(manifest: JsonObject): Promise<string>;
}

/** A throwaway Ed25519 key generated per test run, for manifests the vendored vectors do not cover. */
export async function createTestSigner(keyId = 'skillx-test-generated-1'): Promise<TestSigner> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    keyId,
    publicKey,
    async sign(manifest) {
      const unsigned: JsonObject = { ...manifest, keyId };
      const payload = signingPayload(unsigned);
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, payload as Uint8Array<ArrayBuffer>),
      );
      return canonicalJson({ ...unsigned, signature: bytesToBase64(sig) });
    },
  };
}

export interface RecordedCall {
  url: string;
  authorization: string | null;
}

export type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** A fetch stub that records every call and answers through `route`. No real network is reached. */
export function stubFetch(route: Route) {
  const calls: RecordedCall[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push({ url: input, authorization: headers.get('authorization') });
    if (init.redirect !== 'manual') throw new Error('the client must not follow redirects');
    return route(new URL(input), init);
  };
  return { fetch, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export const KEYS_OK = { algorithm: 'ed25519', active: [v1.testKey.keyId], revoked: [] };
