// The one-label address of a preview: `<run id, 32 hex>-<10 random><20 tag>`, 63 characters. The tag is a
// keyed hash over the two other parts, checked before anything is looked up, so that an invented address
// reaches no stored object. The address is not a secret and opens nothing by itself.

/** Lowercase base32: every character is safe in a host name. */
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const RUN = /^[0-9a-f]{32}$/;
/** Also the source of the frame page's own check. */
export const LABEL_PATTERN = '^([0-9a-f]{32})-([a-z2-7]{10})([a-z2-7]{20})$';
const LABEL = new RegExp(LABEL_PATTERN);

export const MIN_KEY_LENGTH = 32;
/** Random bytes that `mintLabel` needs: 10 characters of 5 bits each. */
export const RANDOM_BYTES = 7;

export type Host =
  | { kind: 'bare' }
  | { kind: 'frame' }
  | { kind: 'app'; label: string; runId: string }
  | { kind: 'refused' };

function base32(bytes: Uint8Array, length: number): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += ALPHABET[(value >>> bits) & 31];
    }
  }
  return out;
}

async function tag(key: string, runId: string, random: string): Promise<string> {
  if (key.length < MIN_KEY_LENGTH) throw new Error('The preview label key is too short.');
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const mac = await crypto.subtle.sign('HMAC', hmac, encoder.encode(`swarm-preview-label:v1\n${runId}\n${random}`));
  return base32(new Uint8Array(mac), 20);
}

/** Compares without stopping at the first difference. Both sides have a fixed length. */
function same(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** A new address for one start of a preview. `random` must be fresh from a secure source each time. */
export async function mintLabel(runId: string, random: Uint8Array, key: string): Promise<string> {
  if (!RUN.test(runId)) throw new Error('A run id is 32 lowercase hex digits.');
  if (random.length < RANDOM_BYTES) throw new Error(`A label needs ${RANDOM_BYTES} random bytes.`);
  const part = base32(random, 10);
  return `${runId}-${part}${await tag(key, runId, part)}`;
}

/** What a host name stands for. Everything that does not fit exactly is refused, the `api` names included. */
export async function parseHost(host: string, domain: string, key: string): Promise<Host> {
  if (host === domain) return { kind: 'bare' };
  if (!host.endsWith(`.${domain}`)) return { kind: 'refused' };
  const label = host.slice(0, -domain.length - 1);
  if (label === 'open') return { kind: 'frame' };
  const match = LABEL.exec(label);
  if (!match) return { kind: 'refused' };
  const [, runId, random, given] = match as unknown as [string, string, string, string];
  if (!same(given, await tag(key, runId, random))) return { kind: 'refused' };
  return { kind: 'app', label, runId };
}
