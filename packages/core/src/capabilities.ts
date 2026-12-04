import * as z from 'zod/v4';
import { SCOPES } from './auth/scopes.js';
import type { GatewayConfig } from './config.js';
import type { ModuleState } from './mcp-server.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from './tools/diagnostics-tools.js';

/**
 * The capability registry: one description of what this instance serves (protocol versions,
 * extensions, tools, OAuth, telemetry), built from its configuration and resolved module state.
 * `GET /api/v1/capabilities` serves it publicly, so it holds labels and booleans only: never a
 * secret, a key, a collector URL or header, a caller identity or per-user data.
 */

/** The Skills over MCP extension identifier. */
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** Tools every instance registers, whatever modules are enabled. */
export const DIAGNOSTICS_TOOLS = ['server_info', 'server_health'] as const;
export const SKILL_COMPAT_TOOLS = ['skills_search', 'skills_list_available', 'skills_read'] as const;

/** Gateway meta-tools and the scope a caller needs to see each one. */
export const GATEWAY_META_TOOLS = [
  { name: 'mcp_list_servers', scope: SCOPES.mcpDiscover },
  { name: 'mcp_search_tools', scope: SCOPES.mcpDiscover },
  { name: 'mcp_list_tools', scope: SCOPES.mcpDiscover },
  { name: 'mcp_get_tool', scope: SCOPES.mcpDiscover },
  { name: 'mcp_diagnose', scope: SCOPES.mcpDiscover },
  { name: 'mcp_call_tool', scope: SCOPES.mcpInvoke },
] as const;

const GATEWAY_MODULE_ID = 'gateway';

const ToolRef = z.object({
  name: z.string(),
  scope: z.string().optional().describe('Scope an authenticated caller needs to use the tool'),
});

export const CapabilitiesDocument = z
  .object({
    server: z.object({
      name: z.string(),
      version: z.string(),
      commit: z.string().optional(),
      environment: z.string(),
    }),
    protocol: z.object({
      versions: z.array(z.string()).describe('MCP revisions served, newest first'),
      transport: z.literal('streamable-http'),
      endpoint: z.string().describe('The MCP endpoint (the OAuth resource)'),
      sessions: z.literal('stateless').describe('No Mcp-Session-Id; the 2025 initialize era is served statelessly'),
    }),
    extensions: z.array(
      z.object({
        id: z.string(),
        enabled: z.boolean(),
        compatibilityTools: z.array(z.string()).describe('Tools offering the same capability to hosts without it'),
      }),
    ),
    modules: z.array(z.object({ id: z.string(), enabled: z.boolean(), status: z.string() })),
    tools: z.array(ToolRef).describe('Tools this instance serves to a caller holding every listed scope'),
    auth: z.object({
      mode: z.enum(['required', 'optional', 'disabled']),
      resource: z.string(),
      authorizationServers: z.array(z.string()),
      protectedResourceMetadata: z.string(),
      scopesSupported: z.array(z.string()),
    }),
    upstream: z
      .object({
        oauth: z.boolean().describe('Connections can authorize at their upstream authorization server'),
        toolApprovalRequired: z.boolean().describe('Newly discovered upstream tools stay quarantined until approved'),
        maxResultBytes: z.number().int(),
      })
      .nullable()
      .describe('Upstream gateway features, or null when the gateway module is not running'),
    telemetry: z.object({
      traces: z.boolean().describe('Whether this instance exports OpenTelemetry traces'),
      protocol: z.literal('otlp/http-json').nullable(),
    }),
  })
  .describe('What this gateway instance serves; public, no secrets');

export type Capabilities = z.infer<typeof CapabilitiesDocument>;

export interface CapabilityInputs {
  config: GatewayConfig;
  modules: readonly ModuleState[];
  /** Scopes advertised in the protected resource metadata. */
  scopes: readonly string[];
  /** The protected resource metadata URL. */
  protectedResourceMetadata: string;
}

/** Build the registry for one instance. Pure: the same inputs give the same document. */
export function describeCapabilities(inputs: CapabilityInputs): Capabilities {
  const { config, modules } = inputs;
  const gatewayRunning = modules.some((state) => state.module.id === GATEWAY_MODULE_ID && state.enabled);
  return {
    server: {
      name: 'agentkit-mcp',
      version: config.version,
      ...(config.commit ? { commit: config.commit } : {}),
      environment: config.environment,
    },
    protocol: {
      versions: [...SUPPORTED_PROTOCOL_VERSIONS],
      transport: 'streamable-http',
      endpoint: config.resourceUrl,
      sessions: 'stateless',
    },
    extensions: [{ id: SKILLS_EXTENSION_ID, enabled: true, compatibilityTools: [...SKILL_COMPAT_TOOLS] }],
    modules: [
      { id: 'skills', enabled: true, status: 'native Skills over MCP plus compatibility tools' },
      ...modules.map((state) => ({ id: state.module.id, enabled: state.enabled, status: state.status })),
    ],
    tools: [
      ...DIAGNOSTICS_TOOLS.map((name) => ({ name })),
      ...SKILL_COMPAT_TOOLS.map((name) => ({ name, scope: SCOPES.skillsRead })),
      ...(gatewayRunning ? GATEWAY_META_TOOLS.map(({ name, scope }) => ({ name, scope })) : []),
    ],
    auth: {
      mode: config.authMode,
      resource: config.resourceUrl,
      authorizationServers: [config.issuer],
      protectedResourceMetadata: inputs.protectedResourceMetadata,
      scopesSupported: [...inputs.scopes],
    },
    upstream: gatewayRunning
      ? {
          oauth: true,
          toolApprovalRequired: config.upstreamRequireToolApproval,
          maxResultBytes: config.upstreamMaxResultBytes,
        }
      : null,
    telemetry: config.otlp ? { traces: true, protocol: 'otlp/http-json' } : { traces: false, protocol: null },
  };
}
