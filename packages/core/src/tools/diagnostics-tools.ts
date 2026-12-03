import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import type { ModuleState } from '../mcp-server.js';
import { jsonResult } from './tool-results.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25'] as const;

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
  principal: z
    .object({ subject: z.string(), clientId: z.string(), scopes: z.array(z.string()) })
    .nullable()
    .describe('The authenticated caller, or null for an anonymous call'),
});

const HealthOutput = z.object({ status: z.enum(['ok', 'degraded']), checkedAt: z.string() });

export function registerDiagnosticsTools(
  server: McpServer,
  deps: { config: GatewayConfig; principal: Principal | undefined; modules: readonly ModuleState[] },
) {
  const { config, principal, modules } = deps;
  server.registerTool(
    'server_info',
    {
      title: 'Server info',
      description:
        'Describe this gateway: version, environment, supported protocol versions, enabled modules, ' +
        'the OAuth authorization server, and the scopes granted to the current caller. Call this first.',
      inputSchema: z.object({}).strict(),
      outputSchema: ServerInfoOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      jsonResult({
        name: 'agentkit-mcp',
        version: config.version,
        ...(config.commit ? { commit: config.commit } : {}),
        environment: config.environment,
        resource: config.resourceUrl,
        authorizationServer: config.issuer,
        authMode: config.authMode,
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        modules: [
          { id: 'skills', enabled: true, status: 'native Skills over MCP plus compatibility tools' },
          ...modules.map((state) => ({ id: state.module.id, enabled: state.enabled, status: state.status })),
        ],
        principal: principal
          ? { subject: principal.subject, clientId: principal.clientId, scopes: principal.scopes }
          : null,
      }),
  );

  server.registerTool(
    'server_health',
    {
      title: 'Server health',
      description: 'Report whether the gateway is serving requests. Never calls upstream tools.',
      inputSchema: z.object({}).strict(),
      outputSchema: HealthOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => jsonResult({ status: 'ok' as const, checkedAt: new Date().toISOString() }),
  );
}
