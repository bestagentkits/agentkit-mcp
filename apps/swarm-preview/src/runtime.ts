// What the preview Worker needs from the runtime, over one service binding. The Worker holds no storage and
// no way to run commands or read files; everything that must be true across its instances is the runtime's.

export const PREVIEW_LIMITS = {
  /** Body and WebSocket message bytes, both directions, over the life of one preview. */
  totalBytes: 200 * 1024 * 1024,
  requests: 20,
  webSockets: 4,
  /** How much traffic the Worker reserves at a time. */
  portionBytes: 1024 * 1024,
} as const;

/** Internal headers of `fetch`. The Worker removes what a visitor sends under this prefix before it sets them. */
export const PREVIEW_HEADER_PREFIX = 'swarm-preview-';
export const PREVIEW_HEADERS = {
  runId: `${PREVIEW_HEADER_PREFIX}run`,
  label: `${PREVIEW_HEADER_PREFIX}label`,
  domain: `${PREVIEW_HEADER_PREFIX}domain`,
  capability: `${PREVIEW_HEADER_PREFIX}capability`,
} as const;

/** One start of a preview, as named by its address. The tag of `label` was already checked. */
export interface PreviewAddress {
  runId: string;
  label: string;
  /** The preview domain this Worker is configured with. */
  domain: string;
}

export interface PreviewSession {
  /** The port the runtime recorded at start. Used only to write `Host` and `Origin`. 1024 to 65535. */
  port: number;
  /** The random value of this preview that the sandbox demands. 16 to 128 of `A-Z a-z 0-9 _ -`. */
  capability: string;
}

export interface PreviewRuntime {
  /**
   * Trades a one-time grant for a new session.
   * Must: accept each grant once, also under concurrent calls; only within 60 seconds of its issue; only
   * for exactly this run, label and domain, while that preview is open and neither owner nor run is
   * blocked. Return a random session of 32 to 128 of `A-Z a-z 0-9 _ -`, store only its hash, keep at
   * most 2 sessions per preview, where a new session ends the oldest when two are open, and end a session 10 minutes after its last renewal. Null otherwise.
   */
  exchangeGrant(preview: PreviewAddress, grant: string): Promise<{ session: string } | null>;
  /**
   * Must: answer non-null only when the session is valid for exactly this preview and the preview is open
   * now (not closed, paused, cancelled, revoked, past its paid time or deadline, blocked or switched off).
   * A close must show here at once. Must not start a container, buy time or count as work.
   */
  checkSession(preview: PreviewAddress, session: string): Promise<PreviewSession | null>;
  /**
   * Counts traffic before the Worker passes it on.
   * Must: add `bytes` to a durable total of this preview and answer true only while the total stays within
   * `PREVIEW_LIMITS.totalBytes`, and only for the current capability of an open preview.
   */
  reserveTraffic(preview: PreviewAddress, capability: string, bytes: number): Promise<boolean>;
  /**
   * Forwards one HTTP request or WebSocket handshake to the server in the workspace. The preview and its
   * capability are in the `PREVIEW_HEADERS`; the request URL carries path and query.
   * Must: refuse a capability that is not the current one of this open preview; connect only to the port it
   * recorded itself, never to one named by the request; remove the `swarm-preview-` headers before the app
   * sees them; never repeat a request; not follow redirects; give up after a time limit of its own without
   * restarting the workspace; never start a container, buy time or count as work; keep at most
   * `PREVIEW_LIMITS.requests` requests and `PREVIEW_LIMITS.webSockets` sockets open per preview over all
   * callers. A request beyond the limit waits up to 10 seconds for a free place and is then answered 429,
   * with a bound on how many wait; a socket beyond it is answered 429 at once. Waiting must not depend on a
   * promise of another request, which may never settle once that request was cancelled. An aborted
   * `request.signal` frees the place. For a handshake it answers 101 with a `webSocket`.
   */
  fetch(request: Request): Promise<Response>;
}
