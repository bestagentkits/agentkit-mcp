import type { AuditEvent, AuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/verifier.js';
import { createAccountModule } from '../../src/modules/account/index.js';
import { createContributorModule } from '../../src/modules/contributor/index.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { connectClient, createTestApp, RESOURCE, rpc } from '../helpers.js';
import {
  ACCOUNT_AUDIENCE,
  CLIENT_ID,
  CLIENT_SECRET,
  CONTRIBUTOR_AUDIENCE,
  createFakeAccountApi,
} from './fake-account-api.js';

export const ACCOUNT_SCOPES = [
  'account:read',
  'account:licenses:read',
  'account:financial:read',
  'account:upgrades:write',
  'account:teams:read',
  'account:teams:manage',
  'account:security:read',
  'account:security:manage',
];
export const CONTRIBUTOR_SCOPES = ['contributor:read', 'contributor:write'];
export const ALL = [...ACCOUNT_SCOPES, ...CONTRIBUTOR_SCOPES].join(' ');

export interface RecordedAudit {
  principal: Principal | undefined;
  event: AuditEvent;
}

export async function createAccountHarness(
  options: { env?: Record<string, string>; timeoutMs?: number; db?: SqlDatabase } = {},
) {
  const fake = createFakeAccountApi();
  const clock = { now: Date.now() };
  const audits: RecordedAudit[] = [];
  const audit: AuditSink = {
    async record(principal, event) {
      audits.push({ principal, event });
    },
  };
  const moduleOptions = {
    fetch: fake.fetch,
    now: () => clock.now,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const { issuer, fetchApp } = await createTestApp(
    {
      MODULES: 'account,contributor',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: CLIENT_ID,
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: CLIENT_SECRET,
      ACCOUNT_API_AUDIENCE: ACCOUNT_AUDIENCE,
      CONTRIBUTOR_API_AUDIENCE: CONTRIBUTOR_AUDIENCE,
      ...options.env,
    },
    {
      modules: [createAccountModule(moduleOptions), createContributorModule(moduleOptions)],
      audit,
      ...(options.db ? { db: options.db } : {}),
    },
  );
  const token = (scope: string, sub = 'user-1', grantId = 'grant-1') =>
    issuer.sign({ scope, sub, client_id: 'client-1', grant_id: grantId });
  const mcp = (bearer: string) => connectClient(fetchApp, bearer);
  /** A raw request on the current protocol, where the server can answer a scope challenge. */
  async function raw(bearer: string, method: string, params: Record<string, unknown>) {
    const request = rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    });
    return fetchApp(RESOURCE, {
      ...request,
      headers: {
        ...request.headers,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
        authorization: `Bearer ${bearer}`,
      },
    });
  }
  return { fake, clock, audits, issuer, fetchApp, token, mcp, raw };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary tool payloads.
export type Payload = Record<string, any>;

/** structuredContent of a tool result, or the parsed text. */
export function payload(result: unknown): Payload {
  const r = result as { structuredContent?: Payload; content?: { type: string; text?: string }[] };
  if (r.structuredContent) return r.structuredContent;
  return JSON.parse(r.content?.find((c) => c.type === 'text')?.text ?? 'null');
}
