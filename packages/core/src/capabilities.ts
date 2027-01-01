import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { federationLive } from './apps/apps-federation.js';
import {
  DEFAULT_ARTIFACT_TTL_S,
  MAX_ARTIFACT_BYTES_PER_OWNER,
  MAX_ARTIFACT_TTL_S,
  MAX_ARTIFACTS_PER_OWNER,
} from './artifacts/artifact-service.js';
import { ENTERPRISE_PRINCIPAL_SCOPES } from './auth/principal.js';
import { SCOPES } from './auth/scopes.js';
import type { Principal } from './auth/verifier.js';
import { MAX_CATALOG_ITEMS_PER_LIST } from './catalog/catalog-items.js';
import type { GatewayConfig } from './config.js';
import { EMA_TOKEN_PATH, emaAuthorizationServerMetadataPath } from './enterprise/ema-metadata.js';
import { EMA_SPEC_REVISION, ID_JAG_DRAFT } from './enterprise/ema-model.js';
import { LISTEN_MAX_POLLS, LISTEN_POLL_INTERVAL_MS, MAX_LISTEN_STREAMS_PER_OWNER } from './listen.js';
import type { ModuleState } from './mcp-server.js';
import {
  CONTENT_PAGE_SIZE,
  FEDERATED_CONTENT_SCOPES,
  FIRST_PARTY_CONTENT_SCOPES,
} from './modules/gateway/content-source.js';
import { MAX_COMPLETION_VALUES } from './modules/gateway/federated-content.js';
import { FIRST_PARTY_PROMPT_NAMES } from './modules/gateway/first-party-prompts.js';
import {
  DEFAULT_EXPOSURE_MODE,
  DEFAULT_HYBRID_LIMIT,
  EXPOSURE_MODES,
  MAX_DIRECT_TOOLS,
  MAX_HYBRID_LIMIT,
} from './modules/gateway/profile-store.js';
import { enforcedScopes, type GatewayModule, type ModuleServices } from './modules/module.js';
import { DIAGNOSTICS_SCHEMA } from './observability/envelope.js';
import { MAX_PAGE_SIZE, MAX_WINDOW_DAYS } from './observability/views.js';
import { PROTOCOL_ERAS, SUPPORTED_PROTOCOL_VERSIONS, UPSTREAM_PROTOCOL_VERSIONS } from './protocol/eras.js';
import {
  EXTENSION_REGISTRY,
  type ExtensionAdapter,
  nativeVersions,
  type ServedFeatures,
} from './protocol/extensions.js';
import { DIAGNOSTICS_TOOL_NAMES } from './tools/diagnostics-tools.js';
import { SKILL_COMPAT_TOOL_NAMES } from './tools/skill-compat-tools.js';

/**
 * The capability registry: one description of what this instance serves (protocol versions,
 * extensions, tools, resources, prompts and completions, OAuth, telemetry), built from its configuration and resolved module state.
 * `GET /api/v1/capabilities` serves it publicly and `server_info` embeds it, so it holds labels and
 * booleans only: never a secret, a key, a collector URL or header, a caller identity or per-user data.
 * Module tools are read from the modules themselves (see {@link moduleTools}), not from a list kept
 * here, so the registry cannot drift from what `tools/list` serves.
 */

/** The Skills over MCP extension identifier; owned by the extension registry. */
export { SKILLS_EXTENSION_ID } from './protocol/extensions.js';

const GATEWAY_MODULE_ID = 'gateway';

const ScopeSets = z
  .array(z.array(z.string()))
  .describe('Present when several scope sets each suffice: holding any one of them is enough');

