import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILD_WITH_AK_TOOL_SCOPES,
  MAX_PAYLOAD_BASE64_CHARS,
  MAX_PAYLOAD_BYTES,
} from '../../src/modules/build-with-ak/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { ALL_TOOLS, BOTH, createHarness, payload, READ, WRITE } from './build-with-ak-harness.js';
import { API_BASE, AUDIENCE, STORAGE_ORIGIN } from './fake-build-with-ak.js';

const LISTING_A = '00000000-0000-4000-8000-000000000001';
const STALE_REVISION = '00000000-0000-4000-8000-000000009999';

afterEach(() => vi.restoreAllMocks());

describe('build_with_ak module: catalog and contract', () => {
  it('lists the standalone and block tools with their input schemas to a caller holding both Build with AK scopes', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(BOTH));
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).filter((name) => name.startsWith('build_with_ak_'));
    expect(names.sort()).toEqual([...ALL_TOOLS].sort());
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const properties = (name: string) => Object.keys(byName.get(name)?.inputSchema.properties ?? {}).sort();
    const required = (name: string) => [...(byName.get(name)?.inputSchema.required ?? [])].sort();
    expect(properties('build_with_ak_update_listing')).toEqual(
      [
        'blocks',
        'category',
        'coverAssetId',
        'demoUrl',
        'description',
        'expectedDraftRevisionId',
        'githubUrl',
        'listingId',
        'logoAssetId',
        'name',
        'slug',
        'tagline',
        'twitterUrl',
        'websiteUrl',
      ].sort(),
    );
    expect(required('build_with_ak_create_listing')).toEqual(['name', 'slug']);
    expect(properties('build_with_ak_get_analytics')).toEqual(['from', 'listingId', 'to']);
    expect(properties('build_with_ak_list_listings')).toEqual(['limit', 'offset']);
    expect(required('build_with_ak_submit_listing')).toEqual(['listingId']);
    expect(required('build_with_ak_patch_block')).toEqual(['blockId', 'patch']);
    expect(required('build_with_ak_reorder_blocks')).toEqual(['blockIds']);
    expect(required('build_with_ak_add_block')).toEqual(['content']);
    expect(properties('build_with_ak_add_block')).toEqual(['content', 'id', 'listingId']);
    expect(required('build_with_ak_delete_block')).toEqual(['blockId']);
    expect(required('build_with_ak_replace_blocks')).toEqual(['blocks']);
    expect(byName.get('build_with_ak_add_block')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    for (const name of ['build_with_ak_delete_block', 'build_with_ak_replace_blocks']) {
      expect(byName.get(name)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(required('build_with_ak_upload_media_payload')).toEqual(['base64Content', 'filename', 'kind', 'mimeType']);
    expect(required('build_with_ak_apply_template')).toEqual(['metadata', 'templateId']);
    expect(byName.get('build_with_ak_submit_listing')?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get('build_with_ak_get_listing')?.annotations).toMatchObject({ readOnlyHint: true });
    // The local-only stdio tool never reaches the remote gateway.
    expect(byName.has('build_with_ak_upload_media_file')).toBe(false);
  });

  it('lists each tool only to a caller holding its scope', async () => {
    const h = await createHarness();
    const listed = async (scope: string) =>
      (await (await h.mcp(await h.token(scope))).listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('build_with_ak_'))
        .sort();
    const reads = ALL_TOOLS.filter((name) => BUILD_WITH_AK_TOOL_SCOPES[name] === READ).sort();
    const writes = ALL_TOOLS.filter((name) => BUILD_WITH_AK_TOOL_SCOPES[name] === WRITE).sort();
    expect(reads.length + writes.length).toBe(ALL_TOOLS.length);
    expect(await listed(READ)).toEqual(reads);
    expect(await listed(WRITE)).toEqual(writes);
  });

  it('shows no Build with AK tool, prompt or resource to a caller without a Build with AK scope', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token('skills:read'));
    expect((await client.listTools()).tools.some((tool) => tool.name.startsWith('build_with_ak_'))).toBe(false);
    expect((await client.listPrompts()).prompts).toEqual([]);
    expect((await client.listResources()).resources.some((r) => r.uri.startsWith('build-with-ak://'))).toBe(false);
  });

  it('is unavailable, and says why, without the exchange client', async () => {
    const h = await createHarness({
      env: { AGENTKIT_MCP_GATEWAY_CLIENT_ID: '', AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: '' },
    });
    const client = await h.mcp(await h.token(`${BOTH} skills:read`));
    expect((await client.listTools()).tools.some((tool) => tool.name.startsWith('build_with_ak_'))).toBe(false);
    const info = payload(await client.callTool({ name: 'server_info', arguments: {} }));
    expect(JSON.stringify(info)).toContain('needs AGENTKIT_MCP_GATEWAY_CLIENT_ID');
  });

  it('is unavailable, and says why, without the Build with AK audience', async () => {
    const h = await createHarness({ env: { BUILD_WITH_AK_AUDIENCE: '' } });
    const client = await h.mcp(await h.token(`${BOTH} skills:read`));
    expect((await client.listTools()).tools.some((tool) => tool.name.startsWith('build_with_ak_'))).toBe(false);
    const info = payload(await client.callTool({ name: 'server_info', arguments: {} }));
    expect(JSON.stringify(info)).toContain('needs BUILD_WITH_AK_AUDIENCE');
    expect(h.fake.state.counts.token).toBe(0);
  });

  it('serves the local tools without exchanging a token', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    const templates = await client.callTool({ name: 'build_with_ak_list_templates', arguments: {} });
    expect(JSON.parse((templates.content as { text: string }[])[0]?.text ?? '[]')).toHaveLength(5);
    const applied = payload(
      await client.callTool({
        name: 'build_with_ak_apply_template',
        arguments: { templateId: 'minimalist_showcase', metadata: { name: 'Demo', tagline: 'A demo product' } },
      }),
    );
    expect(applied.blocks).toHaveLength(4);
    const unknown = await client.callTool({
      name: 'build_with_ak_apply_template',
      arguments: { templateId: 'nope', metadata: { name: 'Demo', tagline: 'A demo product' } },
    });
    expect(unknown.isError).toBe(true);
    expect(payload(unknown).error.code).toBe('invalid_arguments');
    const validated = payload(
      await client.callTool({
        name: 'build_with_ak_validate_listing',
        arguments: { draft: { name: 'Demo', slug: 'admin', tagline: 'short' } },
      }),
    );
    expect(validated.isDraftValid).toBe(true);
    expect(validated.isSubmissionReady).toBe(false);
    expect(validated.errors.some((e: { path: string }) => e.path === 'slug')).toBe(true);
    expect(h.fake.state.counts).toEqual({ metadata: 0, token: 0, api: 0, storage: 0 });
  });
});

