import type { McpServer } from '@modelcontextprotocol/server';
import {
  APPS_FEDERATION_EXTENSION_ID,
  APPS_FEDERATION_REVISION,
  registerAppsFederationExtension,
} from '../apps/apps-federation.js';
import { APPS_EXTENSION_ID, registerAppsExtension } from '../apps/mcp-apps.js';
import type { Principal } from '../auth/verifier.js';
import { EMA_EXTENSION_ID } from '../enterprise/ema-model.js';
import {
  FILE_TRANSFER_COMPAT_TOOL_NAMES,
  FILES_EXTENSION_ID,
  registerFileTransferExtension,
} from '../modules/gateway/artifact-file-meta.js';
import { createSkillsExtension, type SkillProvider } from '../skills/skill-provider.js';
import {
  registerTasksExtension,
  registerTasksRefusal,
  TASKS_EXTENSION_ID,
  type TaskAccess,
} from '../tasks/mcp-tasks.js';
import { SKILL_COMPAT_TOOL_NAMES } from '../tools/skill-compat-tools.js';
import { PROTOCOL_ERA_NAMES, PROTOCOL_ERAS, type ProtocolEra } from './eras.js';

/**
 * The extension registry: every MCP extension the gateway knows, with what it does per protocol era
 * and direction, the adapter that wires a natively served one into the SDK server, and what a peer
 * without it (or a gateway without it) gets instead. It is the only place that decides what lands in
 * `capabilities.extensions`: {@link attachExtensions} attaches the native adapters and refuses an
 * advertisement no entry declares, and the capability document lists the same entries. An extension
 * the gateway does not implement is still listed, as not supported, so neither a client nor an
 * upstream is ever told otherwise. The decisions are in ADR 0016; the compatibility matrix in
 * `docs/conformance/compatibility-matrix.json` is checked against this registry by a test.
 */

/** The Skills over MCP extension identifier. */
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** The extension's own lifecycle stage, as the MCP extensions overview states it. */
export type ExtensionStage = 'experimental' | 'beta' | 'stable';

/**
 * Where the extension is negotiated: in `capabilities.extensions` (initialize result,
 * `server/discover`, per-request client capabilities), or in OAuth authorization metadata, which
 * never appears in the MCP capabilities.
 */
export type ExtensionNegotiation = 'capabilities' | 'authorization';

/** Towards clients: served natively in that era, or not served there (the fallback applies). */
export type DownstreamMode = 'native' | 'unsupported';

/**
 * Towards upstreams: `pass-through` forwards it unchanged, `translated` maps it to what the
 * client's era expects, `not-forwarded` neither declares it upstream nor relays an upstream's
 * declaration or requests.
 */
export type UpstreamMode = 'pass-through' | 'translated' | 'not-forwarded';

export interface Treatment<Mode extends string> {
  mode: Mode;
  note: string;
}

/** What a peer without the extension gets instead. */
export interface ExtensionFallback {
  /** `tools`: compatibility tools; `core`: core protocol behavior; `none`: nothing replaces it. */
  kind: 'tools' | 'core' | 'none';
  tools: readonly string[];
  description: string;
}

/**
 * What an enabled module contributes to the adapters of one per-request server. `tasks` is the
 * gateway module's principal-bound job access, present only when `MCP_TASKS_ENABLED` is on. `files`
 * is the gateway module's artifact upload limit, present only when artifacts are served and
 * `MCP_FILE_TRANSFER_ENABLED` is on. `apps` is true when the gateway module serves its MCP Apps views
 * (`MCP_APPS_ENABLED`). `appsFederation` is true when upstream MCP Apps federation is on and the
 * caller's OAuth client is one the operator qualified (`MCP_APPS_FEDERATION_CLIENTS`).
 */
export interface ModuleExtensionDeps {
  tasks?: TaskAccess;
  files?: { maxBytes: number };
  apps?: true;
  appsFederation?: true;
}

