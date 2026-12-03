/**
 * How a destination address may be used:
 * - `public`: globally routable, always allowed.
 * - `loopback`: this host; allowed only with `allowPrivateNetworks` (the only class that may use http).
 * - `private`: RFC 1918, CGNAT, ULA and similar operator networks; allowed only with `allowPrivateNetworks`.
 * - `forbidden`: never allowed (unspecified, link-local incl. cloud metadata, multicast, reserved).
 */
export type AddressClass = 'public' | 'loopback' | 'private' | 'forbidden';

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/i;

/** Strict dotted-quad decimal (the form WHATWG URL and DNS answers produce) to a uint32, else null. */
export function parseIPv4(input: string): number | null {
  const match = IPV4.exec(input);
  if (!match) return null;
  let value = 0;
  for (const part of match.slice(1)) {
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/** An IPv6 literal (optionally bracketed, optionally with a trailing dotted quad) to 8 words, else null. */
export function parseIPv6(input: string): number[] | null {
  let s = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
  if (!s.includes(':') || s.includes('%')) return null;
  const tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  const last = s.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (v4 === null) return null;
    tail.push(v4 >>> 16, v4 & 0xffff);
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (![...head, ...rest].every((group) => HEX_GROUP.test(group))) return null;
  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 1 ? explicit !== 8 : explicit > 7) return null;
  const zeros = new Array<number>(8 - explicit).fill(0);
  return [...head.map((g) => Number.parseInt(g, 16)), ...zeros, ...rest.map((g) => Number.parseInt(g, 16)), ...tail];
}

export function classifyIPv4(n: number): AddressClass {
  const a = n >>> 24;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (a === 0) return 'forbidden'; // 0.0.0.0/8 "this network"
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && (b & 0xf0) === 16) || (a === 192 && b === 168)) return 'private'; // RFC 1918
  if (a === 100 && (b & 0xc0) === 64) return 'private'; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return 'forbidden'; // link-local, incl. 169.254.169.254 metadata
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'forbidden'; // IETF assignments, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return 'forbidden'; // 6to4 relay anycast
  if (a === 198 && (b & 0xfe) === 18) return 'forbidden'; // benchmarking
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return 'forbidden'; // TEST-NET-2/3
  if (a >= 224) return 'forbidden'; // multicast 224/4, reserved 240/4, broadcast
  return 'public';
}

function embeddedV4(high: number, low: number): AddressClass {
  return classifyIPv4(((high << 16) | low) >>> 0);
}

export function classifyIPv6(w: readonly number[]): AddressClass {
  const [w0 = 0, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0, w6 = 0, w7 = 0] = w;
  const upperZero = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0;
  if (upperZero && w5 === 0 && w6 === 0 && w7 === 0) return 'forbidden'; // ::
  if (upperZero && w5 === 0 && w6 === 0 && w7 === 1) return 'loopback'; // ::1
  if (upperZero && (w5 === 0xffff || w5 === 0)) return embeddedV4(w6, w7); // mapped / compatible
  if (w0 === 0x64 && w1 === 0xff9b) {
    if (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return embeddedV4(w6, w7); // NAT64 well-known
    return w2 === 1 ? 'private' : 'forbidden'; // 64:ff9b:1::/48 local-use NAT64
  }
  if (w0 === 0x2002) return embeddedV4(w1, w2); // 6to4
  if (w0 === 0x2001 && w1 === 0) return embeddedV4(~w6 & 0xffff, ~w7 & 0xffff); // Teredo client (obfuscated)
  if ((w0 & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 ULA
  if ((w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0) return 'forbidden'; // link-local, site-local
  if ((w0 & 0xff00) === 0xff00) return 'forbidden'; // multicast
  if (w0 === 0x2001 && (w1 < 0x200 || w1 === 0x0db8)) return 'forbidden'; // IETF assignments, documentation
  if (w0 === 0x3fff && w1 < 0x1000) return 'forbidden'; // 3fff::/20 documentation
  if ((w0 & 0xe000) !== 0x2000) return 'forbidden'; // outside 2000::/3 global unicast
  return 'public';
}

/** Classify an IPv4 or IPv6 literal; null when the input is not an IP literal. */
export function classifyIp(address: string): AddressClass | null {
  const v4 = parseIPv4(address);
  if (v4 !== null) return classifyIPv4(v4);
  const v6 = parseIPv6(address);
  return v6 === null ? null : classifyIPv6(v6);
}

/**
 * The network a client address belongs to, for per-client rate limits: an IPv4 address (also when
 * written IPv4-mapped, `::ffff:a.b.c.d`) stands for itself, an IPv6 address for its /64 prefix,
 * since one subscriber usually holds a whole /64 and could otherwise rotate through it to get a
 * fresh allowance per address. A zone index is dropped. Anything else is returned trimmed and
 * lowercased, so it still keys a limit of its own; empty input gives null.
 */
export function rateLimitNetwork(address: string): string | null {
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return null;
  const v4 = parseIPv4(trimmed);
  if (v4 !== null) return trimmed;
  const zone = trimmed.indexOf('%');
  const v6 = parseIPv6(zone === -1 ? trimmed : trimmed.slice(0, zone));
  if (v6 === null) return trimmed;
  if (v6.slice(0, 5).every((word) => word === 0) && v6[5] === 0xffff) {
    const [high = 0, low = 0] = v6.slice(6);
    return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
  }
  return `${v6
    .slice(0, 4)
    .map((word) => word.toString(16))
    .join(':')}::/64`;
}
