import type { ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../../src/auth/verifier.js';
import { parseConfig } from '../../src/config.js';
import { BuildWithAkApiError, createApiClient } from '../../src/modules/build-with-ak/api-client.js';
import { type BuildWithAkContext, withDelegation } from '../../src/modules/build-with-ak/delegation.js';
import { ISSUER, RESOURCE } from '../helpers.js';
import { BOTH, createHarness, payload, READ, WRITE } from './build-with-ak-harness.js';
import { API_BASE, AUDIENCE, STORAGE_ORIGIN } from './fake-build-with-ak.js';

/**
 * Compatibility with the standalone Build with AK MCP (build-with-ak-toolkits): the legacy error
 * codes a migrating client keeps using, pagination passthrough, tenant isolation on writes, audience
 * separation between the old and new resources, grant revocation at the API and replayed writes.
 * The compatibility matrix in docs/build-with-ak-compatibility.md cites these cases.
 */

const LISTING_A = '00000000-0000-4000-8000-000000000001';
const STALE_REVISION = '00000000-0000-4000-8000-000000009999';
const png = (bytes: number) => btoa(String.fromCharCode(...new Uint8Array(bytes).fill(1)));

describe('build_with_ak compatibility: legacy error codes', () => {
  it.each([
    [{ error: 'The draft changed since you read it', code: 'STALE_REVISION' }, 409, 'conflict', 'STALE_REVISION'],
    [{ error: 'Conflict' }, 409, 'conflict', 'STALE_REVISION'],
    [{ error: 'Listing quota exceeded', code: 'LISTING_QUOTA_EXCEEDED' }, 409, 'conflict', 'LISTING_QUOTA_EXCEEDED'],
    [{ error: 'Invalid or expired access token' }, 401, 'auth_required', 'AUTH_FAILED'],
    [{ error: 'More permission needed', code: 'insufficient_scope' }, 403, 'insufficient_scope', 'AUTH_FAILED'],
    [{ error: 'Listing not found', code: 'NOT_FOUND' }, 404, 'not_found', 'NOT_FOUND'],
    [{ error: 'Draft is not ready', code: 'INVALID_ASSET_REFERENCE' }, 422, 'invalid_arguments', 'VALIDATION_ERROR'],
    [{ error: 'Too many requests' }, 429, 'rate_limited', 'RATE_LIMITED'],
    [{ error: 'Invalid listing id', code: 'INVALID_LISTING_ID' }, 400, 'invalid_arguments', 'INVALID_LISTING_ID'],
    [{ error: 'Server error', code: 'DB_DOWN' }, 503, 'upstream_unavailable', 'DB_DOWN'],
  ])('maps API body %j with HTTP %i to %s and the standalone code %s', async (body, status, code, legacyCode) => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () => Response.json(body, { status });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({ code, legacyCode, status });
  });

  it('names the scope to approve when the API refuses for one without naming it', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () =>
      Response.json({ error: 'More permission needed', code: 'insufficient_scope' }, { status: 403 });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    const { error } = payload(result);
    expect(error.scope).toBeTruthy();
    expect(error.remediation).toBe(`Sign in again and approve the ${error.scope} scope.`);
  });

  it('sets no legacy code where the standalone server would set none', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () => Response.json({ error: 'Illegal state transition' }, { status: 400 });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error).toMatchObject({ code: 'invalid_arguments', status: 400 });
    expect(payload(result).error).not.toHaveProperty('legacyCode');
  });

  it.each([
    [409, 'STALE_REVISION'],
    [400, undefined],
  ])(
    'drops an API code outside the safe pattern on HTTP %i and falls back to the status mapping',
    async (status, legacyCode) => {
      const h = await createHarness();
      const client = await h.mcp(await h.token(READ));
      const unsafe = 'QUOTA EXCEEDED <script>';
      h.fake.state.nextApiResponse = () => Response.json({ error: 'Refused', code: unsafe }, { status });
      const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
      const error = payload(result).error;
      expect(error).toMatchObject({ status });
      expect(error).not.toHaveProperty('apiCode');
      if (legacyCode === undefined) expect(error).not.toHaveProperty('legacyCode');
      else expect(error.legacyCode).toBe(legacyCode);
      expect(JSON.stringify(result)).not.toContain(unsafe);
    },
  );

  it('keeps the standalone code for an unknown template', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    const result = await client.callTool({
      name: 'build_with_ak_apply_template',
      arguments: { templateId: 'nope', metadata: { name: 'Demo', tagline: 'A demo product' } },
    });
    expect(payload(result).error).toMatchObject({ code: 'invalid_arguments', legacyCode: 'UNKNOWN_TEMPLATE' });
  });

  it('keeps the standalone codes for an oversized file and a storage rejection', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const oversized = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: { filename: 'logo.png', kind: 'logo', mimeType: 'image/png', base64Content: png(2048) },
    });
    expect(payload(oversized).error).toMatchObject({ code: 'too_large', legacyCode: 'FILE_TOO_LARGE' });

    h.fake.state.options.storageStatus = 403;
    const rejected = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: { filename: 'logo.png', kind: 'logo', mimeType: 'image/png', base64Content: png(64) },
    });
    expect(payload(rejected).error).toMatchObject({
      code: 'upload_failed',
      legacyCode: 'R2_UPLOAD_REJECTED',
      status: 403,
    });
    // Rejected bytes are never finalized into an asset.
    expect(h.fake.state.apiRequests.filter((r) => r.path === '/media/finalize')).toHaveLength(0);
  });

  it('keeps the standalone code for a storage PUT that fails before any answer', async () => {
    const h = await createHarness({
      wrapFetch: (inner) => async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith(`${STORAGE_ORIGIN}/`)) throw new TypeError('fetch failed');
        return inner(input, init);
      },
    });
    const client = await h.mcp(await h.token(WRITE));
    const result = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: { filename: 'logo.png', kind: 'logo', mimeType: 'image/png', base64Content: png(64) },
    });
    expect(payload(result).error).toMatchObject({ code: 'upload_failed', legacyCode: 'R2_UPLOAD_FAILED' });
    // The presigned query never reaches the caller.
    expect(JSON.stringify(result)).not.toContain('presigned-signature-value');
    expect(h.fake.state.apiRequests.filter((r) => r.path === '/media/finalize')).toHaveLength(0);
  });

  it('keeps the standalone codes on a remote resource read', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    const read = async (body: Record<string, unknown>, status: number) => {
      h.fake.state.nextApiResponse = () => Response.json(body, { status });
      try {
        await client.readResource({ uri: 'build-with-ak://remote/listing' });
      } catch (error) {
        return (error as { data?: unknown }).data;
      }
      throw new Error('the read did not fail');
    };
    expect(await read({ error: 'Conflict' }, 409)).toMatchObject({
      error: 'conflict',
      legacyCode: 'STALE_REVISION',
      status: 409,
    });
    expect(await read({ error: 'Invalid or expired access token' }, 401)).toMatchObject({
      error: 'auth_required',
      legacyCode: 'AUTH_FAILED',
      status: 401,
    });
  });

  it('keeps the standalone code for an unreachable API', async () => {
    const h = await createHarness({
      wrapFetch: (inner) => async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith(`${API_BASE}/`)) throw new TypeError('fetch failed');
        return inner(input, init);
      },
    });
    const client = await h.mcp(await h.token(READ));
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error).toMatchObject({
      code: 'transport_error',
      legacyCode: 'NETWORK_ERROR',
      retryable: true,
    });
  });
});