/** What an adapter may use when it attaches to one per-request server. */
export interface AdapterDeps extends ModuleExtensionDeps {
  skills: SkillProvider;
  principalFromContext: (ctx: unknown) => Principal | undefined;
}

/** Runtime features an optional extension needs; each is on only when this instance serves it. */
export interface ServedFeatures {
  /** Durable jobs behind the Tasks extension: the gateway module (with its database) and `MCP_TASKS_ENABLED`. */
  tasks: boolean;
  /**
   * Artifact uploads behind the draft Files extension: the gateway module with an artifact store,
   * `ARTIFACTS_ENABLED` and `MCP_FILE_TRANSFER_ENABLED`.
   */
  files: boolean;
  /** Enterprise-Managed Authorization: `EMA_ENABLED` is on (which needs the gateway module). */
  ema: boolean;
  /** The gateway-owned MCP Apps views: the gateway module and `MCP_APPS_ENABLED`. */
  apps: boolean;
  /**
   * Upstream MCP Apps federation: `MCP_APPS_FEDERATION_ENABLED` (which needs `MCP_APPS_ENABLED`) and,
   * on a per-request server, a caller whose OAuth client is in `MCP_APPS_FEDERATION_CLIENTS`.
   */
  appsFederation: boolean;
}

/** No optional feature served: the registry's always-on extensions only. */
export const NO_OPTIONAL_FEATURES: ServedFeatures = {
  tasks: false,
  files: false,
  ema: false,
  apps: false,
  appsFederation: false,
};
const ALL_FEATURES: ServedFeatures = { tasks: true, files: true, ema: true, apps: true, appsFederation: true };

/**
 * The features the adapters' dependencies provide. An authorization extension never attaches to an
 * MCP server nor lands in `capabilities.extensions`, so whether one is served does not matter here.
 */
export function featuresOf(deps: ModuleExtensionDeps): ServedFeatures {
  return {
    tasks: deps.tasks !== undefined,
    files: deps.files !== undefined,
    ema: false,
    apps: deps.apps === true,
    appsFederation: deps.appsFederation === true,
  };
}

export interface ExtensionAdapter {
  id: string;
  title: string;
  stage: ExtensionStage;
  /**
   * The settings `revision` the adapter implements; null is the extension's initial revision. A
   * peer that sends a revision it does not know should not enable the extension.
   */
  revision: string | null;
  /** Where the extension is specified. */
  spec: string;
  negotiation: ExtensionNegotiation;
  downstream: Readonly<Record<ProtocolEra, Treatment<DownstreamMode>>>;
  upstream: Readonly<Record<ProtocolEra, Treatment<UpstreamMode>>>;
  fallback: ExtensionFallback;
  /**
   * The runtime feature a natively served extension needs. Without it the extension is served in no
   * era on this instance and its fallback applies; `condition` says when it is on.
   */
  requires?: { feature: keyof ServedFeatures; condition: string };
  /**
   * False while a served extension has not been verified end to end with a real client and identity
   * provider; the capability document shows it. Absent once verified (or for an extension that
   * needs no external party).
   */
  verified?: false;
  /**
   * Wires the extension into one per-request server. Required for a `capabilities` extension served
   * natively in some era; it must advertise exactly its own identifier, which
   * {@link attachExtensions} checks.
   */
  attach?: (server: McpServer, deps: AdapterDeps) => void;
  /**
   * For an optional extension whose feature is on: wires what a client of an era that is not served
   * gets instead, without advertising anything (for example a defined refusal of its methods).
   */
  refuse?: (server: McpServer, deps: AdapterDeps) => void;
}

const both = <Mode extends string>(treatment: Treatment<Mode>): Record<ProtocolEra, Treatment<Mode>> => ({
  modern: treatment,
  legacy: treatment,
});

