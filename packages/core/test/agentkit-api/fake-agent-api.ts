import { ISSUER } from '../helpers.js';

/**
 * A fake AgentKit authorization server (RFC 8414 metadata and the RFC 8693 token endpoint) and a
 * fake website agent operations API (`/api/v1/agent`), behind one `fetch`, built from the public
 * HTTP contract: operation search, description and dispatch, the confirmation and approval tiers,
 * scope and role checks, and prepared actions that only their own account can read. Synthetic
 * operations and data only.
 */

export const CLIENT_ID = 'agentkit-mcp-gateway';
export const CLIENT_SECRET = 'test-gateway-secret-0123456789abcdef';
export const AGENT_AUDIENCE = `${ISSUER}/api/agent`;
export const AGENT_BASE = `${ISSUER}/api/v1/agent`;
/** The subject the fake treats as an admin account. */
export const ADMIN = 'admin-1';

interface Operation {
  id: string;
  method: string;
  path: string;
  summary: string;
  tag: string;
  effect: 'read' | 'write' | 'destructive' | 'money' | 'credential';
  access: 'public' | 'user' | 'admin';
  tier: 'direct' | 'confirm' | 'approval' | 'tool' | 'excluded';
  tool?: string;
  unavailableReason?: string;
  websiteUrl?: string;
}

const op = (
  id: string,
  effect: Operation['effect'],
  access: Operation['access'],
  tier: Operation['tier'],
  extra: Partial<Operation> = {},
): Operation => ({
  id,
  method: (id.split('.')[0] ?? '').toUpperCase(),
  path: `/api/${id.split('.').slice(1).join('/')}`,
  summary: `Synthetic operation ${id}`,
  tag: id.split('.')[1] ?? '',
  effect,
  access,
  tier,
  ...extra,
});

export const OPERATIONS: readonly Operation[] = [
  op('get.notes', 'read', 'user', 'direct'),
  op('get.newsletter.unsubscribe', 'write', 'user', 'direct'),
  op('patch.profile', 'write', 'user', 'direct'),
  op('delete.notes.by-noteId', 'destructive', 'user', 'confirm'),
  op('post.payouts', 'money', 'user', 'approval'),
  op('post.notes.preview', 'read', 'user', 'direct'),
  op('get.account', 'read', 'user', 'tool', { tool: 'account_get_overview' }),
  op('post.webhooks.demo', 'write', 'public', 'excluded', {
    unavailableReason: 'Webhooks are not for agents',
    websiteUrl: 'https://site.test/help',
  }),
  op('get.admin.users', 'read', 'admin', 'direct'),
  op('post.admin.notices', 'write', 'admin', 'direct'),
  op('post.articles', 'write', 'admin', 'direct'),
];

interface Grant {
  subject: string;
  grantId: string;
  scopes: string[];
  audience: string;
}

export interface ApiRecord {
  method: string;
  path: string;
  search: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: Record<string, unknown> | null;
}

