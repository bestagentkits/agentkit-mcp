import type { McpServer } from '@modelcontextprotocol/server';
import type { Principal } from '../auth/verifier.js';
import { createSkillsExtension, type SkillProvider } from '../skills/skill-provider.js';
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

/** What an adapter may use when it attaches to one per-request server. */
export interface AdapterDeps {
  skills: SkillProvider;
  principalFromContext: (ctx: unknown) => Principal | undefined;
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
   * Wires the extension into one per-request server. Required for a `capabilities` extension served
   * natively in some era; it must advertise exactly its own identifier, which
   * {@link attachExtensions} checks.
   */
  attach?: (server: McpServer, deps: AdapterDeps) => void;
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
    id: 'io.modelcontextprotocol/tasks',
    title: 'Tasks',
    stage: 'beta',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/tasks/overview',
    negotiation: 'capabilities',
    downstream: both({
      mode: 'unsupported',
      note: 'Not advertised, and neither is the 2025-11-25 core tasks capability; tasks/* methods are unknown',
    }),
    upstream: both({
      mode: 'not-forwarded',
      note: "No tasks capability is declared upstream and a listed tool's execution.taskSupport is dropped; an upstream that requires a task answers the synchronous call with its own error",
    }),
    fallback: {
      kind: 'core',
      tools: [],
      description: 'tools/call runs synchronously within the call deadline, with progress relay and cancellation',
    },
  },
  {
    id: 'io.modelcontextprotocol/ui',
    title: 'MCP Apps',
    stage: 'stable',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/apps/overview',
    negotiation: 'capabilities',
    downstream: both({ mode: 'unsupported', note: 'Not advertised; the gateway serves no ui:// resources' }),
    upstream: both({
      mode: 'not-forwarded',
      note: 'Listed upstream tools drop their _meta, so no ui:// resource reference reaches a host',
    }),
    fallback: {
      kind: 'core',
      tools: [],
      description: 'Hosts receive the text and structured content of tool results',
    },
  },
  {
    id: 'io.modelcontextprotocol/events',
    title: 'Events',
    stage: 'beta',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/events/overview',
    negotiation: 'capabilities',
    downstream: both({ mode: 'unsupported', note: 'Not advertised; events/* methods are unknown' }),
    upstream: NOT_FORWARDED_UPSTREAM,
    fallback: {
      kind: 'core',
      tools: [],
      description:
        'On the 2026 era, subscriptions/listen delivers tools, prompts and resources list_changed; there is no event payload',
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
    id: 'io.modelcontextprotocol/enterprise-managed-authorization',
    title: 'Enterprise-Managed Authorization',
    stage: 'stable',
    revision: null,
    spec: 'https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization',
    negotiation: 'authorization',
    downstream: both({
      mode: 'unsupported',
      note: 'The authorization server does not accept ID-JAG grants for this resource',
    }),
    upstream: NOT_FORWARDED_UPSTREAM,
    fallback: {
      kind: 'none',
      tools: [],
      description: 'A caller signs in interactively with OAuth, or uses the client credentials grant',
    },
  },
];

/** Identifiers that land in `capabilities.extensions` for a client of `era` (any era when undefined). */
export function nativeExtensionIds(
  era: ProtocolEra | undefined,
  registry: readonly ExtensionAdapter[] = EXTENSION_REGISTRY,
): ReadonlySet<string> {
  const eras = era ? [era] : PROTOCOL_ERA_NAMES;
  return new Set(
    registry
      .filter((entry) => entry.negotiation === 'capabilities')
      .filter((entry) => eras.some((name) => entry.downstream[name].mode === 'native'))
      .map((entry) => entry.id),
  );
}

/**
 * Attach every adapter served natively in `era` to `server`, then verify that the server advertises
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
  const native = nativeExtensionIds(era, registry);
  for (const entry of registry) {
    if (!native.has(entry.id)) continue;
    if (!entry.attach) throw new Error(`extension ${entry.id} is declared native but has no adapter`);
    entry.attach(server, deps);
  }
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
    const native = nativeExtensionIds(undefined, [entry]).size > 0;
    if (native && !entry.attach) problems.push(`${entry.id}: native without an adapter`);
    if (!native && entry.attach) problems.push(`${entry.id}: has an adapter but is never served natively`);
    if ((entry.fallback.kind === 'tools') !== entry.fallback.tools.length > 0) {
      problems.push(`${entry.id}: compatibility tools must match a tools fallback`);
    }
  }
  return problems;
}

/** The revisions in which an extension is served natively, newest first. */
export function nativeVersions(entry: ExtensionAdapter): string[] {
  return PROTOCOL_ERAS.filter((spec) => entry.downstream[spec.era].mode === 'native').flatMap((spec) => [
    ...spec.versions,
  ]);
}