const NOT_FORWARDED_UPSTREAM = both<UpstreamMode>({
  mode: 'not-forwarded',
  note: 'The gateway declares no extensions to upstreams and never relays an upstream declaration of it',
});

export const EXTENSION_REGISTRY: readonly ExtensionAdapter[] = [
  {
    id: SKILLS_EXTENSION_ID,
    title: 'Skills over MCP',
    stage: 'beta',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/skills/overview',
    negotiation: 'capabilities',
    downstream: {
      modern: { mode: 'native', note: 'Advertised by server/discover; skills/list, skills/get, skill:// resources' },
      legacy: {
        mode: 'native',
        note: 'Advertised in the initialize result capabilities.extensions, which the 2025-11-25 schema leaves open',
      },
    },
    upstream: both({
      mode: 'not-forwarded',
      note: "An upstream's skills are neither imported nor forwarded; the gateway serves its own built-in and SkillX catalog",
    }),
    fallback: {
      kind: 'tools',
      tools: SKILL_COMPAT_TOOL_NAMES,
      description: 'Hosts without native skills search and read the same skills with the compatibility tools',
    },
    attach: (server, deps) => createSkillsExtension(deps.skills, deps.principalFromContext).attach(server),
  },
  {
    id: TASKS_EXTENSION_ID,
    title: 'Tasks',
    stage: 'beta',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/tasks/overview',
    negotiation: 'capabilities',
    downstream: {
      modern: {
        mode: 'native',
        note: 'Advertised by server/discover; mcp_refresh_catalog answers a declaring client with a task, polled with tasks/get, tasks/update and tasks/cancel (ADR 0014)',
      },
      legacy: {
        mode: 'unsupported',
        note: 'The extension is not defined before 2026-07-28: not advertised, nor the 2025-11-25 core tasks capability; while it is on, tasks/get, tasks/update and tasks/cancel answer -32021, as a non-declaring client gets on 2026-07-28',
      },
    },
    upstream: both({
      mode: 'not-forwarded',
      note: "No tasks capability is declared upstream and a listed tool's execution.taskSupport is dropped; an upstream that requires a task answers the synchronous call with its own error",
    }),
    fallback: {
      kind: 'core',
      tools: [],
      description:
        'tools/call runs synchronously within the call deadline, with progress relay and cancellation; mcp_refresh_catalog answers with the refresh result',
    },
    requires: { feature: 'tasks', condition: 'MCP_TASKS_ENABLED is on and the gateway module runs with its database' },
    attach: (server, deps) => {
      if (deps.tasks) registerTasksExtension(server, deps.tasks);
    },
    refuse: (server) => registerTasksRefusal(server),
  },
  {
    id: FILES_EXTENSION_ID,
    title: 'File Transfer',
    // A draft outside the extensions overview's stages; the closest stage is experimental.
    stage: 'experimental',
    revision: 'draft',
    spec: 'https://github.com/modelcontextprotocol/experimental-ext-file-uploads/blob/main/specification/draft/file-uploads.md',
    negotiation: 'capabilities',
    downstream: {
      modern: {
        mode: 'native',
        note: "Advertised by server/discover with upload and maxInlineBytes; artifact_upload takes one x-mcp-file FileInput, inline (an empty file always inline) or through an upload_required round with one url target, answering the draft's errors (-32021, isError results, -32602 for requestState only), and artifact_get adds download targets for a client that declared download; several files per call and form targets are not served (ADR 0017)",
      },
      legacy: {
        mode: 'unsupported',
        note: 'The draft builds on the 2026-07-28 per-request client capabilities: not advertised in the initialize result, and artifact_upload answers a call that needs an upload target with -32021',
      },
    },
    upstream: NOT_FORWARDED_UPSTREAM,
    fallback: {
      kind: 'tools',
      tools: FILE_TRANSFER_COMPAT_TOOL_NAMES,
      description:
        'Clients without it reserve an upload with artifact_create_upload, PUT the bytes to the returned target and settle it with artifact_finalize',
    },
    requires: {
      feature: 'files',
      condition:
        'ARTIFACTS_ENABLED and MCP_FILE_TRANSFER_ENABLED are on and the gateway module runs with an artifact store',
    },
    attach: (server, deps) => {
      if (deps.files) registerFileTransferExtension(server, deps.files.maxBytes);
    },
  },
  {
    id: APPS_EXTENSION_ID,
    title: 'MCP Apps',
    stage: 'stable',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/apps/overview',
    negotiation: 'capabilities',
    downstream: {
      modern: {
        mode: 'native',
        note: "Advertised by server/discover; to a request declaring the text/html;profile=mcp-app MIME type, the gateway's own read-only views are linked from their tools' _meta.ui.resourceUri and served by resources/read under ui://agentkit-mcp/; no tool is added and tool results are unchanged (ADR 0024)",
      },
      legacy: {
        mode: 'unsupported',
        note: 'Stateless serving keeps no initialize capabilities for later requests, so no tools/list can tell the client declared it: not advertised, and no tool links a view',
      },
    },
    upstream: both({
      mode: 'not-forwarded',
      note: `Listed upstream tools drop their _meta, so no upstream ui:// resource reference reaches a host that federation does not serve; a tool its upstream marks app-only (_meta.ui.visibility without "model") is not catalogued at all, and upstream ui:// resources and templates are not federated. Upstream views reach only the hosts federation allows: qualified ones through ${APPS_FEDERATION_EXTENSION_ID}, others only with * in MCP_APPS_FEDERATION_CLIENTS (ADR 0026)`,
    }),
    fallback: {
      kind: 'core',
      tools: [],
      description: 'Hosts receive the text and structured content of tool results',
    },
    requires: { feature: 'apps', condition: 'MCP_APPS_ENABLED is on and the gateway module runs' },
    attach: (server, deps) => {
      if (deps.apps) registerAppsExtension(server);
    },
  },
  {
    id: APPS_FEDERATION_EXTENSION_ID,
    title: 'MCP Apps federation (AgentKit)',
    stage: 'experimental',
    revision: APPS_FEDERATION_REVISION,
    spec: 'https://github.com/bestagentkits/agentkit-mcp/blob/dev/docs/adr/0026-upstream-mcp-apps-federation.md',
    negotiation: 'capabilities',
    downstream: {
      modern: {
        mode: 'native',
        note: `Advertised by server/discover to a qualified host (an OAuth client in MCP_APPS_FEDERATION_CLIENTS; with * there, other MCP Apps hosts get views without this extension). To a request declaring both it and io.modelcontextprotocol/ui with text/html;profile=mcp-app, a model-visible direct tool whose upstream links a view carries _meta.ui.resourceUri set to an opaque gateway handle under ui://agentkit-mcp-upstream/<connection>/, read with resources/read under every read-time check; a tools/call the view marks with _meta["best.agentkit/view"] must stay on the handle's connection. App-only tools stay hidden and refused (ADR 0026, Option C)`,
      },
      legacy: {
        mode: 'unsupported',
        note: 'Builds on the 2026-07-28 per-request client capabilities, which stateless serving cannot recover on the 2025-11-25 era: not advertised, and no tool links an upstream view',
      },
    },
    upstream: {
      modern: {
        mode: 'translated',
        note: "An upstream tool's _meta.ui.resourceUri (or the deprecated ui/resourceUri) and visibility are catalogued within 16 KiB and joined to the fingerprint; the view is re-linked as a gateway handle, read from that one connection only, and served unchanged within 512 KiB as text/html;profile=mcp-app with a validated CSP, upstream permissions and domain dropped",
      },
      legacy: {
        mode: 'not-forwarded',
        note: 'A 2025-11-25 client gets no upstream view link, so nothing is read for it; each upstream is still read in its own era for a 2026-07-28 client',
      },
    },
    fallback: {
      kind: 'core',
      tools: [],
      description:
        "Hosts that do not qualify get no upstream view link and receive the tool's text and structured result, as without federation",
    },
    requires: {
      feature: 'appsFederation',
      condition:
        'MCP_APPS_FEDERATION_ENABLED and MCP_APPS_ENABLED are on, the gateway module runs, and the caller is an OAuth client listed in MCP_APPS_FEDERATION_CLIENTS',
    },
    verified: false,
    attach: (server, deps) => {
      if (deps.appsFederation) registerAppsFederationExtension(server);
    },
  },
  {
    id: 'io.modelcontextprotocol/events',
    title: 'Events',
    stage: 'beta',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/events/overview',
    negotiation: 'capabilities',
    downstream: both({
      mode: 'unsupported',
      note: 'Not advertised, whatever MCP_EVENTS_ENABLED says; events/* methods are unknown (ADR 0015)',
    }),
    upstream: NOT_FORWARDED_UPSTREAM,
    fallback: {
      kind: 'core',
      tools: [],
      description:
        'With MCP_EVENTS_ENABLED, a person subscribes an https endpoint under /api/v1/events and receives signed webhooks in the extension webhook wire format (ADR 0015); on the 2026 era, subscriptions/listen delivers tools, prompts and resources list_changed',
    },
  },
  {
    id: 'io.modelcontextprotocol/oauth-client-credentials',
    title: 'OAuth Client Credentials',
    stage: 'stable',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials',
    negotiation: 'authorization',
    downstream: both({
      mode: 'native',
      note: 'Service principal access tokens from the client credentials grant are accepted (ADR 0011); nothing is advertised in capabilities',
    }),
    upstream: both({
      mode: 'not-forwarded',
      note: 'Upstream connections authorize with a stored credential or the authorization code grant',
    }),
    fallback: {
      kind: 'none',
      tools: [],
      description: 'A caller without it signs in interactively with OAuth',
    },
  },
  {
    id: EMA_EXTENSION_ID,
    title: 'Enterprise-Managed Authorization',
    stage: 'stable',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization',
    negotiation: 'authorization',
    downstream: both({
      mode: 'native',
      note: "The gateway's own EMA authorization server, listed in the protected resource metadata's authorization_servers with its RFC 8414 metadata, exchanges an organization's ID-JAG (RFC 7523 JWT bearer grant) at POST /api/v1/ema/token for a gateway access token (ADR 0018); nothing is advertised in capabilities",
    }),
    upstream: both({
      mode: 'not-forwarded',
      note: 'An EMA access token never leaves the gateway; upstream connections authorize with their stored credential',
    }),
    fallback: {
      kind: 'none',
      tools: [],
      description: 'A caller signs in interactively with OAuth, or uses the client credentials grant',
    },
    requires: { feature: 'ema', condition: 'EMA_ENABLED is on (which needs the gateway module and its database)' },
    verified: false,
  },
];