describe('build_with_ak compatibility: legacy codes for timeouts and cancellations', () => {
  /** A fetch that never answers until its signal aborts. */
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const request = { method: 'GET', path: '/listing' } as const;
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BuildWithAkApiError);
    return error as BuildWithAkApiError;
  };

  it('maps an API request that times out to TIMEOUT', async () => {
    const api = createApiClient({ baseUrl: API_BASE, fetch: hanging, timeoutMs: 20 });
    const error = await failure(api.call(request, { token: 'dlg', secrets: ['dlg'] }));
    expect(error.code).toBe('timeout');
    expect(error.extra).toMatchObject({ legacyCode: 'TIMEOUT', retryable: true });
  });

  it('maps a cancelled API request to TIMEOUT', async () => {
    const api = createApiClient({ baseUrl: API_BASE, fetch: hanging, timeoutMs: 60_000 });
    const controller = new AbortController();
    const pending = failure(api.call(request, { token: 'dlg', secrets: ['dlg'], signal: controller.signal }));
    controller.abort();
    const error = await pending;
    expect(error.code).toBe('cancelled');
    expect(error.extra).toMatchObject({ legacyCode: 'TIMEOUT' });
  });

  it('maps a cancelled storage PUT to R2_UPLOAD_FAILED like the standalone server', async () => {
    const controller = new AbortController();
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: RESOURCE,
        OAUTH_ISSUER: ISSUER,
        AUTH_MODE: 'required',
        DEPLOY_ENV: 'test',
        BUILD_WITH_AK_AUDIENCE: AUDIENCE,
      },
      { version: '0.0.0-test' },
    );
    const ctx: BuildWithAkContext = {
      config,
      audit: { record: async () => undefined },
      exchanger: {
        configured: true,
        exchange: async () => ({ accessToken: 'dlg', scopes: [WRITE], expiresAt: Number.MAX_SAFE_INTEGER }),
      },
      api: { call: async () => null },
      uploadFetch: (input, init) => {
        controller.abort();
        return hanging(input, init);
      },
      now: Date.now,
      stopped: async () => false,
    };
    const principal: Principal = {
      subject: 'user-1',
      clientId: 'client-1',
      scopes: [WRITE],
      expiresAt: 0,
      kind: 'user',
    };
    // Justified cast: withDelegation reads only the verified bearer token and the request's abort
    // signal from the SDK's request context, which has no public constructor.
    const serverContext = {
      http: { authInfo: { token: 'subject-token' } },
      mcpReq: { signal: controller.signal },
    } as unknown as ServerContext;
    const error = await failure(
      withDelegation(ctx, principal, serverContext, { action: 'test', target: 'upload' }, WRITE, (session) =>
        session.upload(`${STORAGE_ORIGIN}/staging/key-1`, new Uint8Array(4), 'image/png'),
      ),
    );
    expect(error.code).toBe('cancelled');
    expect(error.extra).toMatchObject({ legacyCode: 'R2_UPLOAD_FAILED' });
  });
});

