import { ISSUER } from '../helpers.js';

/**
 * A fake AgentKit authorization server (RFC 8414 metadata and the RFC 8693 token endpoint) and a
 * fake Build with AK REST API, behind one `fetch`. Delegated tokens are opaque strings bound to the
 * subject, scopes and audience they were issued for; the API checks the route scope and serves
 * each subject only its own listings, like the real API. Synthetic data only.
 */

export const CLIENT_ID = 'agentkit-mcp-gateway';
export const CLIENT_SECRET = 'test-gateway-secret-0123456789abcdef';
export const API_BASE = `${ISSUER}/api/build-with-ak`;
export const AUDIENCE = API_BASE;
export const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
export const STORAGE_ORIGIN = 'https://storage.test';

const READ = 'build-with-ak:read';
const WRITE = 'build-with-ak:write';

export interface ExchangeRecord {
  form: Record<string, string>;
}

interface Delegated {
  subject: string;
  scopes: string[];
  audience: string;
}

interface Listing {
  id: string;
  owner: string;
  name: string;
  slug: string;
  status: string;
  draftRevisionId: string;
  submittedRevisionId?: string;
  blocks: { id: string; order: number; content: Record<string, unknown> }[];
}

export interface FakeOptions {
  /** OAuth error the token endpoint answers with instead of a token (status 400 unless set). */
  exchangeError?: { error: string; status?: number } | undefined;
  /** Override fields of a successful exchange response. */
  exchangeResponse?: Record<string, unknown> | undefined;
  /** Override the metadata document. */
  metadata?: Record<string, unknown> | undefined;
  /** Delegated token lifetime in seconds. */
  expiresIn?: number;
  /** Status the storage answers a presigned PUT with (200 unless set). */
  storageStatus?: number;
}

