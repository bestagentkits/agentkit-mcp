// The limits of one preview as far as one instance of the Worker sees it. Instances share nothing, so the
// total is held by the runtime, which every portion is reserved from, and the runtime counts open
// connections over all of them in `fetch`.
import { ANSWER_MS, inTime } from './access.js';
import { PREVIEW_LIMITS, type PreviewAddress, type PreviewRuntime } from './runtime.js';

const TRACKED = 1_000;
/** How long a request waits for a place, how often it looks, and how many may wait for one preview. */
export const WAIT_MS = 10_000;
const LOOK_MS = 50;
/** How long a request waits for a shared reservation: a little longer than the reservation itself may take. */
const SHARED_MS = ANSWER_MS + 500;
const WAITERS = 100;

interface State {
  requests: number;
  webSockets: number;
  /** One entry for each request that waits, with the time after which it cannot still be there. */
  waiting: Set<{ until: number }>;
  used: number;
  allowance: number;
  reserving: Promise<boolean> | null;
}

export type Kind = 'requests' | 'webSockets';

export class Traffic {
  private readonly previews = new Map<string, State>();

  constructor(
    private readonly runtime: PreviewRuntime,
    private readonly now: () => number,
  ) {}

  private state(label: string): State {
    let state = this.previews.get(label);
    if (!state) {
      if (this.previews.size >= TRACKED) {
        for (const [key, other] of this.previews) {
          if (!other.requests && !other.webSockets && !other.waiting.size) this.previews.delete(key);
        }
      }
      state = { requests: 0, webSockets: 0, waiting: new Set(), used: 0, allowance: 0, reserving: null };
      this.previews.set(label, state);
    }
    return state;
  }

  /** A function that frees the slot, safe to call twice, or null when all are taken. */
  open(label: string, kind: Kind): (() => void) | null {
    const state = this.state(label);
    if (state[kind] >= PREVIEW_LIMITS[kind]) return null;
    state[kind]++;
    let held = true;
    return () => {
      if (held) state[kind]--;
      held = false;
    };
  }

  /**
   * As `open`, but waits up to `WAIT_MS` for a place, because an unbundled development server loads more
   * files at once than there are places. Each waiter looks with a timer of its own: a promise of another
   * request may never settle once that request was cancelled.
   */
  async whenFree(label: string, kind: Kind, signal: AbortSignal): Promise<(() => void) | null> {
    const { waiting } = this.state(label);
    // A cancelled request may never run again to take itself off the list.
    for (const other of waiting) if (other.until < this.now()) waiting.delete(other);
    if (waiting.size >= WAITERS) return null;
    const entry = { until: this.now() + 2 * WAIT_MS };
    waiting.add(entry);
    const leave = () => waiting.delete(entry);
    signal.addEventListener('abort', leave, { once: true });
    try {
      for (let waited = 0; waited < WAIT_MS && !signal.aborted; waited += LOOK_MS) {
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
        const release = this.open(label, kind);
        if (release) return release;
      }
      return null;
    } finally {
      signal.removeEventListener('abort', leave);
      leave();
    }
  }

  /** True when these bytes may pass. */
  async take(preview: PreviewAddress, capability: string, bytes: number): Promise<boolean> {
    const state = this.state(preview.label);
    if (state.used + bytes > PREVIEW_LIMITS.totalBytes) return false;
    state.used += bytes;
    let lost = 0;
    while (state.allowance < bytes) {
      state.reserving ??= this.reserve(state, preview, capability, bytes);
      const shared = state.reserving;
      // Another request may have started it, and it may never settle once that one was cancelled.
      const granted = await inTime(() => shared, SHARED_MS);
      if (granted === null && state.reserving === shared) state.reserving = null;
      if (granted === false || (granted === null && ++lost > 1)) {
        state.used -= bytes;
        return false;
      }
    }
    state.allowance -= bytes;
    return true;
  }

  /** Asks the runtime for the next portion. A grant that arrives within ANSWER_MS counts, even when nobody waits for it any more. */
  private reserve(state: State, preview: PreviewAddress, capability: string, bytes: number): Promise<boolean> {
    const amount = Math.max(PREVIEW_LIMITS.portionBytes, bytes - state.allowance);
    const reservation: Promise<boolean> = inTime(() => this.runtime.reserveTraffic(preview, capability, amount)).then(
      (answer) => {
        const granted = answer === true;
        if (granted) state.allowance += amount;
        // A newer one may have taken its place.
        if (state.reserving === reservation) state.reserving = null;
        return granted;
      },
    );
    return reservation;
  }
}