describe('build_with_ak compatibility: pagination and output', () => {
  it('passes limit and offset through, including offset 0, and returns the page as the API answers it', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ));
    const page = payload(
      await client.callTool({ name: 'build_with_ak_list_listings', arguments: { limit: 1, offset: 0 } }),
    );
    expect(h.fake.state.apiRequests[0]?.search).toBe('?limit=1&offset=0');
    expect(page).toMatchObject({
      total: 1,
      limit: 1,
      offset: 0,
      quota: { limit: 1, used: 1, remaining: 0 },
      purchaseUrl: 'https://as.test/build-with-ak/purchase',
    });
    expect(page.listings).toHaveLength(1);
  });

  it('refuses a page size outside 1-100 before any request, like the standalone schema', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    const result = await client.callTool({ name: 'build_with_ak_list_listings', arguments: { limit: 101 } });
    expect(result.isError).toBe(true);
    expect(h.fake.state.counts.token).toBe(0);
  });
});

describe('build_with_ak compatibility: two tenants on writes', () => {
  it("never lets one owner change, submit or read another owner's listing", async () => {
    const h = await createHarness();
    const alpha = h.fake.seed('user-1', 'Alpha');
    h.fake.seed('user-2', 'Beta');
    const bob = await h.mcp(await h.token(BOTH, 'user-2', 'grant-b'));
    const attempts = [
      { name: 'build_with_ak_update_listing', arguments: { listingId: alpha.id, name: 'Hijacked', slug: 'hijacked' } },
      { name: 'build_with_ak_submit_listing', arguments: { listingId: alpha.id } },
      { name: 'build_with_ak_patch_block', arguments: { listingId: alpha.id, blockId: 'b1', patch: { order: 5 } } },
      { name: 'build_with_ak_reorder_blocks', arguments: { listingId: alpha.id, blockIds: ['b2', 'b1'] } },
      { name: 'build_with_ak_get_blocks', arguments: { listingId: alpha.id } },
      { name: 'build_with_ak_get_analytics', arguments: { listingId: alpha.id } },
    ];
    for (const attempt of attempts) {
      const result = await bob.callTool(attempt);
      expect(result.isError, attempt.name).toBe(true);
      expect(payload(result).error, attempt.name).toMatchObject({ code: 'not_found', status: 404 });
      expect(JSON.stringify(result), attempt.name).not.toContain('Alpha');
    }
    expect(alpha).toMatchObject({ name: 'Alpha', status: 'draft' });
    expect(alpha.submittedRevisionId).toBeUndefined();
    expect(alpha.blocks.map((block) => block.id)).toEqual(['b1', 'b2']);
    // Each API request carried a token delegated for Bob alone.
    const subjects = new Set(
      h.fake.state.apiRequests.map(
        (r) => h.fake.delegated.get(r.authorization?.slice('Bearer '.length) ?? '')?.subject,
      ),
    );
    expect([...subjects]).toEqual(['user-2']);
  });

  it("serves each owner's remote resources from their own account", async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    h.fake.seed('user-2', 'Beta');
    const alice = await h.mcp(await h.token(READ, 'user-1', 'grant-a'));
    const bob = await h.mcp(await h.token(READ, 'user-2', 'grant-b'));
    const read = async (client: typeof alice) =>
      JSON.parse(
        ((await client.readResource({ uri: 'build-with-ak://remote/listing' })).contents[0] as { text: string }).text,
      ).listing.name;
    expect(await read(alice)).toBe('Alpha');
    expect(await read(bob)).toBe('Beta');
  });
});

