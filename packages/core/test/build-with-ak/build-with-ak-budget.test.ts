import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import {
  countingDatabase,
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
} from '../gateway/gateway-harness.js';
import { createHarness, READ, WRITE } from './build-with-ak-harness.js';

/** A DoH endpoint answering every A query with a public address and every AAAA query with none. */
async function doh(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const type = url.searchParams.get('type');
  const answer = type === 'A' ? [{ type: 1, data: '93.184.216.34' }] : [];
  return Response.json({ Status: 0, Answer: answer });
}

/**
 * One gateway invocation per HTTP request: every outbound fetch (the AS metadata, the token
 * exchange, each API call, the storage PUT and each DNS-over-HTTPS lookup) is a Workers external
 * subrequest, and every D1 call is a D1 query.
 */
async function budgetHarness() {
  const counter = { subrequests: 0, hosts: [] as string[] };
  const count = (url: string) => {
    counter.subrequests += 1;
    counter.hosts.push(new URL(url).host);
  };
  const resolver = createDohResolver({
    fetch: (async (input: string | URL | Request) => {
      count(String(input instanceof Request ? input.url : input));
      return doh(input);
    }) as typeof fetch,
  });
  const raw = openNodeSqlite();
  const { db, counter: d1 } = countingDatabase(raw);
  const h = await createHarness({
    db,
    audit: sqlAuditSink(db),
    resolver,
    wrapFetch: (inner) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        count(String(input instanceof Request ? input.url : input));
        return inner(input, init);
      }) as typeof fetch,
  });
  /** Runs one request and returns what it cost. */
  async function measure(bearer: string, name: string, args: Record<string, unknown>) {
    const before = { subrequests: counter.subrequests, d1: d1.calls };
    counter.hosts = [];
    const response = await h.raw(bearer, 'tools/call', { name, arguments: args });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).not.toContain('"isError":true');
    const cost = {
      subrequests: counter.subrequests - before.subrequests,
      d1: d1.calls - before.d1,
      hosts: counter.hosts,
    };
    expect(cost.subrequests).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
    expect(cost.d1).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    return cost;
  }
  return { h, measure };
}

describe('build_with_ak module: per-call Workers Free budget', () => {
  const png = btoa(String.fromCharCode(...new Uint8Array(64).fill(1)));

  it('costs three subrequests on a cold read and one once the delegated token is cached', async () => {
    const { h, measure } = await budgetHarness();
    h.fake.seed('user-1', 'Alpha');
    const bearer = await h.token(READ);
    // Warm the audit schema so the measured calls show the steady state.
    await measure(bearer, 'build_with_ak_list_templates', {});
    const cold = await measure(bearer, 'build_with_ak_get_listing', {});
    expect(cold.hosts).toEqual(['as.test', 'as.test', 'as.test']);
    expect(cold.subrequests).toBe(3);
    // The owner's stop and the audit event.
    expect(cold.d1).toBe(2);
    const warm = await measure(bearer, 'build_with_ak_get_blocks', {});
    expect(warm.subrequests).toBe(1);
    expect(warm.d1).toBe(1);
  });

  it('costs no subrequest for a local tool', async () => {
    const { h, measure } = await budgetHarness();
    const bearer = await h.token(READ);
    await measure(bearer, 'build_with_ak_list_templates', {});
    const local = await measure(bearer, 'build_with_ak_validate_listing', { draft: { name: 'x' } });
    expect(local.subrequests).toBe(0);
  });

  it('keeps the whole upload pipeline, DNS lookups included, within the budget', async () => {
    const { h, measure } = await budgetHarness();
    await measure(await h.token(READ), 'build_with_ak_list_templates', {});
    const bearer = await h.token(WRITE);
    const upload = await measure(bearer, 'build_with_ak_upload_media_payload', {
      filename: 'logo.png',
      kind: 'logo',
      mimeType: 'image/png',
      base64Content: png,
    });
    // Metadata, exchange, intent, two DoH lookups, the storage PUT and finalize.
    expect(upload.subrequests).toBe(7);
    expect(upload.hosts.filter((host) => host === 'storage.test')).toHaveLength(1);
    expect(upload.hosts.filter((host) => host === 'cloudflare-dns.com')).toHaveLength(2);
    expect(upload.d1).toBe(2);
  });
});