/** The unverified claims of a JWT (the fake trusts the gateway's verified subject token). */
function jwtClaims(token: string): { sub?: string } {
  const part = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
  } catch {
    return {};
  }
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function createFakeBuildWithAk(options: FakeOptions = {}) {
  const state = {
    options,
    counts: { metadata: 0, token: 0, api: 0, storage: 0 },
    exchanges: [] as ExchangeRecord[],
    apiRequests: [] as { method: string; path: string; search: string; authorization: string | null; body: unknown }[],
    storagePuts: [] as { headers: Record<string, string>; bytes: number }[],
    /** Finalized assets the media listing serves, newest first. */
    mediaAssets: [] as { id: string; owner: string; kind: string; finalizedAt: string }[],
    /** Next API response override, consumed once. */
    nextApiResponse: undefined as (() => Response) | undefined,
  };
  const delegated = new Map<string, Delegated>();
  const listings: Listing[] = [];
  let sequence = 0;
  let tokenSequence = 0;

  function seed(owner: string, name: string): Listing {
    sequence += 1;
    const listing: Listing = {
      id: uuid(sequence),
      owner,
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      status: 'draft',
      draftRevisionId: uuid(1000 + sequence),
      blocks: [
        { id: 'b1', order: 0, content: { type: 'hero_banner', title: name, tagline: 'Synthetic', badges: [] } },
        { id: 'b2', order: 1, content: { type: 'tech_stack', tags: ['TypeScript'] } },
      ],
    };
    listings.push(listing);
    return listing;
  }

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    Response.json(body, { status, headers });

  async function token(request: Request): Promise<Response> {
    state.counts.token += 1;
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    state.exchanges.push({ form });
    if (state.options.exchangeError) {
      return json({ error: state.options.exchangeError.error }, state.options.exchangeError.status ?? 400);
    }
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) {
      return json({ error: 'invalid_client' }, 401);
    }
    const subject = jwtClaims(form.subject_token ?? '');
    tokenSequence += 1;
    const accessToken = `dlg-${tokenSequence}-${'x'.repeat(24)}`;
    const scopes = (form.scope ?? '').split(' ').filter(Boolean);
    delegated.set(accessToken, { subject: subject.sub ?? '', scopes, audience: form.resource ?? '' });
    return json({
      access_token: accessToken,
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: state.options.expiresIn ?? 60,
      scope: scopes.join(' '),
      ...state.options.exchangeResponse,
    });
  }

  function owned(subject: string, listingId: string | null): Listing | undefined {
    const mine = listings.filter((listing) => listing.owner === subject);
    return listingId ? mine.find((listing) => listing.id === listingId) : mine[0];
  }

  async function api(request: Request, url: URL): Promise<Response> {
    state.counts.api += 1;
    const path = url.pathname.slice(new URL(API_BASE).pathname.length);
    const text = request.method === 'GET' ? '' : await request.text();
    const body = text ? JSON.parse(text) : undefined;
    const authorization = request.headers.get('authorization');
    state.apiRequests.push({ method: request.method, path, search: url.search, authorization, body });
    if (state.nextApiResponse) {
      const next = state.nextApiResponse;
      state.nextApiResponse = undefined;
      return next();
    }
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    const grant = bearer ? delegated.get(bearer) : undefined;
    if (!grant || grant.audience !== AUDIENCE) return json({ error: 'Invalid or expired access token' }, 401);
    const required = request.method === 'GET' ? READ : WRITE;
    if (!grant.scopes.includes(required)) {
      return json({ error: 'Additional Build with AK permission is required', code: 'insufficient_scope' }, 403);
    }
    const subject = grant.subject;
    // Submit names its listing in the body, every other listing route in the query, as the API does.
    const listingId =
      request.method === 'POST' && path === '/listing/submit'
        ? String(body?.listingId ?? '')
        : url.searchParams.get('listingId');
    const route = `${request.method} ${path}`;
    if (route === 'GET /listings') {
      const mine = listings.filter((listing) => listing.owner === subject);
      return json({
        listings: mine.map(({ id, name, slug, status }) => ({ id, name, slug, status })),
        total: mine.length,
        limit: Number(url.searchParams.get('limit') ?? 20),
        offset: Number(url.searchParams.get('offset') ?? 0),
        quota: { limit: 1, used: mine.length, remaining: Math.max(0, 1 - mine.length) },
        purchaseUrl: 'https://as.test/build-with-ak/purchase',
      });
    }
    if (route === 'POST /listing') {
      if (listings.some((listing) => listing.owner === subject)) {
        return json(
          {
            error: 'Listing quota exceeded',
            code: 'LISTING_QUOTA_EXCEEDED',
            details: { quota: { limit: 1, used: 1 }, purchaseUrl: 'https://as.test/build-with-ak/purchase' },
          },
          409,
        );
      }
      const listing = seed(subject, String(body.name));
      return json({ listing: { id: listing.id, name: listing.name, status: listing.status } }, 201);
    }
    if (route === 'GET /slug-availability') {
      const slug = url.searchParams.get('slug') ?? '';
      return json({ available: !listings.some((listing) => listing.slug === slug), slug });
    }
    if (route === 'GET /media') {
      // Like the API (app/api/build-with-ak/media/route.ts): newest first, `limit` (default 50) per
      // page, and `{ assets, pagination: { hasMore, nextCursor } }` where `nextCursor` is the last
      // item's finalizedAt while more remain, otherwise null.
      const kind = url.searchParams.get('kind');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const cursor = url.searchParams.get('cursor');
      const mine = state.mediaAssets
        .filter((asset) => asset.owner === subject && (!kind || asset.kind === kind))
        .filter((asset) => !cursor || asset.finalizedAt < cursor);
      const page = mine.slice(0, limit);
      const hasMore = mine.length > limit;
      const nextCursor = hasMore ? (page.at(-1)?.finalizedAt ?? null) : null;
      return json({ assets: page.map(({ owner: _owner, ...asset }) => asset), pagination: { hasMore, nextCursor } });
    }
    if (route === 'POST /media/upload-intent') {
      return json({
        intentId: 'intent-1',
        presignedUrl: `${STORAGE_ORIGIN}/staging/key-1?X-Amz-Signature=presigned-signature-value`,
        stagingKey: 'staging/key-1',
        maxByteSize: body.kind === 'logo' ? 1024 : 5 * 1024 * 1024,
        expiresIn: 600,
      });
    }
    if (route === 'POST /media/finalize') {
      return json({
        success: true,
        assetId: uuid(9000),
        assetUrl: 'https://cdn.test/a.png',
        mime: 'image/png',
        width: 1,
        height: 1,
      });
    }
    const listing = owned(subject, listingId);
    if (!listing) return json({ error: 'Listing not found', code: 'NOT_FOUND' }, 404);
    if (route === 'GET /listing') {
      const { owner: _owner, blocks: _blocks, ...view } = listing;
      return json({ listing: view });
    }
    if (route === 'PUT /listing') {
      if (body.expectedDraftRevisionId && body.expectedDraftRevisionId !== listing.draftRevisionId) {
        return json({ error: 'The draft changed since you read it', code: 'STALE_REVISION' }, 409);
      }
      sequence += 1;
      listing.name = String(body.name);
      listing.draftRevisionId = uuid(2000 + sequence);
      return json({ listing: { id: listing.id, name: listing.name, draftRevisionId: listing.draftRevisionId } });
    }
    if (route === 'POST /listing/submit') {
      if (body.expectedDraftRevisionId && body.expectedDraftRevisionId !== listing.draftRevisionId) {
        return json({ error: 'The draft changed since you read it', code: 'STALE_REVISION' }, 409);
      }
      // Like the API's moderation state machine: a listing already in review cannot be submitted again.
      if (listing.status === 'pending_review') {
        return json({ error: 'Illegal state transition: pending_review -> pending_review' }, 400);
      }
      listing.status = 'pending_review';
      listing.submittedRevisionId = listing.draftRevisionId;
      return json({
        success: true,
        listingId: listing.id,
        status: listing.status,
        submittedRevisionId: listing.submittedRevisionId,
      });
    }
    if (route === 'GET /listing/blocks') return json({ blocks: listing.blocks });
    if (route === 'POST /listing/blocks/reorder') {
      const order: string[] = body.blockIds;
      listing.blocks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      listing.blocks.forEach((block, index) => {
        block.order = index;
      });
      return json({ success: true });
    }
    if (route === 'PUT /listing/blocks') {
      listing.blocks = body.blocks;
      return json({ success: true, blocks: listing.blocks });
    }
    if (route === 'POST /listing/blocks') {
      sequence += 1;
      // Like the API: a new block goes to the end, and the positions are renumbered.
      const block = { id: body.id ?? `block-${sequence}`, order: listing.blocks.length, content: body.content };
      listing.blocks.push(block);
      return json({ success: true, block, blocks: listing.blocks });
    }
    const blockMatch = /^\/listing\/blocks\/([^/]+)$/.exec(path);
    if (blockMatch && request.method === 'DELETE') {
      const index = listing.blocks.findIndex((candidate) => candidate.id === decodeURIComponent(blockMatch[1] ?? ''));
      if (index < 0) return json({ error: 'Block not found', code: 'NOT_FOUND' }, 404);
      listing.blocks.splice(index, 1);
      listing.blocks.forEach((block, position) => {
        block.order = position;
      });
      return json({ success: true, message: 'Block deleted', blocks: listing.blocks });
    }
    if (blockMatch && request.method === 'PATCH') {
      const block = listing.blocks.find((candidate) => candidate.id === decodeURIComponent(blockMatch[1] ?? ''));
      if (!block) return json({ error: 'Block not found', code: 'NOT_FOUND' }, 404);
      if (body.content) block.content = body.content;
      if (body.order !== undefined) block.order = body.order;
      return json({ block });
    }
    if (route === 'GET /listing/analytics') {
      return json({
        listing: { id: listing.id, slug: listing.slug },
        period: {
          from: url.searchParams.get('from') ?? '2026-11-05',
          to: url.searchParams.get('to') ?? '2026-12-04',
          timezone: 'UTC',
        },
        source: 'first_party_postgresql',
        generatedAt: '2026-12-04T00:00:00.000Z',
        totals: { views: 3, outboundClicks: 1, referralConversions: null },
        daily: [],
      });
    }
    return json({ error: 'not found' }, 404);
  }

  async function storage(request: Request): Promise<Response> {
    state.counts.storage += 1;
    const bytes = (await request.arrayBuffer()).byteLength;
    state.storagePuts.push({ headers: Object.fromEntries(request.headers), bytes });
    return new Response(null, { status: request.method === 'PUT' ? (state.options.storageStatus ?? 200) : 405 });
  }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === `${ISSUER}/.well-known/oauth-authorization-server`) {
      state.counts.metadata += 1;
      return json({
        issuer: ISSUER,
        token_endpoint: TOKEN_ENDPOINT,
        grant_types_supported: ['authorization_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
        ...state.options.metadata,
      });
    }
    if (url.href === TOKEN_ENDPOINT && request.method === 'POST') return token(request);
    if (url.href.startsWith(`${API_BASE}/`)) return api(request, url);
    if (url.origin === STORAGE_ORIGIN) return storage(request);
    return json({ error: 'unexpected host' }, 599);
  };

  /** Revoke every delegated token issued for `subject`, as revoking the grant behind them does. */
  function revoke(subject: string): void {
    for (const [token, grant] of delegated) if (grant.subject === subject) delegated.delete(token);
  }

  return { fetch: fetchImpl as typeof fetch, state, seed, listings, delegated, revoke };
}