const ToolRef = z.object({
  name: z.string(),
  module: z.string().describe('`skills` for the always-on tools, else the module that registers it'),
  scopes: z
    .array(z.string())
    .describe(
      'Scopes an authenticated caller needs to use the tool (all of them; with scopesAnyOf, those every set shares)',
    ),
  scopesAnyOf: ScopeSets.optional(),
  enterprisePrincipals: z
    .literal(false)
    .optional()
    .describe(
      'Present and false when an enterprise principal does not get this tool although its module serves enterprise principals',
    ),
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
    extensions: z
      .array(
        z.object({
          id: z.string(),
          enabled: z
            .boolean()
            .describe('Served natively in at least one protocol version; false entries are known and not served'),
          compatibilityTools: z.array(z.string()).describe('Tools offering the same capability to hosts without it'),
          stage: z.enum(['experimental', 'beta', 'stable']).describe("The extension's own lifecycle stage"),
          negotiation: z
            .enum(['capabilities', 'authorization'])
            .describe('Negotiated in capabilities.extensions, or in OAuth authorization metadata (never advertised)'),
          protocolVersions: z.array(z.string()).describe('MCP revisions in which it is served natively'),
          degradesTo: z.string().describe('What a host without it gets (or every host, when it is not served)'),
          upstream: z
            .enum(['pass-through', 'translated', 'not-forwarded'])
            .describe("How an upstream's support for it is treated"),
          condition: z
            .string()
            .optional()
            .describe('When an optional extension is served on an instance; absent for one that is always served'),
          verified: z
            .literal(false)
            .optional()
            .describe(
              'Present and false while the extension has not been verified end to end with a real client and identity provider',
            ),
        }),
      )
      .describe('Every extension the registry knows; only enabled ones appear in capabilities.extensions'),
    modules: z.array(
      z.object({
        id: z.string(),
        enabled: z.boolean(),
        status: z.string(),
        servicePrincipals: z
          .boolean()
          .describe(
            'A service principal (OAuth client credentials) may use this module; otherwise it is hidden from one',
          ),
        enterprisePrincipals: z
          .boolean()
          .describe(
            'An enterprise principal (an Enterprise-Managed Authorization access token) may use this module; otherwise it is hidden from one',
          ),
      }),
    ),
    tools: z.array(ToolRef).describe('Tools this instance serves to a caller holding every listed scope'),
    content: z
      .object({
        resources: z.boolean().describe('resources/list, resources/templates/list and resources/read are served'),
        prompts: z.boolean().describe('prompts/list and prompts/get are served'),
        completions: z.boolean().describe('completion/complete is served'),
        modules: z
          .array(z.string())
          .describe('Running modules that serve resources, resource templates, prompts and completions'),
      })
      .describe('MCP content methods served next to tools; the skills resources are always served'),
    auth: z.object({
      mode: z.enum(['required', 'optional', 'disabled']),
      resource: z.string(),
      authorizationServers: z.array(z.string()),
      protectedResourceMetadata: z.string(),
      scopesSupported: z.array(z.string()),
      ownerPinned: z
        .boolean()
        .describe('Only tokens of one configured owner are accepted (GATEWAY_OWNER_SUBJECT); the owner is never shown'),
      enterpriseManaged: z
        .object({
          issuer: z.string().describe("The gateway's own EMA authorization server issuer identifier"),
          metadata: z.string().describe('Its RFC 8414 authorization server metadata URL'),
          tokenEndpoint: z
            .string()
            .describe('Where an ID-JAG is exchanged for an access token (RFC 7523 JWT bearer grant)'),
          specRevision: z.string().describe('The MCP extension revision implemented'),
          idJagDraft: z.string().describe('The ID-JAG draft revision the validation follows'),
          entitlement: z
            .enum(['organization-registry', 'deployment-hook'])
            .describe(
              'What entitles a grant: the organization registry (an organization a current EMA admin registered and has not disabled), or a hook the deployment supplies',
            ),
          verified: z
            .literal(false)
            .describe('Not yet verified end to end with a real enterprise identity provider or MCP client'),
        })
        .nullable()
        .describe('Enterprise-Managed Authorization (EMA_ENABLED), or null when off; never lists a trusted issuer'),
    }),
    upstream: z
      .object({
        oauth: z.boolean().describe('Connections can authorize at their upstream authorization server'),
        toolApprovalRequired: z
          .boolean()
          .describe('Newly discovered upstream tools, resources and prompts stay quarantined until approved'),
        protocolVersions: z
          .array(z.string())
          .describe(
            'MCP revisions the gateway can negotiate with upstreams, era by era in the order it tries the eras (newest first within an era); a connection that last negotiated a modern revision starts in that era',
          ),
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
            directToolScopesAnyOf: ScopeSets.optional(),
          })
          .describe("How a caller's upstream tools are exposed; chosen per owner with an exposure profile"),
        content: z
          .object({
            firstPartyPrompts: z.array(z.string()).describe('Prompts the gateway itself serves'),
            firstPartyScopes: z.array(z.string()).describe('Scopes a gateway resource or prompt needs'),
            federatedScopes: z
              .array(z.string())
              .describe('Scopes an upstream resource read, prompt or completion needs (it contacts the upstream)'),
            pageSize: z.number().int().describe('Entries in one page of a resource, template or prompt list'),
            maxItemsPerList: z
              .number()
              .int()
              .describe('Upstream resources, templates or prompts stored per connection and kind at refresh'),
            maxCompletionValues: z.number().int().describe('Completion values returned for one request'),
          })
          .describe(
            'Gateway and upstream resources, templates, prompts and completions; a changed upstream item stays quarantined until approved',
          ),
      })
      .nullable()
      .describe('Upstream gateway features, or null when the gateway module is not running'),
    artifacts: z
      .object({
        enabled: z.boolean().describe('ARTIFACTS_ENABLED is on and a storage adapter is bound'),
        storage: z.enum(['r2', 'filesystem']).nullable().describe('The bound storage adapter, if any'),
        maxBytes: z.number().int().describe('Largest artifact accepted (ARTIFACTS_MAX_BYTES)'),
        maxPerOwner: z.number().int().describe('Live artifacts one owner may hold'),
        maxBytesPerOwner: z.number().int().describe('Bytes of live artifacts one owner may hold'),
        defaultTtlSeconds: z.number().int(),
        maxTtlSeconds: z.number().int(),
        pull: z.boolean().describe('Artifacts can be pulled from allowlisted transfer hosts'),
        fileTransferExtension: z
          .boolean()
          .describe('The draft MCP File Transfer extension is served (MCP_FILE_TRANSFER_ENABLED)'),
      })
      .nullable()
      .describe('The artifact gateway, or null when the gateway module is not running'),
    subscriptions: z
      .object({
        listChanged: z
          .boolean()
          .describe(
            'subscriptions/listen (2026 era only) delivers tools, prompts and resources list_changed to a caller with a change feed',
          ),
        resourceSubscriptions: z.literal(false).describe('Per-resource updates (resources.subscribe) are not served'),
        pollIntervalMs: z.number().int().describe('How often an open listen stream checks for changes'),
        maxStreamMs: z
          .number()
          .int()
          .describe('A listen stream completes after about this long; the client re-listens'),
        maxStreamsPerOwner: z
          .number()
          .int()
          .describe(
            'Listen streams one owner may hold open in one runtime instance; not a global bound, since opening a stream is also rate limited per owner across instances',
          ),
      })
      .describe('Change notifications; the 2025 era has no stream to carry them and never advertises listChanged'),
    telemetry: z.object({
      traces: z.boolean().describe('Whether this instance exports OpenTelemetry traces'),
      metrics: z
        .boolean()
        .describe('Whether it also exports MCP operation duration metrics (OTEL_METRICS_EXPORTER=otlp)'),
      logs: z.boolean().describe('Whether it exports its scrubbed log/v1 lines (OTEL_LOGS_EXPORTER=otlp)'),
      protocol: z.literal('otlp/http-json').nullable(),
    }),
    observability: z
      .object({
        schema: z.literal(DIAGNOSTICS_SCHEMA).describe('Version of the diagnostics envelope the surfaces answer with'),
        api: z.string().describe('Path prefix of the read-only diagnostics routes'),
        scope: z.string().describe('Scope every diagnostics route and observability tool needs'),
        maxWindowDays: z.number().int(),
        maxPageSize: z.number().int(),
      })
      .nullable()
      .describe(
        "Local diagnostics of the caller's own activity; null without the gateway module or with OBSERVABILITY_ENABLED off",
      ),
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

