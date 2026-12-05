/**
 * Tells the requests of one upstream operation apart so a refused resume can be attributed. The MCP
 * SDK resumes a broken POST response stream (one of the operation's own) and reconnects the
 * standalone background stream the same way: a GET carrying `Last-Event-ID`, the id of the last
 * event it took from that stream. Only the latest such id of each stream is remembered, so memory
 * grows with the number of streams, never with the number of events.
 */

/** A non-`id` line longer than this is cut to this many characters; only its field name matters. */
export const MAX_PENDING_LINE = 64;

/** Header values lose surrounding spaces and tabs, so ids are compared the same way. */
function asHeaderValue(id: string): string {
  return id.replace(/^[\t ]+|[\t ]+$/g, '');
}

/**
 * The ids the SDK may resume one stream with. Its parser may or may not carry an event's id over
 * to later events that name none, so both readings are kept: the id of the last dispatched event
 * that named one itself, and the last id the SSE spec's last-event-id buffer held at a dispatch.
 * An empty id (which resets the buffer) is never sent as `Last-Event-ID`, so it never replaces one.
 */
export class StreamIds {
  private named: string | undefined;
  private carried: string | undefined;

  commit(named: string | undefined, carried: string): void {
    const own = named === undefined ? '' : asHeaderValue(named);
    if (own !== '') this.named = own;
    const buffered = asHeaderValue(carried);
    if (buffered !== '') this.carried = buffered;
  }

  has(id: string): boolean {
    return id === this.named || id === this.carried;
  }
}

/**
 * Reads the event ids of one event stream as the SSE spec parses them, without holding its data:
 * lines end at CR, LF or CRLF (also when split across chunks), an event is dispatched at an empty
 * line and only when it carried data, an `id` value containing NUL is ignored, and a stream that
 * ends mid-event dispatches nothing. Each dispatched event's ids go to every sink.
 */
export class EventIdScanner {
  private pending = '';
  private afterCR = false;
  private eventId: string | undefined;
  private carried = '';
  private hasData = false;

  constructor(private readonly sinks: readonly StreamIds[]) {}

  /** Scan the next decoded chunk. */
  push(chunk: string): void {
    let text = chunk;
    // A CRLF split across chunks is one line end, not a CR line end and an empty line.
    if (this.afterCR && text.startsWith('\n')) {
      text = text.slice(1);
      this.afterCR = false;
    }
    if (text === '') return;
    this.afterCR = text.endsWith('\r');
    const lines = (this.pending + text).split(/\r\n|\r|\n/);
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.line(line);
    // Only an `id` value is ever kept, so a long line of any other field keeps just its start.
    if (this.pending.length > MAX_PENDING_LINE && !this.pending.startsWith('id:')) {
      this.pending = this.pending.slice(0, MAX_PENDING_LINE);
    }
  }

  private line(line: string): void {
    if (line === '') {
      if (this.hasData) for (const sink of this.sinks) sink.commit(this.eventId, this.carried);
      this.eventId = undefined;
      this.hasData = false;
      return;
    }
    const colon = line.indexOf(':');
    if (colon === 0) return;
    const field = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? '' : line.slice(colon + 1);
    const value = raw.startsWith(' ') ? raw.slice(1) : raw;
    if (field === 'data') this.hasData = true;
    else if (field === 'id' && !value.includes('\0')) {
      this.eventId = value;
      this.carried = value;
    }
  }
}

/**
 * Which stream a resume continues: `own` when its id is the last id of one of the operation's own
 * response streams only, `background` when it is the standalone stream's only, and `unsure` when it
 * is both (a server may number each stream from 1; ids need only be unique within one stream) or
 * neither.
 */
export type ResumeAttribution = 'own' | 'background' | 'unsure';

/** How one request is attributed, and which streams record the events of its response. */
export interface StreamRoute {
  /** Set for a GET carrying `Last-Event-ID`. */
  resume?: ResumeAttribution;
  /** Unset for a request that opens a new own response stream (a POST). */
  sinks?: StreamIds[];
  /** Its events also count for a new own stream, opened only once a response is tracked. */
  opensOwn?: boolean;
}

/** The latest event ids of every stream of one operation. */
export class StreamLineage {
  private readonly background = new StreamIds();
  private readonly own: StreamIds[] = [];

  /** Attribute a request before it is sent. */
  route(init: RequestInit | undefined): StreamRoute {
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return {};
    const lastEventId = new Headers(init?.headers).get('last-event-id');
    if (lastEventId === null) return { sinks: [this.background] };
    const own = this.own.filter((stream) => stream.has(lastEventId));
    const background = this.background.has(lastEventId);
    if (own.length > 0 && !background) return { resume: 'own', sinks: own };
    if (own.length === 0 && background) return { resume: 'background', sinks: [this.background] };
    // An unsure resume's events count for every stream it may continue, and for a new own stream
    // when it matched none, so its later resumes stay unsure instead of looking certain. Routing
    // records nothing itself: that new stream opens only if a response is tracked.
    if (own.length > 0) return { resume: 'unsure', sinks: [this.background, ...own] };
    return { resume: 'unsure', sinks: [this.background], opensOwn: true };
  }

  /** Pass an event-stream response through unchanged, recording its event ids for its route. */
  track(response: Response, route: StreamRoute): Response {
    const type = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (!response.ok || !response.body || !type.includes('text/event-stream')) return response;
    const sinks = route.sinks ?? [];
    const scanner = new EventIdScanner(
      route.sinks === undefined || route.opensOwn ? [...sinks, this.openOwn()] : sinks,
    );
    const decoder = new TextDecoder();
    const traced = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        // Scanned before it is passed on, so an id is recorded before the SDK can resume with it.
        transform: (chunk, controller) => {
          scanner.push(decoder.decode(chunk, { stream: true }));
          controller.enqueue(chunk);
        },
        flush: () => scanner.push(decoder.decode()),
      }),
    );
    return new Response(traced, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private openOwn(): StreamIds {
    const stream = new StreamIds();
    this.own.push(stream);
    return stream;
  }
}
