import { expect, vi } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { CANARY, CANARY_MEMBER, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { createGatewayHarness, type Payload } from './gateway-harness.js';

/**
 * A gateway with the owner's REST collection `billing` and, through {@link sharedWorkspace}, the
 * workspace `acme` that shares it as `S_acme_billing` (ADR 0039). Shared by the sharing suites that
 * pin the limits, credential placement and revocation behaviour. Never prints a secret.
 */

export const MANAGE = 'mcp:manage';
export const AGENT = 'mcp:discover mcp:invoke';
export const SHARING_ON = { API_VAULT_ENABLED: 'true', API_VAULT_SHARING_ENABLED: 'true' };
export const SERVER = 'S_acme_billing';
export const PUBLIC_ADDRESS = '93.184.216.34';

export type CallResult = {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Payload;
};

export const OPERATIONS = [
  {
    name: 'get_user',
    description: 'Read one user by id',
    method: 'GET',
    path: '/users/{id}',
    parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
    risk: 'read',
  },
  {
    name: 'create_item',
    description: 'Create an item',
    method: 'POST',
    path: '/items',
    body: {
      required: true,
      schema: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          qty: { type: 'integer' },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    risk: 'write',
  },
  {
    name: 'list_items',
    description: 'List items',
    method: 'GET',
    path: '/paged/cursor',
    parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
    risk: 'read',
    pagination: { style: 'cursor', cursorPath: 'next', cursorParam: 'cursor', itemsPath: 'data' },
  },
  { name: 'whoami', description: 'Whose credential arrived', method: 'GET', path: '/whoami', risk: 'read' },
];

export interface SharingSetupOptions {
  env?: Record<string, string>;
  credential?: unknown;
  /** Runs for each outbound request before the fake API answers it. */
  onRequest?: (url: URL) => Promise<void> | void;
  /** Wraps the database the app uses (the harness's `db` stays the raw one). */
  wrapDb?: (db: SqlDatabase) => SqlDatabase;
  /** Extra gateway module options (for example a function runtime). */
  moduleOptions?: GatewayModuleOptions;
}

export async function sharingSetup(options: SharingSetupOptions = {}) {
  const rest = createFakeRest();
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  const resolved = { address: PUBLIC_ADDRESS };
  const h = await createGatewayHarness(
    options.env ?? SHARING_ON,
    { resolver: async () => [resolved.address], ...options.moduleOptions },
    {
      intercept: async (request: Request) => {
        await options.onRequest?.(new URL(request.url));
        return rest.handle(request);
      },
      ...(options.wrapDb ? { wrapDb: options.wrapDb } : {}),
    },
  );
  const owner = await h.token(MANAGE, 'owner-1', 'console');
  const ownerReview = await h.token(MANAGE, 'owner-1', 'console-review');
  const manage = (subject: string, client = 'console') => h.token(MANAGE, subject, client);
  const agents = new Map<string, Awaited<ReturnType<typeof h.mcp>>>();
  const agentOf = async (subject: string, client = `agent-${subject}`) => {
    const key = `${subject}/${client}`;
    let found = agents.get(key);
    if (!found) {
      found = await h.mcp(await h.token(AGENT, subject, client));
      agents.set(key, found);
    }
    return found;
  };
  const call = async (subject: string, tool: string, args: Record<string, unknown> = {}, extra = {}, server = SERVER) =>
    (await (
      await agentOf(subject)
    ).callTool({
      name: 'mcp_call_tool',
      arguments: { server, tool, arguments: args, ...extra },
    })) as CallResult;
  const created = await h.api('POST', '/connections', owner, {
    kind: 'rest',
    name: 'billing',
    environment: { name: 'prod', baseUrl: REST_BASE_URL },
    credential: options.credential ?? { type: 'bearer', token: CANARY },
    operations: OPERATIONS,
  });
  expect(created.status).toBe(201);
  const connectionId = created.json.connection.id as string;
  const items = (await h.api('GET', `/connections/${connectionId}/tools?limit=100`, ownerReview)).json
    .items as Payload[];
  for (const item of items.filter((entry) => entry.state === 'quarantined')) {
    const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${item.name}`, ownerReview, {
      approve: true,
      fingerprint: item.fingerprint,
    });
    expect(approved.status).toBe(200);
  }
  const environmentId = (
    (await h.api('GET', `/connections/${connectionId}/environments`, owner)).json.items as Payload[]
  )[0]?.id as string;
  const sent = () => rest.requests.filter((request) => request.host === REST_HOST);
  return { ...h, rest, resolved, owner, ownerReview, manage, agentOf, call, connectionId, environmentId, sent };
}

export type SharingSetup = Awaited<ReturnType<typeof sharingSetup>>;

/** The workspace (default `acme`) with its members, sharing the owner's collection as `billing`. */
export async function sharedWorkspace(h: SharingSetup, share: Record<string, unknown> = {}, slug = 'acme') {
  const ws = await h.api('POST', '/api-workspaces', h.owner, { slug, name: 'Acme' });
  expect(ws.status).toBe(201);
  const id = ws.json.workspace.id as string;
  const members: Record<string, string[]> = {
    alice: ['caller'],
    carol: ['approver'],
    adam: ['admin'],
  };
  for (const [subject, roles] of Object.entries(members)) {
    expect((await h.api('POST', `/api-workspaces/${id}/members`, h.owner, { subject, roles })).status).toBe(201);
  }
  const shared = await h.api('POST', `/api-workspaces/${id}/shares`, h.owner, {
    connectionId: h.connectionId,
    name: 'billing',
    ...share,
  });
  expect(shared.status).toBe(201);
  const shareId = shared.json.share.id as string;
  const base = `/api-workspaces/${id}/shares/${shareId}`;
  const credentialPath = `${base}/credentials/${h.environmentId}`;
  const setCredential = async (subject: string, credential: unknown = { type: 'bearer', token: CANARY_MEMBER }) =>
    h.api('PUT', credentialPath, await h.manage(subject), { credential });
  const limits = async (value: Record<string, unknown>, bearer = h.owner) =>
    h.api('PATCH', base, bearer, { limits: value });
  const delegate = async (body: Record<string, unknown> = {}) =>
    h.api('POST', `${base}/delegations`, h.owner, {
      environmentId: h.environmentId,
      expiresInSeconds: 600,
      ...body,
    });
  const decide = async (subject: string, approvalId: string) =>
    h.api('POST', `/api-workspaces/${id}/approvals/${approvalId}/decision`, await h.manage(subject), {
      decision: 'approved',
    });
  return { id, shareId, base, credentialPath, setCredential, limits, delegate, decide };
}