/** What a caller must hold: `scopes` (all of them), or, when present, any one set of `scopesAnyOf`. */
interface ScopeRequirement {
  scopes: string[];
  scopesAnyOf?: string[][];
}

/**
 * Up to this many enforced scopes the probe tries every subset of them (at most 256 registrations
 * per module at app construction), so every tool's requirement is exact.
 */
const MAX_PROBED_SCOPES = 8;
/**
 * Most registrations one module's probe may cost at app construction. Beyond
 * {@link MAX_PROBED_SCOPES} the probe tries the empty set, each scope, each pair and the whole set
 * (`n(n+1)/2 + 2` probes), so up to 31 enforced scopes fit; more are refused before any probe runs.
 */
const MAX_PROBES = 512;
/** Most enforced scopes an exhaustive probe (every subset) may walk. */
const MAX_EXHAUSTIVE_SCOPES = 16;

/** A synthetic principal holding exactly `scopes`, used only to ask a module what it would register. */
const probePrincipal = (scopes: readonly string[], kind: 'user' | 'enterprise' = 'user'): Principal => ({
  subject: 'capability-probe',
  clientId: 'capability-probe',
  scopes: [...scopes],
  expiresAt: 0,
  kind,
  ...(kind === 'enterprise'
    ? { enterprise: { orgId: 'capability-probe', linkId: 'capability-probe', grantId: 'capability-probe' } }
    : {}),
});

