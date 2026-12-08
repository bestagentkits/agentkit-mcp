import { describe, expect, it } from 'vitest';
import { skillxGet } from '../../src/skillx/http-transport.js';
import { type JsonObject, SkillxClient, SkillxError } from '../../src/skillx/index.js';
import {
  createTestSigner,
  fixtureTrust,
  json,
  KEYS_OK,
  ORIGIN,
  type RecordedCall,
  stubFetch,
  TEST_TOKEN,
} from './fixture-helpers.js';
import fixtures from './fixtures/http-status-fixtures.json' with { type: 'json' };
import v1 from './fixtures/release-manifest-v1.json' with { type: 'json' };

/** Cases that describe the Go dialer or proxy, which a fetch-based client does not own. */
const NOT_APPLICABLE: Record<string, string> = {
  'host resolves to a private address':
    'fetch exposes no dial-time address (ADR 0001); IP-literal and localhost base URLs are refused instead',
  'proxy that forwards instead of tunneling': 'the fetch runtime owns proxying; the client never configures a proxy',
};

const valid = v1.valid[0];
if (!valid) throw new Error('fixture has no valid manifest');
const IDENTITY = valid.manifest.identity;
const DIGEST = valid.manifest.releaseDigest;

type Case = (typeof fixtures.cases)[number];
interface CaseResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyBytes?: number;
  networkError?: string;
}

const signer = await createTestSigner();
const otherKind = await signer.sign({ ...(valid.manifest as unknown as JsonObject), kind: 'agent' });

function buildResponse(r: CaseResponse): Response {
  if (r.networkError) {
    const code = r.networkError === 'tls' ? 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' : 'ECONNREFUSED';
    throw new TypeError('fetch failed', { cause: { code } });
  }
  let body: BodyInit | null = null;
  if (r.bodyBytes !== undefined) body = new Uint8Array(r.bodyBytes).fill(0x61);
  else if (r.body === '<signed manifest bytes>') body = valid?.document ?? null;
  else if (r.body === '<signed manifest bytes, kind other than skill>') body = otherKind;
  else if (typeof r.body === 'string') body = r.body;
  else if (r.body !== null && r.body !== undefined) body = JSON.stringify(r.body);
  return new Response(body, { status: r.status ?? 200, headers: r.headers ?? {} });
}

function endpointPath(tc: Case): string {
  const version = encodeURIComponent(tc.request.version ?? '');
  switch (tc.request.endpoint) {
    case 'keys':
      return '/api/v1/keys';
    case 'packages/{name}/releases':
      return `/api/v1/packages/${IDENTITY}/releases`;
    case 'packages/{name}/releases/{version}':
      return `/api/v1/packages/${IDENTITY}/releases/${version}`;
    case 'releases/{digest}/manifest':
      return `/api/v1/releases/${DIGEST}/manifest?version=${version}`;
    case 'releases/{digest}/files/{path}':
      return `/api/v1/releases/${DIGEST}/files/${tc.request.path}?version=${version}`;
    case 'releases/{digest}/artifact':
      return `/api/v1/releases/${DIGEST}/artifact?version=${version}`;
  }
  throw new Error(`unknown endpoint ${tc.request.endpoint}`);
}

async function run(tc: Case) {
  const target = endpointPath(tc);
  const response = tc.response as CaseResponse | null;
  const { fetch, calls } = stubFetch((url) => {
    const path = url.pathname + url.search;
    if (path === target && response) return buildResponse(response);
    if (path === '/api/v1/keys') return json(KEYS_OK);
    if (path === `/api/v1/releases/${DIGEST}/manifest?version=1.2.0`) return new Response(valid?.document);
    return json({ error: { code: 'not_found' } }, 404);
  });
  const waits: number[] = [];
  const client = new SkillxClient({
    fetch,
    trust: fixtureTrust([], { [signer.keyId]: signer.publicKey }),
    ...(tc.request.authorization ? { token: () => TEST_TOKEN } : {}),
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  const version = tc.request.version ?? '1.2.0';
  const locked = 'locked' in tc.request && tc.request.locked === true;
  const lockHost = 'lockHost' in tc.request ? { lockHost: tc.request.lockHost } : {};
  const attempt = async (): Promise<unknown> => {
    switch (tc.request.endpoint) {
      case 'keys':
        return client.refreshKeys();
      case 'packages/{name}/releases':
        return client.listReleases(IDENTITY);
      case 'packages/{name}/releases/{version}':
        return client.getManifest({ identity: IDENTITY, version });
      case 'releases/{digest}/manifest':
        return client.getManifest({ identity: IDENTITY, version, digest: DIGEST, locked, ...lockHost });
      case 'releases/{digest}/files/{path}': {
        const { value } = await client.getManifest({ identity: IDENTITY, version, digest: DIGEST });
        return client.readFile(value, tc.request.path ?? 'SKILL.md');
      }
      default: {
        const transport = {
          fetch,
          origin: ORIGIN,
          sleep: async (ms: number) => void waits.push(ms),
          random: () => 0.5,
        };
        return skillxGet(transport, { path: target, limit: 32 << 20, attempts: 3, timeoutMs: 1000, token: TEST_TOKEN });
      }
    }
  };
  const outcome = await attempt().then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { outcome, calls, waits, client, target };
}

function targetCalls(calls: RecordedCall[], target: string) {
  return calls.filter((c) => c.url === ORIGIN + target);
}

describe('SkillX HTTP status fixtures', () => {
  it.each(fixtures.cases.map((c) => [c.name, c] as const))('%s', async (name, tc) => {
    if (NOT_APPLICABLE[name]) return;
    const { outcome, calls, waits, client, target } = await run(tc);
    const expected = tc.expect as {
      code: string | null;
      fallback?: boolean;
      waits?: boolean;
      attempts?: number;
      dials?: number;
      warning?: string;
      authorizationForwarded?: boolean;
    };
    for (const call of calls) expect(call.url.startsWith(`${ORIGIN}/`)).toBe(true);
    if (expected.code === null) {
      expect(outcome.error).toBeUndefined();
      const warnings = Array.isArray(outcome.value)
        ? outcome.value
        : (outcome.value as { warnings: string[] }).warnings;
      expect(warnings).toContain(expected.warning);
      if (tc.request.endpoint === 'keys') expect(client.trust().revoked.size).toBe(0);
      return;
    }
    expect(outcome.error).toBeInstanceOf(SkillxError);
    const error = outcome.error as SkillxError;
    expect(error.code).toBe(expected.code);
    expect(error.message).not.toContain(TEST_TOKEN);
    if (expected.fallback !== undefined) expect(error.fallback).toBe(expected.fallback);
    if (expected.waits === true) expect(waits).toEqual([5000, 5000]);
    if (expected.waits === false) expect(waits).toEqual([]);
    if (expected.attempts !== undefined) expect(targetCalls(calls, target)).toHaveLength(expected.attempts);
    if (expected.dials === 0) expect(calls).toHaveLength(0);
  });

  it('lists every not-applicable case by its fixture name', () => {
    const names = new Set(fixtures.cases.map((c) => c.name));
    for (const name of Object.keys(NOT_APPLICABLE)) expect(names.has(name)).toBe(true);
  });
});
