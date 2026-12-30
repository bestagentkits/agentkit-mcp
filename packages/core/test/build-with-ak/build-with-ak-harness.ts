import type { Client } from '@modelcontextprotocol/client';
import type { AuditSink } from '../../src/audit/audit.js';
import { createBuildWithAkModule } from '../../src/modules/build-with-ak/index.js';
import type { Resolver } from '../../src/net/dns.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { connectClient, createTestApp, RESOURCE, rpc } from '../helpers.js';
import { AUDIENCE, CLIENT_ID, CLIENT_SECRET, createFakeBuildWithAk, type FakeOptions } from './fake-build-with-ak.js';

export const READ = 'build-with-ak:read';
export const WRITE = 'build-with-ak:write';
export const BOTH = `${READ} ${WRITE}`;

/** The 17 remote tools of the standalone Build with AK MCP (build-with-ak-toolkits 53c1d241). */
export const STANDALONE_TOOLS = [
  'build_with_ak_get_analytics',
  'build_with_ak_list_listings',
  'build_with_ak_get_listing',
  'build_with_ak_create_listing',
  'build_with_ak_update_listing',
  'build_with_ak_submit_listing',
  'build_with_ak_validate_listing',
  'build_with_ak_list_templates',
  'build_with_ak_apply_template',
  'build_with_ak_check_slug_availability',
  'build_with_ak_list_media_assets',
  'build_with_ak_get_blocks',
  'build_with_ak_patch_block',
  'build_with_ak_reorder_blocks',
  'build_with_ak_create_upload_intent',
  'build_with_ak_finalize_media',
  'build_with_ak_upload_media_payload',
];

/** Tools the gateway serves beyond the standalone set. */
export const GATEWAY_ONLY_TOOLS = [
  'build_with_ak_add_block',
  'build_with_ak_delete_block',
  'build_with_ak_replace_blocks',
];

export const ALL_TOOLS = [...STANDALONE_TOOLS, ...GATEWAY_ONLY_TOOLS];

export const stubResolver: Resolver = async () => ['93.184.216.34'];

export interface HarnessOptions {
  env?: Record<string, string>;
  fake?: FakeOptions;
  db?: SqlDatabase;
  audit?: AuditSink;
  resolver?: Resolver;
  /** Wraps the fake's fetch, e.g. to count requests. */
  wrapFetch?: (inner: typeof fetch) => typeof fetch;
}

export async function createHarness(options: HarnessOptions = {}) {
  const fake = createFakeBuildWithAk(options.fake);
  const clock = { now: Date.now() };
  const fetchImpl = options.wrapFetch ? options.wrapFetch(fake.fetch) : fake.fetch;
  const module = createBuildWithAkModule({
    fetch: fetchImpl,
    resolver: options.resolver ?? stubResolver,
    now: () => clock.now,
  });
  const { issuer, fetchApp } = await createTestApp(
    {
      MODULES: 'build_with_ak',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: CLIENT_ID,
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: CLIENT_SECRET,
      BUILD_WITH_AK_AUDIENCE: AUDIENCE,
      ...options.env,
    },
    {
      modules: [module],
      ...(options.db ? { db: options.db } : {}),
      ...(options.audit ? { audit: options.audit } : {}),
    },
  );
  const token = (scope: string, sub = 'user-1', grantId = 'grant-1') =>
    issuer.sign({ scope, sub, client_id: 'client-1', grant_id: grantId });
  const clients: Client[] = [];
  async function mcp(bearer: string): Promise<Client> {
    const client = await connectClient(fetchApp, bearer);
    clients.push(client);
    return client;
  }
  /** A raw request on the current protocol, where the server can answer a scope challenge. */
  async function raw(bearer: string, method: string, params: Record<string, unknown>) {
    const request = rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    });
    const name = method === 'resources/read' ? params.uri : params.name;
    return fetchApp(RESOURCE, {
      ...request,
      headers: {
        ...request.headers,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
        authorization: `Bearer ${bearer}`,
      },
    });
  }
  return { fake, clock, issuer, fetchApp, token, mcp, raw, clients };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary tool payloads.
export type Payload = Record<string, any>;

/** structuredContent of a tool result, or the parsed text. */
export function payload(result: unknown): Payload {
  const r = result as { structuredContent?: Payload; content?: { type: string; text?: string }[] };
  if (r.structuredContent) return r.structuredContent;
  return JSON.parse(r.content?.find((c) => c.type === 'text')?.text ?? 'null');
}
