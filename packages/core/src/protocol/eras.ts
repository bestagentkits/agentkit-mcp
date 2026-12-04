/**
 * The MCP protocol eras the gateway speaks, in one place. The served revisions in the capability
 * document, the `server_info` summary and the order in which the upstream client tries eras all
 * derive from {@link PROTOCOL_ERAS}, so adding or retiring a revision is a change here and in its
 * tests, not a search for literals. The decisions are in ADR 0016.
 */

/**
 * `modern`: revisions that carry version, identity and client capabilities in every request's
 * `_meta` (2026-07-28 and later). `legacy`: revisions that open with an `initialize` handshake
 * (2025-11-25 and earlier).
 */
export type ProtocolEra = 'modern' | 'legacy';

export const PROTOCOL_ERA_NAMES: readonly ProtocolEra[] = ['modern', 'legacy'];

export interface EraSpec {
  era: ProtocolEra;
  /** Revisions of this era the gateway serves downstream, newest first. */
  versions: readonly string[];
  /** How a peer of this era learns capabilities. */
  discovery: 'server/discover' | 'initialize';
  /** How the gateway serves a client of this era. */
  downstream: string;
  /** When the gateway speaks this era to an upstream. */
  upstream: string;
}

export const PROTOCOL_ERAS: readonly EraSpec[] = [
  {
    era: 'modern',
    versions: ['2026-07-28'],
    discovery: 'server/discover',
    downstream: 'Served statelessly per request; capabilities and extensions are answered by server/discover',
    upstream:
      'Pinned when the upstream refuses the legacy handshake with UnsupportedProtocolVersion (-32022) naming this revision, or when it last negotiated this revision',
  },
  {
    era: 'legacy',
    versions: ['2025-11-25'],
    discovery: 'initialize',
    downstream: 'initialize served statelessly, without Mcp-Session-Id; extensions ride on capabilities.extensions',
    upstream: 'The first handshake tried with every upstream that has not last negotiated a modern revision',
  },
];

function eraSpec(era: ProtocolEra): EraSpec {
  const spec = PROTOCOL_ERAS.find((entry) => entry.era === era);
  if (!spec) throw new Error(`no protocol era ${era}`);
  return spec;
}

/** Every revision the gateway serves downstream, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = PROTOCOL_ERAS.flatMap((spec) => spec.versions);

/** The revision the upstream client pins when it speaks the modern era. */
export const UPSTREAM_MODERN_VERSION: string = eraSpec('modern').versions[0] ?? '';

/** The era of a revision the gateway serves, or undefined for any other string. */
export function eraOfVersion(version: string | null | undefined): ProtocolEra | undefined {
  if (!version) return undefined;
  return PROTOCOL_ERAS.find((spec) => spec.versions.includes(version))?.era;
}

/**
 * The eras to try with one upstream, in order, given the revision it last negotiated (stored on the
 * connection after a test or refresh). Legacy comes first unless that revision was modern: every
 * upstream that answered before this design keeps its handshake and request count, and the second
 * era is tried only when the first one is refused as an era mismatch.
 */
export function upstreamEraOrder(lastNegotiated: string | null | undefined): readonly [ProtocolEra, ProtocolEra] {
  return eraOfVersion(lastNegotiated) === 'modern' ? ['modern', 'legacy'] : ['legacy', 'modern'];
}