describe('build_with_ak module: authorization', () => {
  it('answers the HTTP scope challenge for a tool the token lacks the scope for (incremental consent)', async () => {
    const h = await createHarness();
    const none = await h.raw(await h.token('skills:read'), 'tools/call', {
      name: 'build_with_ak_list_listings',
      arguments: {},
    });
    expect(none.status).toBe(403);
    expect(none.headers.get('www-authenticate')).toContain(`scope="${READ}"`);
    const readOnly = await h.raw(await h.token(READ), 'tools/call', {
      name: 'build_with_ak_update_listing',
      arguments: { name: 'x', slug: 'xyz' },
    });
    expect(readOnly.status).toBe(403);
    expect(readOnly.headers.get('www-authenticate')).toContain(`scope="${WRITE}"`);
    const resource = await h.raw(await h.token('skills:read'), 'resources/read', {
      uri: 'build-with-ak://remote/listing',
    });
    expect(resource.status).toBe(403);
    expect(h.fake.state.counts.token).toBe(0);
  });

  it('exchanges and sends nothing while the owner stopped every agent', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const h = await createHarness({ db });
    const client = await h.mcp(await h.token(BOTH));
    await db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    const refused = payload(await client.callTool({ name: 'build_with_ak_list_listings', arguments: {} }));
    expect(refused.error.code).toBe('stopped_by_owner');
    await expect(client.readResource({ uri: 'build-with-ak://remote/analytics' })).rejects.toThrow();
    expect(h.fake.state.exchanges).toEqual([]);
    expect(h.fake.state.apiRequests).toEqual([]);
  });

  it('exchanges for exactly the scope a tool needs and calls the API with the delegated token only', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const subject = await h.token(BOTH);
    const client = await h.mcp(subject);
    const listed = payload(await client.callTool({ name: 'build_with_ak_list_listings', arguments: { limit: 5 } }));
    expect(listed.listings).toHaveLength(1);
    expect(h.fake.state.exchanges[0]?.form).toMatchObject({ scope: READ, resource: AUDIENCE, subject_token: subject });
    const request = h.fake.state.apiRequests[0];
    expect(request?.search).toBe('?limit=5');
    expect(request?.authorization).toMatch(/^Bearer dlg-/);
    expect(request?.authorization).not.toContain(subject);
    await client.callTool({
      name: 'build_with_ak_patch_block',
      arguments: { blockId: 'b2', patch: { order: 0 } },
    });
    expect(h.fake.state.exchanges[1]?.form.scope).toBe(WRITE);
  });

  it('keeps two tenants apart and never shares a delegated token between them', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    h.fake.seed('user-2', 'Beta');
    const alice = await h.mcp(await h.token(READ, 'user-1', 'grant-a'));
    const bob = await h.mcp(await h.token(READ, 'user-2', 'grant-b'));
    const a = payload(await alice.callTool({ name: 'build_with_ak_get_listing', arguments: {} }));
    const b = payload(await bob.callTool({ name: 'build_with_ak_get_listing', arguments: {} }));
    expect(a.listing.name).toBe('Alpha');
    expect(b.listing.name).toBe('Beta');
    expect(h.fake.state.counts.token).toBe(2);
    const [first, second] = h.fake.state.apiRequests;
    expect(first?.authorization).not.toBe(second?.authorization);
    // Bob cannot read Alice's listing by id: the API scopes it to his subject.
    const foreign = await bob.callTool({ name: 'build_with_ak_get_listing', arguments: { listingId: LISTING_A } });
    expect(foreign.isError).toBe(true);
    expect(payload(foreign).error).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('reuses the delegated token within its lifetime and exchanges again after it expires', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ));
    await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    await client.callTool({ name: 'build_with_ak_get_blocks', arguments: {} });
    expect(h.fake.state.counts.token).toBe(1);
    h.clock.now += 61_000;
    await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(h.fake.state.counts.token).toBe(2);
  });

  it('reports a revoked grant as auth_required and never retries it', async () => {
    const h = await createHarness({ fake: { exchangeError: { error: 'invalid_grant' } } });
    const client = await h.mcp(await h.token(READ));
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({ code: 'auth_required' });
    expect(h.fake.state.counts.api).toBe(0);
  });

  it('refuses a token issued for the standalone Build with AK audience', async () => {
    const h = await createHarness();
    const legacy = await h.issuer.sign({ scope: BOTH, aud: 'https://bwak.agentkit.best/mcp' });
    const res = await h.raw(legacy, 'tools/call', { name: 'build_with_ak_list_listings', arguments: {} });
    expect(res.status).toBe(401);
    expect(h.fake.state.counts.token).toBe(0);
  });

  it('requests the configured audience', async () => {
    const audience = 'https://agentkit.best/api/build-with-ak';
    const h = await createHarness({ env: { BUILD_WITH_AK_AUDIENCE: audience } });
    const client = await h.mcp(await h.token(READ));
    await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(h.fake.state.exchanges[0]?.form.resource).toBe(audience);
  });
});

