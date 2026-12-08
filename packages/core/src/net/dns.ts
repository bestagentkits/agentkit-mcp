import { SafeFetchError } from './errors.js';
import { parseIPv4, parseIPv6 } from './ip.js';

/**
 * Resolves a hostname to every A and AAAA address it currently has. It must reject (or return an
 * empty list) when it cannot answer; the guard then fails closed with `dns_failed`.
 */
export type Resolver = (hostname: string) => Promise<readonly string[]>;

export interface DohResolverOptions {
  /** DNS-over-HTTPS JSON endpoint. Default `https://cloudflare-dns.com/dns-query`. */
  endpoint?: string;
  /** Per-lookup timeout covering both the A and AAAA queries. Default 5000 ms. */
  timeoutMs?: number;
  /** Underlying fetch. Default: the global `fetch`, looked up at call time. */
  fetch?: typeof fetch;
}

const RECORD_TYPES = { A: 1, AAAA: 28 } as const;
type RecordType = keyof typeof RECORD_TYPES;
const NXDOMAIN = 3;

interface DohAnswer {
  type: number;
  data: string;
}

function parseDohBody(body: unknown, type: RecordType): string[] {
  if (typeof body !== 'object' || body === null) throw new Error('DoH answer is not a JSON object');
  const { Status, Answer } = body as { Status?: unknown; Answer?: unknown };
  if (Status === NXDOMAIN) return [];
  if (Status !== 0) throw new Error(`DoH status ${String(Status)}`);
  if (Answer === undefined) return [];
  if (!Array.isArray(Answer)) throw new Error('DoH Answer is not an array');
  const addresses: string[] = [];
  for (const entry of Answer as Partial<DohAnswer>[]) {
    // CNAME and other record types in the chain are skipped; only final addresses are checked.
    if (entry?.type !== RECORD_TYPES[type]) continue;
    const data = entry.data;
    const valid = typeof data === 'string' && (type === 'A' ? parseIPv4(data) !== null : parseIPv6(data) !== null);
    if (!valid) throw new Error(`DoH returned a malformed ${type} record`);
    addresses.push(data);
  }
  return addresses;
}

/**
 * The default resolver: DNS-over-HTTPS JSON (`accept: application/dns-json`), A and AAAA in parallel.
 *
 * Advisory only. The answer is checked before the request is sent, but the runtime resolves the
 * name again when it connects, and Cloudflare Workers `fetch` cannot pin an address. A hostile
 * authoritative server can therefore answer differently between check and use (DNS rebinding).
 * The literal-address and hostname checks, redirect re-validation and network egress controls
 * remain the primary defenses.
 */
export function createDohResolver(options: DohResolverOptions = {}): Resolver {
  const endpoint = options.endpoint ?? 'https://cloudflare-dns.com/dns-query';
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!(timeoutMs > 0)) throw new RangeError('DoH timeoutMs must be a positive number');
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function query(hostname: string, type: RecordType, signal: AbortSignal): Promise<string[]> {
    const url = new URL(endpoint);
    url.searchParams.set('name', hostname);
    url.searchParams.set('type', type);
    // `manual`, not `error`: Cloudflare Workers reject `redirect: 'error'` unless the fetch_redirect_error
    // compatibility flag is set, which made every lookup fail there. A redirect is still never followed:
    // its 3xx (or opaque redirect, status 0) is not ok and fails the lookup.
    const res = await fetchImpl(url.href, { headers: { accept: 'application/dns-json' }, signal, redirect: 'manual' });
    if (!res.ok) throw new Error(`DoH HTTP ${res.status}`);
    return parseDohBody(await res.json(), type);
  }

  return async (hostname) => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const [a, aaaa] = await Promise.all([query(hostname, 'A', signal), query(hostname, 'AAAA', signal)]);
      return [...a, ...aaaa];
    } catch (cause) {
      throw new SafeFetchError('dns_failed', `DNS lookup failed for ${hostname}`, { cause });
    }
  };
}
