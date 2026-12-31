import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../auth/principal.js';
import type { Capabilities } from '../capabilities.js';
import { jsonResult } from './tool-results.js';

/** The served revisions, newest first; owned by the protocol era registry. */
export { SUPPORTED_PROTOCOL_VERSIONS } from '../protocol/eras.js';

/** Tools every instance registers, whatever its modules and the caller's scopes. */
export const DIAGNOSTICS_TOOL_NAMES = ['server_info', 'server_health'] as const;
const [SERVER_INFO, SERVER_HEALTH] = DIAGNOSTICS_TOOL_NAMES;

const ServerInfoOutput = z.object({
  name: z.string(),
  version: z.string(),
  commit: z.string().optional(),
  environment: z.string(),
  resource: z.string(),
  authorizationServer: z.string(),
  authMode: z.enum(['required', 'optional', 'disabled']),
  protocolVersions: z.array(z.string()),
  modules: z.array(z.object({ id: z.string(), enabled: z.boolean(), status: z.string() })),
  // An open object rather than the full registry schema, which would add about 4 KB to every
  // tools/list. The document's schema is CapabilitiesDocument in docs/openapi.yaml.
  capabilities: z
    .looseObject({})
    .optional()
    .describe('With full: the GET /api/v1/capabilities document (CapabilitiesDocument)'),
  principal: z
    // Kept terse: this schema rides on every tools/list. docs/auth-contract.md explains the fields.
    .object({
      subject: z.string(),
      clientId: z.string(),
      kind: z.enum(['user', 'delegated', 'service', 'enterprise']),
      scopes: z.array(z.string()),
    })
    .nullable()
    .describe('The caller with effective scopes, or null if anonymous'),
  unlistedTools: z.looseObject({}).optional(),
});

const HealthOutput = z.object({ status: z.enum(['ok', 'degraded']), checkedAt: z.string() });

/** The caller as server_info shows it. A `system` principal never reaches a tool. */
function principalView(principal: Principal) {
  return {
    subject: principal.subject,
    clientId: principal.clientId,
    kind: principal.kind === 'system' ? 'user' : principal.kind,
    scopes: principal.scopes,
  };
}

export function registerDiagnosticsTools(
  server: McpServer,
  deps: {
    capabilities: Capabilities;
    principal: Principal | undefined;
    /** The groups the caller's tools/list leaves out for now. */
    unlisted?: () => Promise<ReadonlyArray<{ group: string; unlockedBy: string; tools: readonly string[] }>>;
  },
) {
  const { capabilities, principal } = deps;
  const unlistedTools = async () => {
    const groups = (await deps.unlisted?.()) ?? [];
    return groups.length === 0
      ? {}
      : {
          unlistedTools: {
            listAll: 'Call tool_listing with {"showAll": true}, then list tools again or reconnect.',
            groups,
          },
        };
  };
  server.registerTool(
    SERVER_INFO,
    {
      title: 'Server info',
      description:
        'Show this gateway: version, enabled modules and your scopes.\n\n' +
        'A short summary with its environment, protocol versions and OAuth authorization server; pass ' +
        'full:true only when you need the whole capability registry.',
      inputSchema: z.object({ full: z.boolean().optional().describe('Add the capability registry') }).strict(),
      outputSchema: ServerInfoOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ full }) =>
      jsonResult({
        // The summary fields predate the registry and are read from it, so both always agree.
        ...capabilities.server,
        resource: capabilities.auth.resource,
        authorizationServer: capabilities.auth.authorizationServers[0] ?? '',
        authMode: capabilities.auth.mode,
        protocolVersions: capabilities.protocol.versions,
        modules: capabilities.modules.map(({ id, enabled, status }) => ({ id, enabled, status })),
        ...(full ? { capabilities } : {}),
        principal: principal ? principalView(principal) : null,
        ...(await unlistedTools()),
      }),
  );

  server.registerTool(
    SERVER_HEALTH,
    {
      title: 'Server health',
      description: 'Report whether the gateway is serving requests.\n\nNever calls upstream tools.',
      inputSchema: z.object({}).strict(),
      outputSchema: HealthOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => jsonResult({ status: 'ok' as const, checkedAt: new Date().toISOString() }),
  );
}
