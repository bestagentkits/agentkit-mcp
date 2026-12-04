import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { SCOPES } from './auth/scopes.js';
import type { Principal } from './auth/verifier.js';
import type { GatewayConfig } from './config.js';
import type { ModuleState } from './mcp-server.js';
import {
  DEFAULT_EXPOSURE_MODE,
  DEFAULT_HYBRID_LIMIT,
  EXPOSURE_MODES,
  MAX_DIRECT_TOOLS,
  MAX_HYBRID_LIMIT,
} from './modules/gateway/profile-store.js';
import type { GatewayModule, ModuleServices } from './modules/module.js';
import { DIAGNOSTICS_TOOL_NAMES, SUPPORTED_PROTOCOL_VERSIONS } from './tools/diagnostics-tools.js';
import { SKILL_COMPAT_TOOL_NAMES } from './tools/skill-compat-tools.js';

/**
 * The capability registry: one description of what this instance serves (protocol versions,
 * extensions, tools, OAuth, telemetry), built from its configuration and resolved module state.
 * `GET /api/v1/capabilities` serves it publicly and `server_info` embeds it, so it holds labels and
 * booleans only: never a secret, a key, a collector URL or header, a caller identity or per-user data.
 * Module tools are read from the modules themselves (see {@link moduleTools}), not from a list kept
 * here, so the registry cannot drift from what `tools/list` serves.
 */

/** The Skills over MCP extension identifier. */
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

const GATEWAY_MODULE_ID = 'gateway';

const ToolRef = z.object({
  name: z.string(),
  module: z.string().describe('`skills` for the always-on tools, else the module that registers it'),
  scopes: z.array(z.string()).describe('Scopes an authenticated caller needs to use the tool (all of them)'),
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
        exposure: z
          .object({
            modes: z.array(z.enum(['on_demand', 'direct', 'hybrid'])),
            defaultMode: z.enum(['on_demand', 'direct', 'hybrid']),
            defaultHybridLimit: z.number().int(),
            maxHybridLimit: z.number().int(),
            maxDirectTools: z.number().int(),
            directToolScopes: z
              .array(z.string())
              .describe('Scopes a caller needs before upstream tools are listed as direct tools'),
          })
          .describe("How a caller's upstream tools are exposed; chosen per owner with an exposure profile"),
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
  /** The services modules run with; module tools are recorded against them without any I/O. */
  services: ModuleServices;
  /** Scopes advertised in the protected resource metadata. */
  scopes: readonly string[];
  /** The protected resource metadata URL. */
  protectedResourceMetadata: string;
}

type ToolRecord = Capabilities['tools'][number];

/** A synthetic principal holding exactly `scopes`, used only to ask a module what it would register. */
const probePrincipal = (scopes: readonly string[]): Principal => ({
  subject: 'capability-probe',
  clientId: 'capability-probe',
  scopes: [...scopes],
  expiresAt: 0,
});

/** Names of the tools `module` registers for a caller holding `scopes`. Registration is lazy: no I/O. */
function registeredTools(module: GatewayModule, services: ModuleServices, scopes: readonly string[]): Set<string> {
  const server = new McpServer({ name: 'capability-probe', version: '0' });
  const names = new Set<string>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((...args: unknown[]) => {
    if (typeof args[0] === 'string') names.add(args[0]);
    return register(...args);
  }) as typeof server.registerTool;
  module.registerTools?.(server, services, probePrincipal(scopes));
  return names;
}

/** The smallest scope subset of `scopes` without which `present` stops holding. */
function requiredScopes(scopes: readonly string[], present: (held: readonly string[]) => boolean): string[] {
  return scopes.filter((scope) => !present(scopes.filter((other) => other !== scope)));
}

/**
 * The static tools an enabled module registers, each with the scopes it needs: the module is asked
 * to register its tools for a caller holding every scope it enforces, and a scope is required for a
 * tool when the tool disappears without it.
 */
export function moduleTools(module: GatewayModule, services: ModuleServices): ToolRecord[] {
  const all = [...module.scopes];
  return [...registeredTools(module, services, all)].map((name) => ({
    name,
    module: module.id,
    scopes: requiredScopes(all, (held) => registeredTools(module, services, held).has(name)),
  }));
}

/** Scopes without which the module serves no direct (dynamic) tools, or null when it has none. */
function directToolScopes(module: GatewayModule, services: ModuleServices): string[] | null {
  if (!module.dynamicTools) return null;
  const serves = (held: readonly string[]) => module.dynamicTools?.(services, probePrincipal(held)) !== undefined;
  const all = [...module.scopes];
  return serves(all) ? requiredScopes(all, serves) : null;
}

/** Build the registry for one instance. The same inputs give the same document. */
export function describeCapabilities(inputs: CapabilityInputs): Capabilities {
  const { config, modules, services } = inputs;
  const running = modules.filter((state) => state.enabled);
  const gateway = running.find((state) => state.module.id === GATEWAY_MODULE_ID)?.module;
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
    extensions: [{ id: SKILLS_EXTENSION_ID, enabled: true, compatibilityTools: [...SKILL_COMPAT_TOOL_NAMES] }],
    modules: [
      { id: 'skills', enabled: true, status: 'native Skills over MCP plus compatibility tools' },
      ...modules.map((state) => ({ id: state.module.id, enabled: state.enabled, status: state.status })),
    ],
    tools: [
      ...DIAGNOSTICS_TOOL_NAMES.map((name) => ({ name, module: 'skills', scopes: [] })),
      ...SKILL_COMPAT_TOOL_NAMES.map((name) => ({ name, module: 'skills', scopes: [SCOPES.skillsRead] })),
      ...running.flatMap((state) => moduleTools(state.module, services)),
    ],
    auth: {
      mode: config.authMode,
      resource: config.resourceUrl,
      authorizationServers: [config.issuer],
      protectedResourceMetadata: inputs.protectedResourceMetadata,
      scopesSupported: [...inputs.scopes],
    },
    upstream: gateway
      ? {
          oauth: true,
          toolApprovalRequired: config.upstreamRequireToolApproval,
          maxResultBytes: config.upstreamMaxResultBytes,
          exposure: {
            modes: [...EXPOSURE_MODES],
            defaultMode: DEFAULT_EXPOSURE_MODE,
            defaultHybridLimit: DEFAULT_HYBRID_LIMIT,
            maxHybridLimit: MAX_HYBRID_LIMIT,
            maxDirectTools: MAX_DIRECT_TOOLS,
            directToolScopes: directToolScopes(gateway, services) ?? [],
          },
        }
      : null,
    telemetry: config.otlp ? { traces: true, protocol: 'otlp/http-json' } : { traces: false, protocol: null },
  };
}
