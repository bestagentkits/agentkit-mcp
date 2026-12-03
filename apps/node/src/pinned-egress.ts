import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { type DestinationPolicy, isPermittedAddress, SafeFetchError } from '@agentkit-mcp/core';
import { Agent, fetch as undiciFetch } from 'undici';

/** Error code a refused connect-time lookup carries, so the fetch wrapper can recognise it. */
const EGRESS_BLOCKED = 'EGRESS_BLOCKED';

type EgressPolicy = Pick<DestinationPolicy, 'allowPrivateNetworks'>;

/**
 * A `lookup` for sockets that resolves the host and refuses the connection when any resolved
 * address is outside `policy` (loopback, private, link-local, cloud metadata, reserved). The socket
 * connects only to the addresses checked here, so a hostname cannot pass the gateway's DNS check
 * with a public answer and then connect to a private one.
 */
export function createGuardedLookup(policy: EgressPolicy, base: BaseLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    base(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      if (addresses.length === 0) {
        callback(egressError(`${hostname} has no addresses`), '', 0);
        return;
      }
      if (addresses.some((entry) => !isPermittedAddress(entry.address, policy))) {
        callback(egressError(`${hostname} resolves to an address the egress policy refuses`), '', 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else {
        const [first] = addresses as [LookupAddress];
        callback(null, first.address, first.family);
      }
    });
  };
}

type LookupAllCallback = (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void;

/** The resolver behind the guarded lookup: `dns.lookup` with `all: true` by default. */
export type BaseLookup = (hostname: string, options: { all: true }, callback: LookupAllCallback) => void;

function egressError(message: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = EGRESS_BLOCKED;
  return error;
}

export interface PinnedFetch {
  /** A `fetch` whose every connection goes through {@link createGuardedLookup}. */
  fetch: typeof fetch;
  /** Closes pooled connections. */
  close(): Promise<void>;
}

/**
 * The underlying fetch the Node adapter hands to the gateway's SSRF guard. The guard still checks
 * every URL and DNS answer first; this adds the connect-time check that pins the connection to an
 * allowed address, which Workers cannot do. A refused connection surfaces as a
 * `blocked_destination` {@link SafeFetchError}.
 */
export function createPinnedFetch(policy: EgressPolicy, options: { lookup?: BaseLookup } = {}): PinnedFetch {
  const agent = new Agent({ connect: { lookup: createGuardedLookup(policy, options.lookup) } });
  const pinned = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    try {
      // undici's fetch and the global one share the WHATWG contract; the casts bridge their
      // separately declared types.
      return (await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
        ...(init as Parameters<typeof undiciFetch>[1]),
        dispatcher: agent,
      })) as unknown as Response;
    } catch (error) {
      if (isEgressBlocked(error)) {
        throw new SafeFetchError(
          'blocked_destination',
          `${target(input)} resolves to an address the egress policy refuses`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
  };
  return { fetch: pinned as typeof fetch, close: () => agent.close() };
}

/** `scheme://host[:port]` of the request, never its path, query or credentials. */
function target(input: Parameters<typeof fetch>[0]): string {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'upstream';
  }
}

function isEgressBlocked(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if ((current as NodeJS.ErrnoException).code === EGRESS_BLOCKED) return true;
    current = current.cause;
  }
  return false;
}
