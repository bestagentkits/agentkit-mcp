import type { ProtocolEra } from './eras.js';

/**
 * How the gateway bridges a client of one protocol era and an upstream of another where it proxies
 * (tools, resources, prompts and completions of connected MCP servers). The gateway is never a
 * transparent relay: each upstream operation is a separate client session in the upstream's own era,
 * and the answer is rebuilt for the client's era. These rules record what crosses and how; each
 * names the tests that hold it, and the compatibility matrix in
 * `docs/conformance/compatibility-matrix.json` must list exactly these rules (a test checks both).
 */

/**
 * `translated`: rebuilt or mapped for the other side. `passed-through`: forwarded unchanged.
 * `dropped`: removed without an error. `refused`: answered with an error that names the reason.
 */
export type BridgeTreatment = 'translated' | 'passed-through' | 'dropped' | 'refused';

export interface BridgeRule {
  id: string;
  subject: string;
  treatment: BridgeTreatment;
  /** Client eras the rule applies to. */
  clientEras: readonly ProtocolEra[];
  /** Upstream eras the rule applies to. */
  upstreamEras: readonly ProtocolEra[];
  description: string;
  /** Repository paths of the tests that hold the rule. */
  evidence: readonly string[];
}

const ALL: readonly ProtocolEra[] = ['modern', 'legacy'];
const UPSTREAM_ERA_TEST = 'packages/core/test/upstream/upstream-era.test.ts';
const MIXED_ERA_TEST = 'packages/core/test/gateway/gateway-mixed-era.test.ts';
const APP_ONLY_TEST = 'packages/core/test/gateway/gateway-app-only.test.ts';
const APPS_FEDERATION_TEST = 'packages/core/test/gateway/gateway-apps-federation.test.ts';