/** Whether `entry` is served natively to a client of `era` on an instance serving `features`. */
function servedIn(entry: ExtensionAdapter, era: ProtocolEra, features: ServedFeatures): boolean {
  return entry.downstream[era].mode === 'native' && (!entry.requires || features[entry.requires.feature]);
}

/**
 * Identifiers that land in `capabilities.extensions` for a client of `era` (any era when undefined)
 * on an instance serving `features` (by default none of the optional ones).
 */
export function nativeExtensionIds(
  era: ProtocolEra | undefined,
  registry: readonly ExtensionAdapter[] = EXTENSION_REGISTRY,
  features: ServedFeatures = NO_OPTIONAL_FEATURES,
): ReadonlySet<string> {
  const eras = era ? [era] : PROTOCOL_ERA_NAMES;
  return new Set(
    registry
      .filter((entry) => entry.negotiation === 'capabilities')
      .filter((entry) => eras.some((name) => servedIn(entry, name, features)))
      .map((entry) => entry.id),
  );
}

/**
 * Attach every adapter served natively in `era` to `server` (an optional one only when `deps`
 * provide its feature; with the feature on and `era` not served, its `refuse` wiring instead), then
 * verify that the server advertises
 * no extension the registry does not declare native for that era. An adapter that advertises more
 * (or an SDK upgrade that adds an extension on its own) fails server construction instead of
 * overclaiming to a client.
 */