describe('build_with_ak compatibility: old and new audiences', () => {
  it('refuses a delegated Build with AK API token presented to the gateway', async () => {
    const h = await createHarness();
    const delegatedAudience = await h.issuer.sign({ scope: BOTH, aud: AUDIENCE });
    const res = await h.raw(delegatedAudience, 'tools/call', { name: 'build_with_ak_list_listings', arguments: {} });
    expect(res.status).toBe(401);
    expect(h.fake.state.counts.token).toBe(0);
    expect(h.fake.state.counts.api).toBe(0);
  });

  it('fails closed when the API refuses the delegated audience, never falling back to the caller token', async () => {
    const h = await createHarness({ env: { BUILD_WITH_AK_AUDIENCE: 'https://bwak.agentkit.best/mcp' } });
    h.fake.seed('user-1', 'Alpha');
    const subject = await h.token(READ);
    const client = await h.mcp(subject);
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error).toMatchObject({ code: 'auth_required', status: 401 });
    expect(h.fake.state.exchanges[0]?.form.resource).toBe('https://bwak.agentkit.best/mcp');
    expect(h.fake.state.apiRequests).toHaveLength(1);
    expect(h.fake.state.apiRequests[0]?.authorization).not.toContain(subject);
  });
});

describe('build_with_ak compatibility: revoked grants', () => {
  it('stops at once when the grant behind a cached delegated token is revoked, and resumes on a new grant', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ, 'user-1', 'grant-old'));
    expect(payload(await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} })).listing.name).toBe(
      'Alpha',
    );
    h.fake.revoke('user-1');
    h.fake.state.options.exchangeError = { error: 'invalid_grant' };
    const apiBefore = h.fake.state.counts.api;
    const refused = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(refused).error).toMatchObject({ code: 'auth_required', legacyCode: 'AUTH_FAILED', status: 401 });
    // One API request with the revoked token: no retry and no other credential.
    expect(h.fake.state.counts.api - apiBefore).toBe(1);
    expect(JSON.stringify(refused)).not.toContain('Alpha');
    // Fresh consent mints a new grant, which never reuses the revoked grant's cached token.
    h.fake.state.options.exchangeError = undefined;
    const renewed = await h.mcp(await h.token(READ, 'user-1', 'grant-new'));
    const tokensBefore = h.fake.state.counts.token;
    expect(payload(await renewed.callTool({ name: 'build_with_ak_get_listing', arguments: {} })).listing.name).toBe(
      'Alpha',
    );
    expect(h.fake.state.counts.token - tokensBefore).toBe(1);
  });
});

