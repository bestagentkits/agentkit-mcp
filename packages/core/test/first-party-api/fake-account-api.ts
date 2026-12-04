import { ISSUER } from '../helpers.js';

/**
 * A fake AgentKit authorization server (RFC 8414 metadata and the RFC 8693 token endpoint) and a
 * fake Account and Contributor API, behind one `fetch`, built from the API's OpenAPI contract:
 * routes check their `x-required-scope` (and `x-also-required-scopes`), money and revenue fields
 * appear only with `account:financial:read`, mutations need an `Idempotency-Key` (replayed with
 * `Idempotent-Replayed: true`, refused for another body), destructive operations take a preview and
 * a confirmation token bound to the caller, target and target state, and each subject sees only its
 * own resources (another's read as 404). Like the real API, the caller of a delegated token is its
 * OAuth grant, not the user: idempotency records are keyed by grant, operation and key, and a
 * confirmation token is bound to the grant and the operation, so two connected apps of one user
 * share neither. Synthetic data only; no business logic of the real API.
 */

export const CLIENT_ID = 'agentkit-mcp-gateway';
export const CLIENT_SECRET = 'test-gateway-secret-0123456789abcdef';
export const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
export const ACCOUNT_BASE = `${ISSUER}/api/v1/account`;
export const CONTRIBUTOR_BASE = `${ISSUER}/api/v1/contributor`;
export const ACCOUNT_AUDIENCE = `${ISSUER}/api/account`;
export const CONTRIBUTOR_AUDIENCE = `${ISSUER}/api/contributor`;
const FINANCIAL = 'account:financial:read';
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

interface Grant {
  subject: string;
  /** The OAuth grant the subject token was issued under: the API's caller for a delegated token. */
  grantId: string;
  scopes: string[];
  audience: string;
  token: string;
}

export interface ApiRecord {
  method: string;
  api: 'account' | 'contributor';
  path: string;
  search: string;
  authorization: string | null;
  idempotencyKey: string | null;
  contentType: string | null;
  body: unknown;
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const money = (value: number) => ({ value, currency: 'USD', unit: 'minor' });
const handoff = (action: string, path: string) => ({
  kind: 'website',
  url: `https://site.test${path}`,
  requiresHumanApproval: true,
  action,
});
const page = <T>(items: T[], url: URL) => {
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
    hasMore: offset + limit < items.length,
  };
};

/** Synthetic per-tenant ids: each subject's numbers live in its own range. */
export function idsFor(subject: string) {
  const base = subject === 'user-1' ? 100 : 200;
  return {
    order: uuid(base + 1),
    team: uuid(base + 2),
    member: uuid(base + 3),
    device: uuid(base + 4),
    session: uuid(base + 5),
    grant: uuid(base + 6),
    publication: uuid(base + 7),
    upgrade: uuid(base + 8),
  };
}

interface Tenant {
  subject: string;
  revoked: Set<string>;
  teamName: string;
  teams: number;
  publicationStatus: string;
}

function jwtClaims(token: string): { sub?: string; grant_id?: string } {
  const part = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
  } catch {
    return {};
  }
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

interface RouteContext {
  tenant: Tenant;
  financial: boolean;
  url: URL;
  body: Record<string, unknown>;
  params: string[];
}

interface Route {
  method: 'GET' | 'POST' | 'PATCH';
  api: 'account' | 'contributor';
  pattern: RegExp;
  scope: string;
  alsoRequires?: string[];
  mutation?: 'idempotent' | 'destructive' | 'request-id';
  /** Destructive: the target key and its state fingerprint, or null when the target is not this caller's. */
  target?: (ctx: RouteContext) => { key: string; state: string; impact: Record<string, unknown> } | null;
  handle(ctx: RouteContext): Reply;
}

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const err = (status: number, code: string, error: string, details: Record<string, unknown> = {}): Reply => ({
  status,
  body: { ...details, code, error },
});
const notFound = () => err(404, 'not_found', 'Not found for this account');

