import type { Resolver } from './dns.js';
import { describeTarget, SafeFetchError } from './errors.js';
import { type AddressClass, classifyIp } from './ip.js';

/**
 * The gateway's own MCP zones. Calling them from an upstream connection would recurse into this
 * gateway, so they are denied by default. Each entry matches the host itself and every subdomain.
 */
export const DEFAULT_DENIED_HOST_SUFFIXES: readonly string[] = ['mcp.agentkit.best', 'staging.mcp.agentkit.best'];

export interface DestinationPolicy {
  /**
   * Operator opt-in for self-hosted development only; never enable it on a hosted, multi-user
   * deployment. When true, loopback and private destinations (RFC 1918, CGNAT, ULA, `localhost`,
   * `*.local`, `*.internal`, `*.home.arpa`, single-label hosts) are allowed and plain `http` is
   * accepted for loopback hosts only. Link-local and cloud metadata addresses, multicast, reserved
   * ranges and denied host suffixes stay blocked regardless.
   */
  allowPrivateNetworks?: boolean;
  /**
   * Host suffixes that are always refused (the host itself and its subdomains). Replaces
   * {@link DEFAULT_DENIED_HOST_SUFFIXES}; spread the default to extend it instead.
   */
  deniedHostSuffixes?: readonly string[];
  /**
   * Optional DNS check used by {@link assertPublicDestination}: every resolved address must pass the
   * same IP checks. Advisory, with a time-of-check/time-of-use gap; see `createDohResolver`.
   */
  resolver?: Resolver;
  /** When set, the only hosts allowed, lower case and exact; every other rule still applies. */
  onlyHosts?: readonly string[];
}

type HostClass = AddressClass | 'denied';

function normalizeSuffix(suffix: string): string {
  return suffix.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
}

function isUnder(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function classifyHost(hostname: string, policy: DestinationPolicy): HostClass {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  const ip = classifyIp(host);
  if (ip !== null) return ip;
  const denied = (policy.deniedHostSuffixes ?? DEFAULT_DENIED_HOST_SUFFIXES).map(normalizeSuffix).filter(Boolean);
  if (denied.some((suffix) => isUnder(host, suffix))) return 'denied';
  if (isUnder(host, 'localhost')) return 'loopback';
  if (!host.includes('.')) return 'private';
  if (['local', 'internal', 'home.arpa'].some((suffix) => isUnder(host, suffix))) return 'private';
  return 'public';
}

function permits(cls: HostClass, policy: DestinationPolicy): boolean {
  if (cls === 'public') return true;
  if (cls === 'loopback' || cls === 'private') return policy.allowPrivateNetworks === true;
  return false;
}

/**
 * Whether a resolved IP address is an allowed connection target under `policy`: the same rule
 * {@link assertPublicDestination} applies to DNS answers. Runtimes that control their own sockets
 * (the Node adapter) check the address they actually connect to with it, which closes the gap
 * between the DNS check and the connection. Malformed addresses are refused.
 */
export function isPermittedAddress(address: string, policy: Pick<DestinationPolicy, 'allowPrivateNetworks'>): boolean {
  const cls = classifyIp(address.replace(/^\[|\]$/g, ''));
  return cls !== null && permits(cls, policy);
}

function parseUrl(input: string | URL): URL {
  try {
    return new URL(input);
  } catch {
    throw new SafeFetchError('blocked_destination', 'destination is not a valid absolute URL');
  }
}

function checkUrl(input: string | URL, policy: DestinationPolicy): { url: URL; cls: HostClass } {
  const url = parseUrl(input);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SafeFetchError('insecure_scheme', `scheme ${url.protocol} is not allowed; use https`);
  }
  if (url.username || url.password) {
    throw new SafeFetchError('blocked_destination', `destination ${describeTarget(url)} must not embed credentials`);
  }
  if (policy.onlyHosts && !policy.onlyHosts.includes(url.hostname.replace(/\.$/, ''))) {
    throw new SafeFetchError(
      'blocked_destination',
      `destination ${describeTarget(url)} is not one of the servers this client may use`,
    );
  }
  const cls = classifyHost(url.hostname, policy);
  if (!permits(cls, policy)) {
    throw new SafeFetchError('blocked_destination', `destination ${describeTarget(url)} is not allowed (${cls})`);
  }
  if (url.protocol === 'http:' && cls !== 'loopback') {
    throw new SafeFetchError('insecure_scheme', `destination ${describeTarget(url)} must use https`);
  }
  return { url, cls };
}

/**
 * Synchronous checks on a destination URL: https only (http only for loopback with
 * `allowPrivateNetworks`), no embedded credentials, no private or reserved IP literals, no local,
 * single-label or denied hostnames. Returns the parsed URL; throws {@link SafeFetchError}. It does
 * not consult `policy.resolver`; use {@link assertPublicDestination} for the DNS check.
 */
export function assertPublicUrl(input: string | URL, policy: DestinationPolicy = {}): URL {
  return checkUrl(input, policy).url;
}

/**
 * {@link assertPublicUrl} plus, when `policy.resolver` is set and the host is a public name, a DNS
 * check that every resolved address is allowed. Resolver failure or an empty answer fails closed
 * with `dns_failed`. The check is advisory: the runtime resolves again when it connects.
 */
export async function assertPublicDestination(input: string | URL, policy: DestinationPolicy = {}): Promise<URL> {
  const { url, cls } = checkUrl(input, policy);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!policy.resolver || cls !== 'public' || classifyIp(host) !== null) return url;
  let addresses: readonly string[];
  try {
    addresses = await policy.resolver(host.replace(/\.+$/, ''));
  } catch (cause) {
    throw new SafeFetchError('dns_failed', `DNS lookup failed for ${describeTarget(url)}`, { cause });
  }
  if (addresses.length === 0) throw new SafeFetchError('dns_failed', `${describeTarget(url)} has no addresses`);
  for (const address of addresses) {
    const resolved = classifyIp(address);
    if (resolved === null)
      throw new SafeFetchError('dns_failed', `${describeTarget(url)} resolved to a malformed address`);
    if (!permits(resolved, policy)) {
      throw new SafeFetchError('blocked_destination', `${describeTarget(url)} resolves to a ${resolved} address`);
    }
  }
  return url;
}