describe('build_with_ak compatibility: replayed and failed writes', () => {
  it('refuses a replayed CAS update with the stale revision instead of applying it twice', async () => {
    const h = await createHarness();
    const alpha = h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const write = {
      name: 'build_with_ak_update_listing',
      arguments: { name: 'Alpha 2', slug: 'alpha-2', expectedDraftRevisionId: alpha.draftRevisionId },
    };
    const first = payload(await client.callTool(write));
    const replay = await client.callTool(write);
    expect(payload(replay).error).toMatchObject({ code: 'conflict', apiCode: 'STALE_REVISION', status: 409 });
    expect(alpha.draftRevisionId).toBe(first.listing.draftRevisionId);
    expect(h.fake.state.apiRequests.filter((r) => r.method === 'PUT')).toHaveLength(2);
  });

  it('refuses a replayed submit and keeps the frozen revision', async () => {
    const h = await createHarness();
    const alpha = h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const frozen = alpha.draftRevisionId;
    await client.callTool({ name: 'build_with_ak_submit_listing', arguments: { listingId: alpha.id } });
    const replay = await client.callTool({ name: 'build_with_ak_submit_listing', arguments: { listingId: alpha.id } });
    expect(payload(replay).error).toMatchObject({ code: 'invalid_arguments', status: 400 });
    expect(alpha).toMatchObject({ status: 'pending_review', submittedRevisionId: frozen });
    // A submit with a stale revision is refused too.
    const stale = await client.callTool({
      name: 'build_with_ak_submit_listing',
      arguments: { listingId: alpha.id, expectedDraftRevisionId: STALE_REVISION },
    });
    expect(payload(stale).error).toMatchObject({ code: 'conflict', apiCode: 'STALE_REVISION' });
  });

  it('never retries a write the API failed or could not answer', async () => {
    let failNext: 'status' | 'network' | undefined;
    let attempts = 0;
    const h = await createHarness({
      wrapFetch: (inner) => async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith(`${API_BASE}/listing/submit`)) {
          attempts += 1;
          if (failNext === 'network') throw new TypeError('fetch failed');
          if (failNext === 'status') return Response.json({ error: 'Unavailable' }, { status: 503 });
        }
        return inner(request);
      },
    });
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(WRITE));
    failNext = 'status';
    const unavailable = await client.callTool({
      name: 'build_with_ak_submit_listing',
      arguments: { listingId: LISTING_A },
    });
    expect(payload(unavailable).error).toMatchObject({ code: 'upstream_unavailable', retryable: true });
    expect(attempts).toBe(1);
    failNext = 'network';
    const unreachable = await client.callTool({
      name: 'build_with_ak_submit_listing',
      arguments: { listingId: LISTING_A },
    });
    expect(payload(unreachable).error).toMatchObject({ code: 'transport_error', legacyCode: 'NETWORK_ERROR' });
    expect(attempts).toBe(2);
  });
});

describe('build_with_ak compatibility: media listing pages (additive extension)', () => {
  const asset = (n: number, owner = 'user-1', kind = 'screenshot') => ({
    id: `00000000-0000-4000-8000-${String(7000 + n).padStart(12, '0')}`,
    owner,
    kind,
    finalizedAt: `2026-11-${String(30 - n).padStart(2, '0')}T00:00:00.000Z`,
  });

  it('sends no paging parameters when none are given, as the standalone tool did', async () => {
    const h = await createHarness();
    h.fake.state.mediaAssets.push(asset(1), asset(2));
    const client = await h.mcp(await h.token(READ));
    const page = payload(await client.callTool({ name: 'build_with_ak_list_media_assets', arguments: {} }));
    expect(h.fake.state.apiRequests[0]?.search).toBe('');
    expect(page.assets).toHaveLength(2);
    expect(page.pagination).toEqual({ hasMore: false, nextCursor: null });
    expect(page).not.toHaveProperty('nextCursor');
  });

  it('passes limit and cursor through and returns the API pagination until the last page', async () => {
    const h = await createHarness();
    h.fake.state.mediaAssets.push(asset(1), asset(2), asset(3), asset(4, 'user-2'));
    const client = await h.mcp(await h.token(READ));
    const first = payload(
      await client.callTool({ name: 'build_with_ak_list_media_assets', arguments: { kind: 'screenshot', limit: 2 } }),
    );
    expect(h.fake.state.apiRequests[0]?.search).toBe('?kind=screenshot&limit=2');
    expect(first.assets.map((a: { id: string }) => a.id)).toEqual([asset(1).id, asset(2).id]);
    expect(first.pagination).toEqual({ hasMore: true, nextCursor: asset(2).finalizedAt });
    const second = payload(
      await client.callTool({
        name: 'build_with_ak_list_media_assets',
        arguments: { kind: 'screenshot', limit: 2, cursor: first.pagination.nextCursor },
      }),
    );
    expect(new URLSearchParams(h.fake.state.apiRequests[1]?.search).get('cursor')).toBe(first.pagination.nextCursor);
    // Only the caller's own assets, and the last page has no cursor.
    expect(second.assets.map((a: { id: string }) => a.id)).toEqual([asset(3).id]);
    expect(second.pagination).toEqual({ hasMore: false, nextCursor: null });
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: '' }, { cursor: 'x'.repeat(129) }])(
    'refuses %j before any request',
    async (args) => {
      const h = await createHarness();
      const client = await h.mcp(await h.token(READ));
      const result = await client.callTool({ name: 'build_with_ak_list_media_assets', arguments: args });
      expect(result.isError).toBe(true);
      expect(h.fake.state.counts.token).toBe(0);
    },
  );
});