export function createFakeAccountApi() {
  const state = {
    counts: { metadata: 0, token: 0, api: 0 },
    exchanges: [] as { form: Record<string, string> }[],
    apiRequests: [] as ApiRecord[],
    /** Next API response override, consumed once. */
    nextApiResponse: undefined as (() => Response) | undefined,
    /** Whether the contributor pilot is on. */
    pilot: true,
    /** Executed mutations, by operation (replays and previews excluded). */
    executed: [] as string[],
    /**
     * What the next mutation that commits answers instead of its reply, consumed once: `hang` waits
     * until the caller gives up (a timeout after the commit), a function replaces the response.
     */
    afterCommit: undefined as 'hang' | (() => Response) | undefined,
  };
  const grants = new Map<string, Grant>();
  const tenants = new Map<string, Tenant>();
  /** Idempotency ledger: grant, operation and key -> request fingerprint and stored reply. */
  const ledger = new Map<string, { fingerprint: string; reply: Reply }>();
  const quotes = new Map<string, unknown>();
  let tokenSequence = 0;

  const tenant = (subject: string): Tenant => {
    let found = tenants.get(subject);
    if (!found) {
      found = { subject, revoked: new Set(), teamName: 'Team One', teams: 1, publicationStatus: 'submitted' };
      tenants.set(subject, found);
    }
    return found;
  };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

  async function token(request: Request): Promise<Response> {
    state.counts.token += 1;
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    state.exchanges.push({ form });
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET)
      return json({ error: 'invalid_client' }, 401);
    tokenSequence += 1;
    const accessToken = `dlg-${tokenSequence}-${'y'.repeat(24)}`;
    const scopes = (form.scope ?? '').split(' ').filter(Boolean);
    const claims = jwtClaims(form.subject_token ?? '');
    const subject = claims.sub ?? '';
    const grantId = claims.grant_id ?? '';
    grants.set(accessToken, { subject, grantId, scopes, audience: form.resource ?? '', token: accessToken });
    return json({
      access_token: accessToken,
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: 60,
      scope: scopes.join(' '),
    });
  }

  const pilotGate = (): Reply | null =>
    state.pilot ? null : err(404, 'feature_disabled', 'The contributor pilot is not available on this deployment');

  const routes: Route[] = [
    {
      method: 'GET',
      api: 'account',
      pattern: /^$/,
      scope: 'account:read',
      handle: ({ tenant: t }) =>
        ok({
          account: {
            id: uuid(t.subject === 'user-1' ? 1 : 2),
            name: t.subject,
            email: `${t.subject}@example.test`,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          entitlements: ['engineer'],
          summary: { orders: 1, teamsOwned: t.teams, teamsMemberOf: 0 },
          website: handoff('open_dashboard', '/account/dashboard'),
        }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/entitlements$/,
      scope: 'account:read',
      handle: () => ok({ kits: ['engineer'] }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/orders$/,
      scope: 'account:read',
      handle: ({ tenant: t, financial, url }) => ok(page([order(t, financial)], url)),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/orders\/([^/]+)$/,
      scope: 'account:read',
      handle: ({ tenant: t, financial, params }) =>
        params[0] === idsFor(t.subject).order ? ok(order(t, financial)) : notFound(),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/updates$/,
      scope: 'account:read',
      handle: ({ url }) =>
        ok({
          runtime: url.searchParams.get('runtime') ?? 'claude-code',
          channel: url.searchParams.get('channel') ?? 'stable',
          kits: [],
          renewal: { prices: [money(4900)], checkout: handoff('renew', '/account/updates') },
        }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/referrals$/,
      scope: 'account:read',
      handle: ({ financial }) =>
        ok({
          eligible: true,
          reason: null,
          referral: {
            code: 'SYNTH',
            url: 'https://site.test/r/SYNTH',
            clicks: 3,
            conversions: 1,
            tier: {
              program: 'referral',
              isPartner: false,
              progressPercent: 10,
              ...(financial ? { revenue: money(1000), revenueToNextTier: money(9000) } : {}),
            },
            ...(financial ? { earnings: { total: money(300) } } : {}),
          },
          website: handoff('open_referrals', '/account/dashboard'),
        }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/licenses$/,
      scope: 'account:licenses:read',
      handle: ({ url, tenant: t }) =>
        ok({
          ...page(
            [
              {
                kind: 'app',
                id: uuid(900),
                productType: 'app',
                productName: 'AgentKit App',
                keyPreview: 'AKAPP-****-7Q2X',
                deviceLimit: 3,
                activeDeviceCount: t.revoked.has('device') ? 0 : 1,
                isActive: true,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            url,
          ),
          manage: handoff('manage_license', '/account/licenses'),
        }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/downloads$/,
      scope: 'account:licenses:read',
      handle: ({ url }) => ok({ ...page([], url), download: handoff('download', '/account/licenses') }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/upgrades$/,
      scope: FINANCIAL,
      handle: ({ url }) => ok(page([], url)),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/upgrades\/eligible$/,
      scope: FINANCIAL,
      handle: ({ url }) => ok(page([], url)),
    },
    {
      method: 'POST',
      api: 'account',
      pattern: /^\/upgrades\/quotes$/,
      scope: 'account:upgrades:write',
      alsoRequires: [FINANCIAL],
      mutation: 'request-id',
      handle: ({ tenant: t, body }) => {
        if (body.sourceOrderId !== idsFor(t.subject).order) return notFound();
        const key = `${t.subject}:${String(body.requestId)}`;
        const existing = quotes.get(key);
        if (existing) return ok({ upgrade: existing, replayed: true });
        const upgrade = {
          id: idsFor(t.subject).upgrade,
          status: 'quoted',
          expiresAt: '2026-12-05T00:00:00.000Z',
          price: money(2500),
          website: { ...handoff('checkout_upgrade', '/account/upgrades'), expiresAt: '2026-12-05T00:00:00.000Z' },
        };
        quotes.set(key, upgrade);
        state.executed.push('upgrades.quote');
        return ok({ upgrade, replayed: false }, 201);
      },
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/upgrades\/([^/]+)$/,
      scope: FINANCIAL,
      handle: () => notFound(),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/commissions$/,
      scope: FINANCIAL,
      handle: ({ url }) =>
        ok(
          page(
            [
              {
                id: 'c1',
                status: 'pending',
                amount: money(150),
                createdAt: '2026-11-01T00:00:00.000Z',
                approvedAt: null,
                paidAt: null,
                order: { displayId: 'ORD-1', productType: 'kit', status: 'completed' },
              },
            ],
            url,
          ),
        ),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/payouts$/,
      scope: FINANCIAL,
      handle: ({ url }) =>
        ok({
          balance: { withdrawable: money(0), inPayout: money(0), available: money(0) },
          eligibility: {
            eligible: false,
            reason: 'below_minimum',
            minimum: money(5000),
            request: handoff('request_payout', '/account/payouts'),
          },
          history: page([], url),
        }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/loyalty$/,
      scope: FINANCIAL,
      handle: () => ok({ eligible: false, reason: 'no_offer', offers: [] }),
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/teams$/,
      scope: 'account:teams:read',
      handle: ({ tenant: t, url }) => ok(page([team(t)], url)),
    },
    {
      method: 'POST',
      api: 'account',
      pattern: /^\/teams$/,
      scope: 'account:teams:manage',
      mutation: 'idempotent',
      handle: ({ tenant: t, body }) => {
        t.teams += 1;
        state.executed.push('teams.create');
        return ok({ team: { ...team(t), id: uuid(5000 + t.teams), name: body.name } }, 201);
      },
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/teams\/([^/]+)$/,
      scope: 'account:teams:read',
      handle: ({ tenant: t, params }) =>
        params[0] === idsFor(t.subject).team ? ok({ ...team(t), capacity: { seats: 5 }, memberCount: 1 }) : notFound(),
    },
    {
      method: 'PATCH',
      api: 'account',
      pattern: /^\/teams\/([^/]+)$/,
      scope: 'account:teams:manage',
      mutation: 'idempotent',
      handle: ({ tenant: t, params, body }) => {
        if (params[0] !== idsFor(t.subject).team) return notFound();
        t.teamName = String(body.name);
        state.executed.push('teams.rename');
        return ok({ team: team(t) });
      },
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/teams\/([^/]+)\/members$/,
      scope: 'account:teams:read',
      handle: ({ tenant: t, params, url }) =>
        params[0] === idsFor(t.subject).team
          ? ok(
              page(
                t.revoked.has('member')
                  ? []
                  : [
                      {
                        id: idsFor(t.subject).member,
                        email: 'seat@example.test',
                        lifecycle: { state: 'active' },
                        products: { engineer: true, marketing: false },
                        delivery: { engineer: 'sent', marketing: null },
                      },
                    ],
                url,
              ),
            )
          : notFound(),
    },
    {
      method: 'POST',
      api: 'account',
      pattern: /^\/teams\/([^/]+)\/members$/,
      scope: 'account:teams:manage',
      mutation: 'idempotent',
      handle: ({ tenant: t, params, body }) => {
        if (params[0] !== idsFor(t.subject).team) return notFound();
        if (!body.hasEngineerAccess && !body.hasMarketingAccess) {
          return err(400, 'invalid_request', 'At least one product access must be true', {
            issues: [{ path: 'hasEngineerAccess', message: 'Required' }],
          });
        }
        state.executed.push('teams.invite');
        return ok({ memberId: uuid(7000), idempotent: false, delivery: 'sent', next: null }, 201);
      },
    },
    {
      method: 'POST',
      api: 'account',
      pattern: /^\/teams\/([^/]+)\/members\/([^/]+)\/remove$/,
      scope: 'account:teams:manage',
      mutation: 'destructive',
      target: ({ tenant: t, params }) =>
        params[0] === idsFor(t.subject).team && params[1] === idsFor(t.subject).member && !t.revoked.has('member')
          ? { key: `member:${params[1]}`, state: 'active', impact: { effect: 'removes the seat', reversible: false } }
          : null,
      handle: ({ tenant: t, params }) => {
        t.revoked.add('member');
        state.executed.push('teams.remove');
        return ok({ status: 'removed', memberId: params[1], idempotent: false });
      },
    },
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/security$/,
      scope: 'account:security:read',
      handle: ({ tenant: t }) =>
        ok({
          devices: t.revoked.has('device') ? 0 : 1,
          cliSessions: 1,
          apiKeys: { total: 1, active: 1 },
          connectedApps: 1,
          manage: handoff('manage_security', '/account/devices'),
        }),
    },
    ...(['device', 'session', 'grant'] as const).flatMap((kind): Route[] => {
      const segment = { device: 'devices', session: 'cli-sessions', grant: 'connected-apps' }[kind];
      const target = { device: 'device', session: 'cli_session', grant: 'connected_app' }[kind];
      return [
        {
          method: 'GET',
          api: 'account',
          pattern: new RegExp(`^/security/${segment}$`),
          scope: 'account:security:read',
          handle: ({ tenant: t, url }) =>
            ok(
              page(
                t.revoked.has(kind) ? [] : [{ id: idsFor(t.subject)[kind], createdAt: '2026-01-01T00:00:00.000Z' }],
                url,
              ),
            ),
        },
        {
          method: 'POST',
          api: 'account',
          pattern: new RegExp(`^/security/${segment}/([^/]+)/revoke$`),
          scope: 'account:security:manage',
          mutation: 'destructive',
          target: ({ tenant: t, params }) =>
            params[0] === idsFor(t.subject)[kind] && !t.revoked.has(kind)
              ? {
                  key: `${kind}:${params[0]}`,
                  state: 'live',
                  impact: { effect: `signs the ${target} out`, reversible: false, revokesThisConnection: false },
                }
              : null,
          handle: ({ tenant: t, params }) => {
            t.revoked.add(kind);
            state.executed.push(`revoke.${kind}`);
            return ok({ status: 'revoked', target, id: params[0] });
          },
        },
      ];
    }),
    {
      method: 'GET',
      api: 'account',
      pattern: /^\/security\/api-keys$/,
      scope: 'account:security:read',
      handle: ({ url }) =>
        ok({
          ...page(
            [
              {
                id: 'k1',
                name: 'CI',
                preview: 'ak_live…9f2c',
                isActive: true,
                vaultAccess: false,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            url,
          ),
          manage: handoff('manage_api_keys', '/account/api-keys'),
        }),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^$/,
      scope: 'contributor:read',
      handle: ({ financial }) =>
        ok({
          eligibility: { eligible: true },
          application: null,
          membership: { status: 'active' },
          tier: { program: 'contributor', current: 'bronze', effectiveAt: null },
          currentPeriod: { period: '2026-12', points: 4 },
          githubAccess: { verified: true },
          discord: { linked: false },
          benefits: { earned: false, ...(financial ? { commissionRatePercent: 5 } : {}) },
          agreement: { currentVersion: '2026-01' },
          pilot: { enabled: state.pilot },
          website: handoff('open_contributor', '/account/contributor'),
        }),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/eligibility$/,
      scope: 'contributor:read',
      handle: () => ok({ eligible: true }),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/application$/,
      scope: 'contributor:read',
      handle: () =>
        ok({
          application: null,
          eligibility: { eligible: true },
          agreement: { currentVersion: '2026-01' },
          apply: handoff('apply', '/account/contributor'),
        }),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/policy$/,
      scope: 'contributor:read',
      handle: () =>
        ok({
          period: '2026-12',
          scoring: { version: 3, source: 'stored' },
          tiers: [{ tier: 'bronze', minPoints: 10, source: 'stored' }],
          agreement: { currentVersion: '2026-01' },
        }),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/contributions$/,
      scope: 'contributor:read',
      handle: ({ url }) =>
        ok(
          page(
            [
              {
                id: uuid(800),
                type: 'code',
                status: 'pending',
                basePoints: 3,
                points: null,
                period: '2026-12',
                occurredAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            url,
          ),
        ),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/periods$/,
      scope: 'contributor:read',
      handle: ({ financial, url }) =>
        ok(
          page(
            [
              {
                period: '2026-11',
                points: 12,
                finalized: true,
                ...(financial ? { eligibleRevenue: money(10000) } : {}),
              },
            ],
            url,
          ),
        ),
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/missions$/,
      scope: 'contributor:read',
      handle: ({ url }) => pilotGate() ?? ok(page([], url)),
    },
    {
      method: 'POST',
      api: 'contributor',
      pattern: /^\/missions$/,
      scope: 'contributor:write',
      mutation: 'idempotent',
      handle: ({ body }) => {
        const gate = pilotGate();
        if (gate) return gate;
        state.executed.push('missions.propose');
        return ok(
          {
            mission: {
              id: uuid(600),
              ...body,
              source: 'member',
              status: 'proposed',
              createdAt: '2026-12-04T00:00:00.000Z',
            },
          },
          201,
        );
      },
    },
    {
      method: 'GET',
      api: 'contributor',
      pattern: /^\/publications$/,
      scope: 'contributor:read',
      handle: ({ tenant: t, url }) => pilotGate() ?? ok(page([publication(t)], url)),
    },
    {
      method: 'POST',
      api: 'contributor',
      pattern: /^\/publications$/,
      scope: 'contributor:write',
      mutation: 'idempotent',
      handle: ({ tenant: t, body }) => {
        const gate = pilotGate();
        if (gate) return gate;
        state.executed.push('publications.submit');
        return ok({ publication: { ...publication(t), title: body.title, channel: body.channel } }, 201);
      },
    },
    {
      method: 'POST',
      api: 'contributor',
      pattern: /^\/publications\/([^/]+)\/withdraw$/,
      scope: 'contributor:write',
      mutation: 'destructive',
      target: ({ tenant: t, params }) =>
        params[0] === idsFor(t.subject).publication
          ? {
              key: `publication:${params[0]}`,
              state: t.publicationStatus,
              impact: { effect: 'withdraws the submission', reversible: false },
            }
          : null,
      handle: ({ tenant: t }) => {
        if (t.publicationStatus !== 'submitted')
          return err(409, 'conflict', 'Only a submission awaiting review can be withdrawn');
        t.publicationStatus = 'withdrawn';
        state.executed.push('publications.withdraw');
        return ok({ publication: publication(t) });
      },
    },
  ];

  function order(t: Tenant, financial: boolean) {
    return {
      id: idsFor(t.subject).order,
      productType: 'engineer',
      productName: 'Engineer Kit',
      status: 'completed',
      paymentProvider: 'polar',
      createdAt: '2026-11-01T00:00:00.000Z',
      ...(financial ? { amount: money(9900) } : {}),
      refund: {
        eligible: true,
        reason: null,
        daysRemaining: 3,
        latestRequest: null,
        request: handoff('request_refund', '/account/orders'),
      },
    };
  }

  function team(t: Tenant) {
    return {
      id: idsFor(t.subject).team,
      name: t.teamName,
      role: 'owner',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  function publication(t: Tenant) {
    return {
      id: idsFor(t.subject).publication,
      title: 'Synthetic post',
      channel: 'blog',
      status: t.publicationStatus,
      hasArticleBody: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
  }

  /** A confirmation token bound to the grant, the operation, the target and its state, as the real API binds it. */
  const confirmation = (grant: Grant, operation: string, key: string, targetState: string) =>
    `cfm.${grant.grantId}.${operation}.${key}.${targetState}`;

  function send(reply: Reply): Response {
    return json(reply.body, reply.status, reply.headers ?? {});
  }

  /** The reply of a mutation that has just committed, unless `afterCommit` replaces it. */
  async function committed(reply: Reply, signal: AbortSignal): Promise<Response> {
    const after = reply.status < 300 ? state.afterCommit : undefined;
    state.afterCommit = undefined;
    if (after === undefined) return send(reply);
    if (after !== 'hang') return after();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    throw new DOMException('The caller gave up', 'AbortError');
  }

  async function api(
    request: Request,
    url: URL,
    which: 'account' | 'contributor',
    signal: AbortSignal,
  ): Promise<Response> {
    state.counts.api += 1;
    const base = which === 'account' ? ACCOUNT_BASE : CONTRIBUTOR_BASE;
    const path = url.pathname.slice(new URL(base).pathname.length);
    const text = request.method === 'GET' ? '' : await request.text();
    const authorization = request.headers.get('authorization');
    const idempotencyKey = request.headers.get('idempotency-key');
    const contentType = request.headers.get('content-type');
    let body: Record<string, unknown> = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return send(err(400, 'invalid_request', 'The body is not valid JSON'));
    }
    state.apiRequests.push({
      method: request.method,
      api: which,
      path,
      search: url.search,
      authorization,
      idempotencyKey,
      contentType,
      body,
    });
    if (state.nextApiResponse) {
      const next = state.nextApiResponse;
      state.nextApiResponse = undefined;
      return next();
    }
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    const grant = bearer ? grants.get(bearer) : undefined;
    const audience = which === 'account' ? ACCOUNT_AUDIENCE : CONTRIBUTOR_AUDIENCE;
    if (!grant || grant.audience !== audience)
      return send(err(401, 'not_authenticated', 'Invalid or expired access token'));
    let params: string[] = [];
    const route = routes.find((candidate) => {
      if (candidate.api !== which || candidate.method !== request.method) return false;
      const match = candidate.pattern.exec(path);
      if (match) params = match.slice(1).map(decodeURIComponent);
      return match !== null;
    });
    if (!route) return send(notFound());
    /** The operation, as the real API names one: the same for every target of a route. */
    const operation = `${route.method} ${route.api} ${route.pattern.source}`;
    for (const scope of [route.scope, ...(route.alsoRequires ?? [])]) {
      if (!grant.scopes.includes(scope)) {
        return send(
          err(403, 'insufficient_scope', `This operation requires the ${scope} scope`, { requiredScope: scope }),
        );
      }
    }
    // Path ids that are not UUIDs read as not found, like the real API.
    if (params.some((param) => !/^[0-9a-f-]{36}$/.test(param))) return send(notFound());
    const ctx: RouteContext = {
      tenant: tenant(grant.subject),
      financial: grant.scopes.includes(FINANCIAL),
      url,
      body,
      params,
    };
    if (route.method !== 'GET' && contentType !== 'application/json') {
      return send(err(415, 'unsupported_media_type', 'Send the body as application/json'));
    }
    const preview = route.mutation === 'destructive' && body.confirmationToken === undefined;
    if (preview) {
      const found = route.target?.(ctx);
      if (!found) return send(notFound());
      return send(
        ok({
          status: 'confirmation_required',
          impact: found.impact,
          confirmationToken: confirmation(grant, operation, found.key, found.state),
          expiresAt: '2026-12-04T00:05:00.000Z',
          next: 'Show this impact to the person. If they approve, repeat the request with this confirmationToken and an Idempotency-Key.',
        }),
      );
    }
    if (route.mutation === 'idempotent' || route.mutation === 'destructive') {
      if (!idempotencyKey || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        return send(err(400, 'idempotency_key_required', 'Send an Idempotency-Key header'));
      }
      const ledgerKey = `${grant.grantId}\n${operation}\n${idempotencyKey}`;
      // As the real API: a confirmed commit's record covers its target (the path), not the
      // confirmation token, so the same key with a new token for the same target replays.
      const fingerprint = route.mutation === 'destructive' ? path : `${path} ${JSON.stringify(body)}`;
      const stored = ledger.get(ledgerKey);
      if (stored) {
        if (stored.fingerprint !== fingerprint) {
          return send(
            err(409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request'),
          );
        }
        return send({ ...stored.reply, headers: { 'idempotent-replayed': 'true' } });
      }
      if (route.mutation === 'destructive') {
        // Confirmed: look the target up again and check the token against its current state.
        const found = route.target?.(ctx);
        if (!found) return send(notFound());
        if (body.confirmationToken !== confirmation(grant, operation, found.key, found.state)) {
          return send(err(409, 'confirmation_stale', 'The confirmation is stale; request a new preview'));
        }
      }
      const reply = route.handle(ctx);
      if (reply.status < 300) ledger.set(ledgerKey, { fingerprint, reply });
      return committed(reply, signal);
    }
    const reply = route.handle(ctx);
    return route.mutation ? committed(reply, signal) : send(reply);
  }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    // A hang waits on the caller's own signal, never on request.signal. The Request follows the
    // caller's signal only through a weakly held controller, so once the Request is unreachable a
    // garbage collection can cut that link, and the hang would then outlive the caller's timeout.
    const signal = init?.signal ?? request.signal;
    const url = new URL(request.url);
    if (url.href === `${ISSUER}/.well-known/oauth-authorization-server`) {
      state.counts.metadata += 1;
      return json({
        issuer: ISSUER,
        token_endpoint: TOKEN_ENDPOINT,
        grant_types_supported: ['authorization_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
      });
    }
    if (url.href === TOKEN_ENDPOINT && request.method === 'POST') return token(request);
    if (
      url.href === ACCOUNT_BASE ||
      url.href.startsWith(`${ACCOUNT_BASE}/`) ||
      url.href.startsWith(`${ACCOUNT_BASE}?`)
    ) {
      return api(request, url, 'account', signal);
    }
    if (
      url.href === CONTRIBUTOR_BASE ||
      url.href.startsWith(`${CONTRIBUTOR_BASE}/`) ||
      url.href.startsWith(`${CONTRIBUTOR_BASE}?`)
    ) {
      return api(request, url, 'contributor', signal);
    }
    return json({ error: 'unexpected host' }, 599);
  };

  return { fetch: fetchImpl as typeof fetch, state, grants, tenant };
}