/**
 * The subsets of `scopes` the probe asks about, smallest first, each in declaration order: every
 * subset when `exhaustive` (by default up to {@link MAX_PROBED_SCOPES} scopes), else the empty set,
 * each scope, each pair and the whole set. A requirement read from the reduced subsets is exact when
 * each of its alternatives names at most two scopes; an alternative of more scopes is not listed, and
 * a tool with no smaller one is listed as needing every enforced scope, never fewer than it needs.
 * The capability tests compare both probes over the gateway with every scope enabled.
 */
function scopeSubsets(scopes: readonly string[], exhaustive = scopes.length <= MAX_PROBED_SCOPES): string[][] {
  const n = scopes.length;
  if (exhaustive) {
    if (n > MAX_EXHAUSTIVE_SCOPES) {
      throw new RangeError(`an exhaustive probe of ${n} scopes exceeds ${MAX_EXHAUSTIVE_SCOPES} scopes`);
    }
    const subsets: string[][] = [];
    for (let mask = 0; mask < 1 << n; mask++) {
      subsets.push(scopes.filter((_, index) => (mask & (1 << index)) !== 0));
    }
    return subsets.sort((a, b) => a.length - b.length);
  }
  const probes = (n * (n + 1)) / 2 + 2;
  if (probes > MAX_PROBES) {
    throw new RangeError(`a module enforcing ${n} scopes needs ${probes} probes, more than ${MAX_PROBES}`);
  }
  const subsets: string[][] = [[], ...scopes.map((scope) => [scope])];
  // Pairs in the order the exhaustive walk visits them (by the later scope, then the earlier one).
  for (let later = 1; later < n; later++) {
    for (let earlier = 0; earlier < later; earlier++)
      subsets.push([scopes[earlier] as string, scopes[later] as string]);
  }
  subsets.push([...scopes]);
  return subsets;
}

/**
 * The scope requirement read from the minimal subsets with which `present` holds: one minimal set
 * is a plain list, several are alternatives (a tool offered to a caller holding A or B).
 */
function scopeRequirement(
  subsets: readonly string[][],
  present: (held: readonly string[]) => boolean,
): ScopeRequirement {
  const minimal: string[][] = [];
  for (const subset of subsets) {
    if (present(subset) && !minimal.some((smaller) => smaller.every((scope) => subset.includes(scope)))) {
      minimal.push(subset);
    }
  }
  const [first = [], ...others] = minimal;
  if (others.length === 0) return { scopes: first };
  return { scopes: first.filter((scope) => others.every((set) => set.includes(scope))), scopesAnyOf: minimal };
}