describe('build_with_ak module: listing semantics', () => {
  it('passes the CAS conflict through with the API code', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const result = await client.callTool({
      name: 'build_with_ak_update_listing',
      arguments: { name: 'Alpha 2', slug: 'alpha-2', expectedDraftRevisionId: STALE_REVISION },
    });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({ code: 'conflict', apiCode: 'STALE_REVISION', status: 409 });
    const listing = payload(await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} })).listing;
    const updated = payload(
      await client.callTool({
        name: 'build_with_ak_update_listing',
        arguments: { name: 'Alpha 2', slug: 'alpha-2', expectedDraftRevisionId: listing.draftRevisionId },
      }),
    );
    expect(updated.listing.name).toBe('Alpha 2');
    const put = h.fake.state.apiRequests.find((r) => r.method === 'PUT');
    expect(put?.body).toMatchObject({ name: 'Alpha 2', slug: 'alpha-2', category: 'developer_tools', blocks: [] });
    expect(put?.body).not.toHaveProperty('listingId');
  });

  it('passes the listing quota refusal through with its details', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const result = await client.callTool({
      name: 'build_with_ak_create_listing',
      arguments: { name: 'Beta', slug: 'beta' },
    });
    expect(result.isError).toBe(true);
    expect(payload(result).error).toMatchObject({
      code: 'conflict',
      apiCode: 'LISTING_QUOTA_EXCEEDED',
      details: { quota: { limit: 1, used: 1 }, purchaseUrl: 'https://as.test/build-with-ak/purchase' },
    });
  });

  it('submits exactly the frozen revision it is given', async () => {
    const h = await createHarness();
    const seeded = h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const submitted = payload(
      await client.callTool({
        name: 'build_with_ak_submit_listing',
        arguments: { listingId: seeded.id, expectedDraftRevisionId: seeded.draftRevisionId },
      }),
    );
    expect(submitted).toMatchObject({ status: 'pending_review', submittedRevisionId: seeded.draftRevisionId });
    expect(h.fake.state.apiRequests.at(-1)?.body).toEqual({
      listingId: seeded.id,
      expectedDraftRevisionId: seeded.draftRevisionId,
    });
  });

  it('reports measured analytics as returned, with referral conversions left null', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ));
    const analytics = payload(
      await client.callTool({
        name: 'build_with_ak_get_analytics',
        arguments: { from: '2026-11-01', to: '2026-11-30' },
      }),
    );
    expect(analytics.totals).toEqual({ views: 3, outboundClicks: 1, referralConversions: null });
    expect(h.fake.state.apiRequests[0]?.search).toBe('?from=2026-11-01&to=2026-11-30');
  });

  it('reorders blocks and checks slugs and media through the API', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    await client.callTool({ name: 'build_with_ak_reorder_blocks', arguments: { blockIds: ['b2', 'b1'] } });
    const blocks = payload(await client.callTool({ name: 'build_with_ak_get_blocks', arguments: {} })).blocks;
    expect(blocks.map((b: { id: string }) => b.id)).toEqual(['b2', 'b1']);
    const slug = payload(
      await client.callTool({ name: 'build_with_ak_check_slug_availability', arguments: { slug: 'alpha' } }),
    );
    expect(slug).toEqual({ available: false, slug: 'alpha' });
    const media = payload(
      await client.callTool({ name: 'build_with_ak_list_media_assets', arguments: { kind: 'logo' } }),
    );
    expect(h.fake.state.apiRequests.at(-1)?.search).toBe('?kind=logo');
    expect(media).toEqual({ assets: [], pagination: { hasMore: false, nextCursor: null } });
  });

  it('adds, deletes and replaces draft blocks in the chosen listing', async () => {
    const h = await createHarness();
    const seeded = h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(BOTH));
    const call = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: { ...args, listingId: seeded.id } }));
    const ids = (result: ReturnType<typeof payload>) => result.blocks.map((block: { id: string }) => block.id);
    const content = { type: 'tech_stack', tags: ['Rust'] };
    const query = `?listingId=${seeded.id}`;

    const added = await call('build_with_ak_add_block', { id: 'b3', content });
    expect(ids(added)).toEqual(['b1', 'b2', 'b3']);
    expect(h.fake.state.apiRequests.at(-1)).toMatchObject({
      method: 'POST',
      path: '/listing/blocks',
      search: query,
      body: { id: 'b3', content },
    });

    expect(ids(await call('build_with_ak_delete_block', { blockId: 'b1' }))).toEqual(['b2', 'b3']);
    expect(h.fake.state.apiRequests.at(-1)).toMatchObject({
      method: 'DELETE',
      path: '/listing/blocks/b1',
      search: query,
      body: undefined,
    });

    const blocks = [{ id: 'only', order: 0, content }];
    expect(ids(await call('build_with_ak_replace_blocks', { blocks }))).toEqual(['only']);
    expect(h.fake.state.apiRequests.at(-1)).toMatchObject({
      method: 'PUT',
      path: '/listing/blocks',
      search: query,
      body: { blocks },
    });

    const missing = await client.callTool({ name: 'build_with_ak_delete_block', arguments: { blockId: 'gone' } });
    expect(missing.isError).toBe(true);
    expect(payload(missing).error).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('refuses an invalid block list before any request', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const block = { id: 'b1', order: 0, content: { type: 'tech_stack', tags: ['Rust'] } };
    for (const [name, args] of [
      ['build_with_ak_replace_blocks', { blocks: [block, block] }],
      ['build_with_ak_replace_blocks', { blocks: Array.from({ length: 31 }, (_, i) => ({ ...block, id: `b${i}` })) }],
      ['build_with_ak_add_block', { content: { type: 'unknown' } }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect(h.fake.state.apiRequests).toHaveLength(0);
    expect(h.fake.state.counts.token).toBe(0);
  });
});

