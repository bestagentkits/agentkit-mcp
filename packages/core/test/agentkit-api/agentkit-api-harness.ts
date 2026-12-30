import type { AuditEvent, AuditSink } from '../../src/audit/audit.js';
import { createAgentkitApiModule } from '../../src/modules/agentkit-api/index.js';
import { connectClient, createTestApp, RESOURCE, rpc } from '../helpers.js';
import { AGENT_AUDIENCE, CLIENT_ID, CLIENT_SECRET, createFakeAgentApi } from './fake-agent-api.js';

export async function createAgentApiHarness(options: { env?: Record<string, string> } = {}) {
  const fake = createFakeAgentApi();
  const audits: AuditEvent[] = [];
  const audit: AuditSink = {
    async record(_principal, event) {
      audits.push(event);
    },
  };
  const { issuer, fetchApp } = await createTestApp(
    {
      MODULES: 'agentkit_api',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: CLIENT_ID,
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: CLIENT_SECRET,
      AGENTKIT_API_AUDIENCE: AGENT_AUDIENCE,
      ...options.env,
    },
    { modules: [createAgentkitApiModule({ fetch: fake.fetch })], audit },
  );
  const token = (scope: string, sub = 'user-1', grantId = 'grant-1') =>
    issuer.sign({ scope, sub, client_id: 'client-1', grant_id: grantId });
  const mcp = (bearer: string) => connectClient(fetchApp, bearer);
  /** A raw request on the current protocol, where the server can answer a scope challenge. */
  async function raw(bearer: string, name: string, args: Record<string, unknown>) {
    const request = rpc('tools/call', {
      name,
      arguments: args,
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
        'mcp-method': 'tools/call',
        'mcp-name': name,
        authorization: `Bearer ${bearer}`,
      },
    });
  }
  return { fake, audits, fetchApp, token, mcp, raw };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary tool payloads.
export type Payload = Record<string, any>;

/** structuredContent of a tool result, or the parsed text. */
export function payload(result: unknown): Payload {
  const r = result as { structuredContent?: Payload; content?: { type: string; text?: string }[] };
  if (r.structuredContent) return r.structuredContent;
  return JSON.parse(r.content?.find((c) => c.type === 'text')?.text ?? 'null');
}