/**
 * Names of the tools `module` registers for a caller holding `scopes`. The module contract makes
 * registration synchronous and free of I/O; one that returns a promise breaks it and is refused.
 */
function registeredTools(
  module: GatewayModule,
  services: ModuleServices,
  scopes: readonly string[],
  kind: 'user' | 'enterprise' = 'user',
): Set<string> {
  const server = new McpServer({ name: 'capability-probe', version: '0' });
  const names = new Set<string>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((...args: unknown[]) => {
    if (typeof args[0] === 'string') names.add(args[0]);
    return register(...args);
  }) as typeof server.registerTool;
  const result: unknown = module.registerTools?.(server, services, probePrincipal(scopes, kind));
  if (result instanceof Promise) {
    result.catch(() => undefined);
    throw new TypeError('registerTools returned a promise; it must register synchronously');
  }
  return names;
}

/**
 * The static tools an enabled module registers, each with the scopes it needs: the module is asked
 * what it registers for a caller holding each subset of the scopes it enforces, and a tool needs the
 * smallest subsets that list it. For a module that serves enterprise principals, it is also asked as
 * an enterprise principal holding every scope one may hold, and a tool missing then is marked
 * `enterprisePrincipals: false`. Throws when the module's registration fails, or when it enforces too
 * many scopes to probe. `exhaustive` probes every subset whatever the scope count (tests use it to
 * check the reduced probe).
 */
export function moduleTools(
  module: GatewayModule,
  services: ModuleServices,
  options: { exhaustive?: boolean } = {},
): ToolRecord[] {
  const scopes = enforcedScopes(module, services.config);
  const subsets = scopeSubsets(scopes, options.exhaustive);
  const listed = new Map(subsets.map((subset) => [subset.join(' '), registeredTools(module, services, subset)]));
  const toolsFor = (held: readonly string[]) => listed.get(held.join(' ')) ?? new Set<string>();
  const enterprise =
    module.enterprisePrincipals === true
      ? registeredTools(
          module,
          services,
          scopes.filter((scope) => ENTERPRISE_PRINCIPAL_SCOPES.includes(scope)),
          'enterprise',
        )
      : null;
  return [...toolsFor(scopes)].map((name) => ({
    name,
    module: module.id,
    ...scopeRequirement(subsets, (held) => toolsFor(held).has(name)),
    ...(enterprise && !enterprise.has(name) ? { enterprisePrincipals: false as const } : {}),
  }));
}

/** Scopes without which the module serves no direct (dynamic) tools, or null when it has none. */
function directToolScopes(module: GatewayModule, services: ModuleServices): ScopeRequirement | null {
  if (!module.dynamicTools) return null;
  const serves = (held: readonly string[]) => module.dynamicTools?.(services, probePrincipal(held)) !== undefined;
  const scopes = enforcedScopes(module, services.config);
  return serves(scopes) ? scopeRequirement(scopeSubsets(scopes), serves) : null;
}

interface ModuleContribution {
  tools: ToolRecord[];
  direct: ScopeRequirement | null;
  /** Whether the module serves resources, prompts and completions (it does so for every caller). */
  content: boolean;
}

/** Whether the module serves dynamic content; the module contract returns it for every principal. */
function servesContent(module: GatewayModule, services: ModuleServices): boolean {
  return module.dynamicContent?.(services, undefined) !== undefined;
}

/**
 * Ask one running module for its tools. A module whose registration throws (or breaks the contract)
 * contributes none instead of failing app construction: it is logged by module id and error name
 * only, and its registry entry says its tools could not be listed.
 */
function contributionOf(module: GatewayModule, services: ModuleServices): ModuleContribution | undefined {
  try {
    return {
      tools: moduleTools(module, services),
      direct: directToolScopes(module, services),
      content: servesContent(module, services),
    };
  } catch (error) {
    console.error('capability probe failed', module.id, error instanceof Error ? error.name : 'unknown');
    return undefined;
  }
}

