/**
 * Isolate-local admission for the public webhook receiver route (ADR 0044), checked before any D1
 * call or signature check, so a sender that is not the receiver's cannot spend the receiver's
 * database reads or its verified-delivery rate limit:
 *
 * - an id found unknown is remembered for {@link HOOK_ADMISSION.unknownTtlMs} (at most
 *   {@link HOOK_ADMISSION.maxUnknownIds} ids), so asking again costs no D1 read;
 * - each client network (an IPv4 address or an IPv6 /64) may ask for at most
 *   {@link HOOK_ADMISSION.missesPerMinute} unknown ids a minute; past that it is answered 429
 *   before the lookup;
 * - each client network may send at most {@link HOOK_ADMISSION.unverifiedPerMinute} deliveries a
 *   minute to one receiver before verification. The receiver's own `api_webhook` limit is charged
 *   only for a verified delivery, so junk from another network never blocks the real sender.
 *
 * The state lives in memory, is bounded, and is per isolate: it caps what one isolate spends, it is
 * not a global quota. Nothing in it is a secret; network keys are never logged.
 */
export const HOOK_ADMISSION = {
  unknownTtlMs: 5 * 60_000,
  maxUnknownIds: 4096,
  missesPerMinute: 30,
  unverifiedPerMinute: 600,
  maxCounters: 8192,
} as const;

const WINDOW_MS = 60_000;

export interface HookAdmission {
  /** True when `id` was found unknown recently: answer 404 without a lookup. */
  knownUnknown(id: string): boolean;
  /** True when `network` may look up another receiver id now. */
  mayLookUp(network: string): boolean;
  /** Remember an unknown id and count the miss against `network`. */
  noteUnknown(id: string, network: string): void;
  /** Count one delivery from `network` to `receiver` before verification; false when over the limit. */
  admitUnverified(receiver: string, network: string): boolean;
}

export function createHookAdmission(now: () => number): HookAdmission {
  const unknown = new Map<string, number>();
  const counters = new Map<string, { window: number; count: number }>();

  /** Insert keeping at most `max` entries: the oldest inserted go first. */
  const bounded = <V>(map: Map<string, V>, key: string, value: V, max: number) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const count = (key: string): number => {
    const window = Math.floor(now() / WINDOW_MS);
    const entry = counters.get(key);
    return entry && entry.window === window ? entry.count : 0;
  };
  const charge = (key: string) => {
    const window = Math.floor(now() / WINDOW_MS);
    bounded(counters, key, { window, count: count(key) + 1 }, HOOK_ADMISSION.maxCounters);
  };

  return {
    knownUnknown(id) {
      const until = unknown.get(id);
      if (until === undefined) return false;
      if (until > now()) return true;
      unknown.delete(id);
      return false;
    },
    mayLookUp(network) {
      return count(`miss\n${network}`) < HOOK_ADMISSION.missesPerMinute;
    },
    noteUnknown(id, network) {
      bounded(unknown, id, now() + HOOK_ADMISSION.unknownTtlMs, HOOK_ADMISSION.maxUnknownIds);
      charge(`miss\n${network}`);
    },
    admitUnverified(receiver, network) {
      const key = `unverified\n${receiver}\n${network}`;
      if (count(key) >= HOOK_ADMISSION.unverifiedPerMinute) return false;
      charge(key);
      return true;
    },
  };
}