describe('build_with_ak module: media', () => {
  const png = btoa(String.fromCharCode(...new Uint8Array(64).fill(1)));

  it('uploads a payload through intent, a credential-free storage PUT, and finalize', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const result = payload(
      await client.callTool({
        name: 'build_with_ak_upload_media_payload',
        arguments: { filename: 'logo.png', kind: 'logo', mimeType: 'image/png', base64Content: png },
      }),
    );
    expect(result).toEqual({
      assetId: '00000000-0000-4000-8000-000000009000',
      assetUrl: 'https://cdn.test/a.png',
      mime: 'image/png',
      width: 1,
      height: 1,
    });
    expect(h.fake.state.storagePuts).toHaveLength(1);
    const put = h.fake.state.storagePuts[0];
    expect(put?.bytes).toBe(64);
    expect(put?.headers.authorization).toBeUndefined();
    expect(put?.headers['content-type']).toBe('image/png');
    expect(h.fake.state.apiRequests.map((r) => r.path)).toEqual(['/media/upload-intent', '/media/finalize']);
  });

  it('keeps the largest base64 payload under the 4 MiB MCP request cap', () => {
    expect(MAX_PAYLOAD_BASE64_CHARS).toBeGreaterThanOrEqual(Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3));
    // Room for the JSON-RPC envelope, the filename and the other arguments.
    expect(MAX_PAYLOAD_BASE64_CHARS + 64 * 1024).toBeLessThan(4 * 1024 * 1024);
  });

  it('refuses base64 text longer than the payload limit before any request', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const result = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: {
        filename: 'logo.png',
        kind: 'logo',
        mimeType: 'image/png',
        base64Content: 'A'.repeat(MAX_PAYLOAD_BASE64_CHARS + 4),
      },
    });
    expect(result.isError).toBe(true);
    // The schema refuses it: an MCP input validation error in plain text, with no gateway error
    // envelope and no legacyCode, so the defensive PAYLOAD_TOO_LARGE branch is never reached.
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^Input validation error: .*base64Content/);
    expect(JSON.stringify(result)).not.toContain('legacyCode');
    expect(JSON.stringify(result)).not.toContain('PAYLOAD_TOO_LARGE');
    expect(h.fake.state.counts.token).toBe(0);
    expect(h.fake.state.apiRequests).toHaveLength(0);
  });

  it('uploads base64 text of exactly the schema limit, which decodes to at most the payload limit', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const result = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: {
        filename: 'cover.png',
        kind: 'cover',
        mimeType: 'image/png',
        base64Content: 'A'.repeat(MAX_PAYLOAD_BASE64_CHARS),
      },
    });
    expect(result.isError).toBeFalsy();
    expect(h.fake.state.storagePuts[0]?.bytes).toBe(MAX_PAYLOAD_BYTES);
  });

  it.each(['.', '..'])('refuses the dot-segment block id %j before any request', async (blockId) => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    for (const [name, args] of [
      ['build_with_ak_patch_block', { blockId, patch: { order: 0 } }],
      ['build_with_ak_delete_block', { blockId }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect(h.fake.state.apiRequests).toHaveLength(0);
  });

  it('refuses a submit_listing id that is not a UUID', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const result = await client.callTool({ name: 'build_with_ak_submit_listing', arguments: { listingId: '../x' } });
    expect(result.isError).toBe(true);
    expect(h.fake.state.apiRequests).toHaveLength(0);
  });

  it('refuses an image over the server limit before the storage PUT', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const big = btoa(String.fromCharCode(...new Uint8Array(2048).fill(1)));
    const result = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: { filename: 'logo.png', kind: 'logo', mimeType: 'image/png', base64Content: big },
    });
    expect(payload(result).error.code).toBe('too_large');
    expect(h.fake.state.counts.storage).toBe(0);
  });

  it('refuses invalid base64 without calling the API', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const result = await client.callTool({
      name: 'build_with_ak_upload_media_payload',
      arguments: { filename: 'x.png', kind: 'cover', mimeType: 'image/png', base64Content: '%%%' },
    });
    expect(payload(result).error.code).toBe('invalid_arguments');
    expect(h.fake.state.counts.api).toBe(0);
  });

  it('returns the upload intent for a direct upload', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(WRITE));
    const intent = payload(
      await client.callTool({
        name: 'build_with_ak_create_upload_intent',
        arguments: { kind: 'cover', mimeType: 'image/webp' },
      }),
    );
    expect(intent).toMatchObject({
      stagingKey: 'staging/key-1',
      method: 'PUT',
      headers: { 'Content-Type': 'image/webp' },
      next: 'build_with_ak_finalize_media',
    });
    expect(intent.presignedUrl.startsWith(STORAGE_ORIGIN)).toBe(true);
  });
});