export const PROTOCOL_BRIDGE: readonly BridgeRule[] = [
  {
    id: 'upstream-era-selection',
    subject: 'Upstream protocol era',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'Each upstream is spoken to in its own era, whatever the client speaks: the legacy handshake first, the pinned modern revision when the upstream last negotiated it or refuses the handshake with a JSON-RPC error (-32022 naming it, or an error naming no revision in an HTTP 400, 404 or 200), and back to legacy when a pinned discovery is refused the same way. Authentication refusals, 5xx and transport failures never trigger it. At most one fallback per operation; a refusal answered directly is refunded to a call allowance, a legacy fallback session sends no standalone stream GET, and a call stores the era that worked on the connection.',
    evidence: [UPSTREAM_ERA_TEST, MIXED_ERA_TEST],
  },
  {
    id: 'upstream-version-unsupported',
    subject: 'Upstream with no shared revision',
    treatment: 'refused',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'An upstream that opens no session and whose -32022 refusals name only revisions the upstream client cannot negotiate (the pinned modern revision and every legacy revision the SDK client accepts) fails the operation with protocol_error naming the revisions it offered and the ones the gateway can negotiate. A failure after a session opened is reported as it is.',
    evidence: [UPSTREAM_ERA_TEST],
  },
  {
    id: 'tool-definitions',
    subject: 'Listed upstream tool definitions',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'Rebuilt for the client: free text scrubbed and capped, x-mcp-header annotations, outputSchema, icons, execution (task support) and the upstream _meta dropped, annotations reduced to the cautionary hints, and the gateway provenance _meta added. A tool its upstream marks app-only (MCP Apps _meta.ui.visibility present without "model") is never catalogued, so it is not listed, searched, routed or callable, and a call by its name is refused as an unknown tool. With MCP_APPS_FEDERATION_ENABLED, a qualified host\'s 2026-07-28 request also sees an upstream view link translated to an opaque gateway handle in _meta.ui (ADR 0026).',
    evidence: ['packages/core/test/gateway/direct-tools.test.ts', MIXED_ERA_TEST, APP_ONLY_TEST, APPS_FEDERATION_TEST],
  },
  {
    id: 'tool-results',
    subject: 'Tool call results',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      "Projected per client era by the SDK (on the 2025 era a non-object structuredContent is wrapped). Protocol-reserved _meta keys of the upstream hop (any io.modelcontextprotocol/ or other reserved prefix, progressToken and trace context) are dropped, so the upstream's serverInfo never reads as the gateway's; other _meta keys pass through.",
    evidence: [UPSTREAM_ERA_TEST, MIXED_ERA_TEST],
  },
  {
    id: 'request-meta',
    subject: 'Client request _meta and capabilities',
    treatment: 'dropped',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      "The client's _meta (its capabilities, identity, extensions, progress token and vendor keys) is not forwarded. The gateway sends its own client identity with empty client capabilities, a progress token of its own when it relays progress, and a traceparent naming its upstream span.",
    evidence: [UPSTREAM_ERA_TEST, MIXED_ERA_TEST],
  },
  {
    id: 'server-to-client-requests',
    subject: 'Sampling, elicitation, roots and multi round-trip input',
    treatment: 'refused',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'The gateway declares no client capabilities upstream, so a conformant upstream asks for none; a legacy server-to-client request or a 2026 input_required result has no handler and fails the operation instead of reaching the client.',
    evidence: [UPSTREAM_ERA_TEST],
  },
  {
    id: 'mcp-param-headers',
    subject: 'x-mcp-header and Mcp-Param-* headers',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ['modern'],
    description:
      'Clients never see the annotation, so they send no Mcp-Param-* header. Towards a 2026 upstream that requires one, the SDK client re-lists the tool after the HeaderMismatch refusal and mirrors the argument, inside the call allowance; the refused attempt ran nothing.',
    evidence: ['packages/core/test/gateway/direct-tools.test.ts', UPSTREAM_ERA_TEST],
  },
  {
    id: 'progress',
    subject: 'Progress notifications',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      "Relayed to the client's own progress token only when it sent one: strictly increasing, throttled, capped in number, messages scrubbed of credentials and hidden characters.",
    evidence: [
      'packages/core/test/upstream/upstream-client.test.ts',
      'packages/core/test/gateway/gateway-call-safety.test.ts',
    ],
  },
  {
    id: 'cancellation',
    subject: 'Cancellation',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'A cancelled client request aborts the in-flight upstream HTTP request; a write whose outcome is then unknown is reported as such and never repeated.',
    evidence: [
      'packages/core/test/upstream/upstream-client.test.ts',
      'packages/core/test/gateway/gateway-outcome.test.ts',
    ],
  },
  {
    id: 'list-changed',
    subject: 'list_changed notifications',
    treatment: 'translated',
    clientEras: ['modern'],
    upstreamEras: ALL,
    description:
      "An upstream's tools list_changed during a call marks the catalog stale for the next refresh. Clients learn of catalog changes from the gateway's own change counters over subscriptions/listen, on the 2026 era only; the 2025 era never advertises listChanged.",
    evidence: [
      'packages/core/test/upstream/upstream-client.test.ts',
      'packages/core/test/gateway/gateway-listen.test.ts',
    ],
  },
  {
    id: 'resource-uris',
    subject: 'Resource and template URIs',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'Upstream resource URIs and templates are wrapped in agentkit-mcp:// URIs bound to the connection, and unwrapped only for catalogued items or expansions of catalogued templates. Resources and templates with a ui: URI (MCP Apps views) are neither catalogued nor served.',
    evidence: [
      'packages/core/test/gateway/resource-uris.test.ts',
      'packages/core/test/gateway/gateway-content.test.ts',
      APP_ONLY_TEST,
    ],
  },
  {
    id: 'pagination',
    subject: 'Pagination cursors',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      'Lists are paged by gateway cursors over the stored catalog; an upstream cursor never reaches the client, and a repeated upstream cursor fails the refresh.',
    evidence: [
      'packages/core/test/gateway/content-listing-budget.test.ts',
      'packages/core/test/upstream/upstream-client.test.ts',
    ],
  },
  {
    id: 'cache-hints',
    subject: 'Cache hints',
    treatment: 'dropped',
    clientEras: ['modern'],
    upstreamEras: ALL,
    description:
      "An upstream's ttlMs and cacheScope are dropped; every cacheable gateway answer is private with ttlMs 0.",
    evidence: ['packages/core/test/gateway/gateway-content.test.ts'],
  },
  {
    id: 'trace-context',
    subject: 'Trace context',
    treatment: 'translated',
    clientEras: ALL,
    upstreamEras: ALL,
    description: 'traceparent is continued and re-issued for the upstream span; tracestate and baggage are dropped.',
    evidence: ['packages/core/test/telemetry-propagation.test.ts'],
  },
  {
    id: 'upstream-extensions',
    subject: 'Upstream extensions',
    treatment: 'dropped',
    clientEras: ALL,
    upstreamEras: ALL,
    description:
      "An upstream's capabilities.extensions are never stored, relayed or advertised; the gateway advertises only its own registry, so an upstream's Skills, Apps or Tasks support never reads as the gateway's.",
    evidence: [UPSTREAM_ERA_TEST, MIXED_ERA_TEST],
  },
];