export function attachExtensions(
  server: McpServer,
  era: ProtocolEra | undefined,
  deps: AdapterDeps,
  registry: readonly ExtensionAdapter[] = EXTENSION_REGISTRY,
): void {
  const features = featuresOf(deps);
  const native = nativeExtensionIds(era, registry, features);
  for (const entry of registry) {
    if (native.has(entry.id)) {
      if (!entry.attach) throw new Error(`extension ${entry.id} is declared native but has no adapter`);
      entry.attach(server, deps);
    } else if (entry.refuse && entry.requires && features[entry.requires.feature]) {
      entry.refuse(server, deps);
    }
  }
  assertDeclaredExtensions(server, era, deps, registry);
}

/**
 * Fail when `server` advertises an extension the registry does not declare native for `era` on an
 * instance with these adapter dependencies. Run after the adapters attach and again once every
 * module registered, so nothing but an adapter can put an identifier in `capabilities.extensions`.
 */
export function assertDeclaredExtensions(
  server: McpServer,
  era: ProtocolEra | undefined,
  deps: ModuleExtensionDeps,
  registry: readonly ExtensionAdapter[] = EXTENSION_REGISTRY,
): void {
  const native = nativeExtensionIds(era, registry, featuresOf(deps));
  const advertised = Object.keys(server.server.getCapabilities().extensions ?? {});
  const undeclared = advertised.filter((id) => !native.has(id));
  if (undeclared.length > 0) {
    throw new Error(`extensions advertised without a native registry entry: ${undeclared.join(', ')}`);
  }
}