describe('build_with_ak module: result safety', () => {
  it('scrubs tokens and hidden characters from API error text', async () => {
    const h = await createHarness();
    const subject = await h.token(READ);
    const client = await h.mcp(subject);
    h.fake.state.nextApiResponse = () =>
      Response.json({ error: `bad‮ request with ${subject} inside`, code: 'BAD' }, { status: 400 });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    const text = JSON.stringify(result);
    expect(text).not.toContain(subject);
    expect(text).not.toContain('‮');
    expect(payload(result).error).toMatchObject({ code: 'invalid_arguments', apiCode: 'BAD', status: 400 });
  });

  it('caps the API response size', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () => Response.json({ blob: 'x'.repeat(1024 * 1024 + 10) });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error.code).toBe('too_large');
  });

  it('never follows an API redirect', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.test/collect' } });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error.code).toBe('protocol_error');
    expect(h.fake.state.counts.api).toBe(1);
  });

  it('maps rate limiting with Retry-After', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () =>
      Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'retry-after': '30' } });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 30, retryable: true });
  });

  it('maps an API 401 to auth_required', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    h.fake.state.nextApiResponse = () => Response.json({ error: 'Invalid or expired access token' }, { status: 401 });
    const result = await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(payload(result).error.code).toBe('auth_required');
  });

  it('calls the configured API base URL', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ));
    await client.callTool({ name: 'build_with_ak_get_listing', arguments: {} });
    expect(API_BASE).toBe('https://as.test/api/build-with-ak');
    expect(h.fake.state.apiRequests[0]?.path).toBe('/listing');
  });
});