type ExtensionRecord = Capabilities['extensions'][number];

/** One registry entry as the capability document shows it. */
function extensionView(entry: ExtensionAdapter, features: ServedFeatures): ExtensionRecord {
  const versions = nativeVersions(entry, features);
  const upstream = new Set(PROTOCOL_ERAS.map((spec) => entry.upstream[spec.era].mode));
  return {
    id: entry.id,
    enabled: versions.length > 0,
    compatibilityTools: [...entry.fallback.tools],
    stage: entry.stage,
    negotiation: entry.negotiation,
    protocolVersions: versions,
    degradesTo: entry.fallback.description,
    // The registry may treat eras differently; the document shows the least forwarding one.
    upstream: upstream.has('not-forwarded')
      ? 'not-forwarded'
      : upstream.has('translated')
        ? 'translated'
        : 'pass-through',
    ...(entry.requires ? { condition: entry.requires.condition } : {}),
    ...(entry.verified === false ? { verified: false as const } : {}),
  };
}

/** Shown in place of a module's tools when its probe failed. */
export const PROBE_FAILED_STATUS = 'its tools could not be listed';

/** Build the registry for one instance. The same inputs give the same document. */
export function describeCapabilities(inputs: CapabilityInputs): Capabilities {
  const { config, modules, services } = inputs;
  const running = modules.filter((state) => state.enabled);
  const contributions = new Map(running.map((state) => [state.module, contributionOf(state.module, services)]));
  const gateway = running.find((state) => state.module.id === GATEWAY_MODULE_ID)?.module;
  const direct = gateway ? contributions.get(gateway)?.direct : null;
  const artifactsOn = Boolean(gateway && config.artifactsEnabled && services.artifactStorage);
  const contentModules = running.filter((state) => contributions.get(state.module)?.content).map((s) => s.module.id);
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
    // Tasks are served with the gateway module (which needs a database) when MCP_TASKS_ENABLED is on;
    // the draft Files extension when artifacts are served and MCP_FILE_TRANSFER_ENABLED is on;
    // Enterprise-Managed Authorization with EMA_ENABLED, which configuration refuses without the gateway;
    // the gateway-owned MCP Apps views with MCP_APPS_ENABLED and the gateway; upstream view federation
    // with MCP_APPS_FEDERATION_ENABLED (served per request to the clients MCP_APPS_FEDERATION_CLIENTS allows).
    extensions: EXTENSION_REGISTRY.map((entry) =>
      extensionView(entry, {
        tasks: gateway !== undefined && config.mcpTasksEnabled,
        files: artifactsOn && config.fileTransferEnabled,
        ema: gateway !== undefined && config.ema !== undefined,
        apps: gateway !== undefined && config.mcpAppsEnabled,
        appsFederation: gateway !== undefined && federationLive(config),
      }),
    ),
    modules: [
      {
        id: 'skills',
        enabled: true,
        status: 'native Skills over MCP plus compatibility tools',
        servicePrincipals: true,
        enterprisePrincipals: true,
      },
      ...modules.map((state) => ({
        id: state.module.id,
        enabled: state.enabled,
        status:
          state.enabled && !contributions.get(state.module) ? `${state.status}; ${PROBE_FAILED_STATUS}` : state.status,
        servicePrincipals: state.module.servicePrincipals === true,
        enterprisePrincipals: state.module.enterprisePrincipals === true,
      })),
    ],
    tools: [
      ...DIAGNOSTICS_TOOL_NAMES.map((name) => ({ name, module: 'skills', scopes: [] })),
      ...SKILL_COMPAT_TOOL_NAMES.map((name) => ({ name, module: 'skills', scopes: [SCOPES.skillsRead] })),
      ...running.flatMap((state) => contributions.get(state.module)?.tools ?? []),
    ],
    content: {
      resources: true,
      prompts: contentModules.length > 0,
      completions: contentModules.length > 0,
      modules: contentModules,
    },
    auth: {
      mode: config.authMode,
      resource: config.resourceUrl,
      authorizationServers: [
        ...(config.signin ? [config.signin.issuer] : []),
        config.issuer,
        ...(config.ema ? [config.ema.issuer] : []),
      ],
      protectedResourceMetadata: inputs.protectedResourceMetadata,
      scopesSupported: [...inputs.scopes],
      ownerPinned: config.ownerSubject !== undefined,
      enterpriseManaged: config.ema
        ? {
            issuer: config.ema.issuer,
            metadata: `${new URL(config.resourceUrl).origin}${emaAuthorizationServerMetadataPath(config.ema)}`,
            tokenEndpoint: `${new URL(config.resourceUrl).origin}${EMA_TOKEN_PATH}`,
            specRevision: EMA_SPEC_REVISION,
            idJagDraft: ID_JAG_DRAFT,
            entitlement: gateway?.enterpriseEntitlement ?? 'organization-registry',
            verified: false,
          }
        : null,
    },
    upstream: gateway
      ? {
          oauth: true,
          toolApprovalRequired: config.upstreamRequireToolApproval,
          protocolVersions: [...UPSTREAM_PROTOCOL_VERSIONS],
          maxResultBytes: config.upstreamMaxResultBytes,
          exposure: {
            modes: [...EXPOSURE_MODES],
            defaultMode: DEFAULT_EXPOSURE_MODE,
            defaultHybridLimit: DEFAULT_HYBRID_LIMIT,
            maxHybridLimit: MAX_HYBRID_LIMIT,
            maxDirectTools: MAX_DIRECT_TOOLS,
            directToolScopes: direct?.scopes ?? [],
            ...(direct?.scopesAnyOf ? { directToolScopesAnyOf: direct.scopesAnyOf } : {}),
          },
          content: {
            firstPartyPrompts: [...FIRST_PARTY_PROMPT_NAMES],
            firstPartyScopes: [...FIRST_PARTY_CONTENT_SCOPES],
            federatedScopes: [...FEDERATED_CONTENT_SCOPES],
            pageSize: CONTENT_PAGE_SIZE,
            maxItemsPerList: MAX_CATALOG_ITEMS_PER_LIST,
            maxCompletionValues: MAX_COMPLETION_VALUES,
          },
        }
      : null,
    artifacts: gateway
      ? {
          enabled: artifactsOn,
          storage: services.artifactStorage?.kind ?? null,
          maxBytes: config.artifactsMaxBytes,
          maxPerOwner: MAX_ARTIFACTS_PER_OWNER,
          maxBytesPerOwner: MAX_ARTIFACT_BYTES_PER_OWNER,
          defaultTtlSeconds: DEFAULT_ARTIFACT_TTL_S,
          maxTtlSeconds: MAX_ARTIFACT_TTL_S,
          pull: artifactsOn && config.artifactTransferHosts.length > 0,
          fileTransferExtension: artifactsOn && config.fileTransferEnabled,
        }
      : null,
    subscriptions: {
      listChanged: running.some((state) => state.module.changeFeed !== undefined),
      resourceSubscriptions: false,
      pollIntervalMs: LISTEN_POLL_INTERVAL_MS,
      maxStreamMs: LISTEN_POLL_INTERVAL_MS * LISTEN_MAX_POLLS,
      maxStreamsPerOwner: MAX_LISTEN_STREAMS_PER_OWNER,
    },
    telemetry: config.otlp
      ? {
          traces: config.otlp.tracesUrl !== undefined,
          metrics: config.otlp.metricsUrl !== undefined,
          logs: config.otlp.logsUrl !== undefined,
          protocol: 'otlp/http-json',
        }
      : { traces: false, metrics: false, logs: false, protocol: null },
    observability:
      gateway && config.observabilityEnabled
        ? {
            schema: DIAGNOSTICS_SCHEMA,
            api: '/api/v1/observability',
            scope: SCOPES.observabilityRead,
            maxWindowDays: MAX_WINDOW_DAYS,
            maxPageSize: MAX_PAGE_SIZE,
          }
        : null,
  };
}