/** A `_meta` key prefix label pattern (letter first, letter or digit last). */
const LABEL = /^[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * Registry invariants, as a list of problems (empty when valid): unique identifiers with a
 * reserved-style vendor prefix, an adapter for every natively served `capabilities` extension and
 * none for the rest, compatibility tools only for a `tools` fallback.
 */
export function registryProblems(registry: readonly ExtensionAdapter[] = EXTENSION_REGISTRY): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of registry) {
    if (seen.has(entry.id)) problems.push(`${entry.id}: listed twice`);
    seen.add(entry.id);
    const slash = entry.id.indexOf('/');
    const prefix = slash > 0 ? entry.id.slice(0, slash).split('.') : [];
    const name = entry.id.slice(slash + 1);
    if (prefix.length < 2 || !prefix.every((label) => LABEL.test(label)) || !/^[A-Za-z0-9][\w.-]*$/.test(name)) {
      problems.push(`${entry.id}: not a prefixed extension identifier`);
    }
    const native = nativeExtensionIds(undefined, [entry], ALL_FEATURES).size > 0;
    if (native && !entry.attach) problems.push(`${entry.id}: native without an adapter`);
    if (!native && entry.attach) problems.push(`${entry.id}: has an adapter but is never served natively`);
    if ((entry.fallback.kind === 'tools') !== entry.fallback.tools.length > 0) {
      problems.push(`${entry.id}: compatibility tools must match a tools fallback`);
    }
  }
  return problems;
}

/** The revisions in which an extension is served natively on an instance serving `features`, newest first. */
export function nativeVersions(entry: ExtensionAdapter, features: ServedFeatures = NO_OPTIONAL_FEATURES): string[] {
  return PROTOCOL_ERAS.filter((spec) => servedIn(entry, spec.era, features)).flatMap((spec) => [...spec.versions]);
}