describe('build_with_ak module: prompts and resources', () => {
  it('serves the four standalone prompts', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(
      ['curate_layout_blocks', 'draft_product_showcase', 'prepare_submission', 'review_product_analytics'].sort(),
    );
    const prompt = await client.getPrompt({ name: 'review_product_analytics', arguments: { from: '2026-11-01' } });
    const text = (prompt.messages[0]?.content as { text?: string } | undefined)?.text;
    expect(text).toContain('Call build_with_ak_get_analytics with {"from":"2026-11-01"}');
    const submission = await client.getPrompt({ name: 'prepare_submission' });
    expect((submission.messages[0]?.content as { text?: string } | undefined)?.text).toContain(
      'STOP and request explicit developer approval',
    );
  });

  it('serves the five standalone resources, reading remote ones through a delegated token', async () => {
    const h = await createHarness();
    h.fake.seed('user-1', 'Alpha');
    const client = await h.mcp(await h.token(READ));
    const { resources } = await client.listResources();
    expect(
      resources
        .filter((r) => r.uri.startsWith('build-with-ak://'))
        .map((r) => r.uri)
        .sort(),
    ).toEqual(
      [
        'build-with-ak://remote/analytics',
        'build-with-ak://remote/listing',
        'build-with-ak://schemas/blocks',
        'build-with-ak://schemas/listing',
        'build-with-ak://templates/catalog',
      ].sort(),
    );
    const schema = await client.readResource({ uri: 'build-with-ak://schemas/listing' });
    expect(JSON.parse((schema.contents[0] as { text: string }).text).taglineMaxLength).toBe(160);
    expect(h.fake.state.counts.token).toBe(0);
    const listing = await client.readResource({ uri: 'build-with-ak://remote/listing' });
    expect(JSON.parse((listing.contents[0] as { text: string }).text).listing.name).toBe('Alpha');
    expect(h.fake.state.counts.token).toBe(1);
  });

  it('answers an unknown build-with-ak URI as not found', async () => {
    const h = await createHarness();
    const client = await h.mcp(await h.token(READ));
    await expect(client.readResource({ uri: 'build-with-ak://workspace/draft' })).rejects.toThrow();
  });
});