function claimsOf(token: string): { sub?: string; grant_id?: string } {
  const part = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
  } catch {
    return {};
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
const fail = (status: number, code: string, error: string, details: Record<string, unknown> = {}) =>
  json({ ...details, code, error }, status);

export function createFakeAgentApi() {
  const state = {
    counts: { metadata: 0, token: 0, api: 0 },
    exchanges: [] as Record<string, string>[],
    requests: [] as ApiRecord[],
    /** Operations that ran, with the arguments they ran with. */
    executed: [] as { id: string; args: unknown }[],
    /** Next API response override, consumed once. */
    nextResponse: undefined as (() => Response | Promise<Response>) | undefined,
  };
  const grants = new Map<string, Grant>();
  const confirmations = new Map<string, string>();
  const actions = new Map<string, { subject: string; operationId: string; status: string }>();
  let sequence = 0;

  async function exchange(request: Request): Promise<Response> {
    state.counts.token += 1;
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    state.exchanges.push(form);
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) {
      return json({ error: 'invalid_client' }, 401);
    }
    sequence += 1;
    const accessToken = `dlg-${sequence}-${'y'.repeat(24)}`;
    const claims = claimsOf(form.subject_token ?? '');
    grants.set(accessToken, {
      subject: claims.sub ?? '',
      grantId: claims.grant_id ?? '',
      scopes: (form.scope ?? '').split(' ').filter(Boolean),
      audience: form.resource ?? '',
    });
    return json({
      access_token: accessToken,
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      token_type: 'Bearer',
      expires_in: 60,
      scope: form.scope,
    });
  }

  const preview = (operation: Operation, args: unknown) => ({
    operationId: operation.id,
    method: operation.method,
    path: operation.path,
    summary: operation.summary,
    arguments: args,
  });

  const requiredScope = (operation: Operation) =>
    `site:${operation.access === 'admin' ? 'admin:' : ''}${operation.effect === 'read' ? 'read' : 'write'}`;

  function dispatch(operation: Operation, grant: Grant, body: Record<string, unknown>, key: string | null) {
    if (operation.tier === 'tool' || operation.tier === 'excluded') {
      return fail(409, 'operation_unavailable', 'Not run through this API', {
        ...(operation.tool ? { tool: operation.tool } : {}),
        ...(operation.websiteUrl ? { websiteUrl: operation.websiteUrl } : {}),
      });
    }
    if (operation.access === 'admin' && grant.subject !== ADMIN) return fail(403, 'forbidden', 'Admins only');
    const scope = requiredScope(operation);
    if (!grant.scopes.includes(scope)) {
      return fail(403, 'insufficient_scope', `Needs ${scope}`, { requiredScope: scope });
    }
    const { confirmationToken, ...args } = body;
    const bound = JSON.stringify([grant.subject, grant.grantId, operation.id, args]);
    const expiresAt = '2026-12-05T00:00:00.000Z';
    if (operation.tier === 'confirm') {
      if (typeof confirmationToken !== 'string') {
        sequence += 1;
        const token = `confirm-${sequence}`;
        confirmations.set(token, bound);
        return json({
          status: 'confirmation_required',
          confirmationToken: token,
          expiresAt,
          preview: preview(operation, args),
        });
      }
      if (confirmations.get(confirmationToken) !== bound) {
        return fail(409, 'confirmation_stale', 'Preview again');
      }
      confirmations.delete(confirmationToken);
    }
    if (operation.tier === 'approval') {
      sequence += 1;
      const actionId = `action-${sequence}`;
      actions.set(actionId, { subject: grant.subject, operationId: operation.id, status: 'pending' });
      return json({
        status: 'approval_required',
        actionId,
        approvalUrl: `https://site.test/account/agent-actions/${actionId}`,
        expiresAt,
        preview: preview(operation, args),
      });
    }
    state.executed.push({ id: operation.id, args });
    return json({
      status: 'completed',
      httpStatus: 200,
      contentType: 'application/json',
      data: { ran: operation.id, key },
    });
  }

  async function api(request: Request, url: URL): Promise<Response> {
    state.counts.api += 1;
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    const path = url.pathname.slice(new URL(AGENT_BASE).pathname.length);
    const authorization = request.headers.get('authorization');
    const key = request.headers.get('idempotency-key');
    state.requests.push({
      method: request.method,
      path,
      search: url.search,
      authorization,
      idempotencyKey: key,
      body,
    });
    const override = state.nextResponse;
    if (override) {
      state.nextResponse = undefined;
      return override();
    }
    const grant = grants.get((authorization ?? '').replace(/^Bearer /, ''));
    if (!grant || grant.audience !== AGENT_AUDIENCE) return fail(401, 'invalid_token', 'Unknown token');
    const reads = grant.scopes.some((scope) => scope === 'site:read' || scope === 'site:admin:read');

    if (path === '/operations' && request.method === 'GET') {
      if (!reads) return fail(403, 'insufficient_scope', 'Needs site:read', { requiredScope: 'site:read' });
      const q = url.searchParams.get('q') ?? '';
      const unavailable = url.searchParams.get('includeUnavailable') === 'true';
      const operations = OPERATIONS.filter(
        (entry) =>
          (entry.access !== 'admin' || grant.subject === ADMIN) &&
          (unavailable || entry.tier !== 'excluded') &&
          entry.id.includes(q),
      );
      return json({ operations, total: operations.length, nextCursor: null });
    }
    const operationMatch = path.match(/^\/operations\/([^/]+)$/);
    if (operationMatch) {
      const operation = OPERATIONS.find((entry) => entry.id === decodeURIComponent(operationMatch[1] ?? ''));
      if (!operation) return fail(404, 'operation_not_found', 'No such operation');
      if (request.method === 'GET') {
        if (!reads) return fail(403, 'insufficient_scope', 'Needs site:read', { requiredScope: 'site:read' });
        return json({
          operation: {
            ...operation,
            requiredScope: requiredScope(operation),
            input: { path: null, query: null, body: null },
          },
        });
      }
      return dispatch(operation, grant, body ?? {}, key);
    }
    const actionMatch = path.match(/^\/actions\/([^/]+)$/);
    if (actionMatch && request.method === 'GET') {
      const found = actions.get(actionMatch[1] ?? '');
      if (!found || found.subject !== grant.subject) return fail(404, 'not_found', 'No such action');
      return json({
        action: {
          id: actionMatch[1],
          operationId: found.operationId,
          status: found.status,
          approvalUrl: `https://site.test/account/agent-actions/${actionMatch[1]}`,
        },
      });
    }
    return fail(404, 'not_found', 'No such route');
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === `${ISSUER}/.well-known/oauth-authorization-server`) {
      state.counts.metadata += 1;
      return json({
        issuer: ISSUER,
        token_endpoint: `${ISSUER}/oauth/token`,
        grant_types_supported: ['authorization_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
      });
    }
    if (url.href === `${ISSUER}/oauth/token` && request.method === 'POST') return exchange(request);
    if (url.href.startsWith(`${AGENT_BASE}/`)) return api(request, url);
    return fail(404, 'not_found', 'Unknown host');
  };

  return { fetch: fakeFetch, state };
}
