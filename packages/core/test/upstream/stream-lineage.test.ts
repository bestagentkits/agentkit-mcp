import { describe, expect, it } from 'vitest';
import {
  EventIdScanner,
  MAX_PENDING_LINE,
  StreamIds,
  StreamLineage,
  type StreamRoute,
} from '../../src/upstream/stream-lineage.js';

/** Scan `chunks` in order as one stream and return the ids it leaves resumable. */
function scan(...chunks: string[]): StreamIds {
  const ids = new StreamIds();
  const scanner = new EventIdScanner([ids]);
  for (const chunk of chunks) scanner.push(chunk);
  return ids;
}

const SSE = { headers: { 'content-type': 'text/event-stream' } };

function get(lastEventId?: string): RequestInit {
  return { method: 'GET', headers: lastEventId === undefined ? {} : { 'last-event-id': lastEventId } };
}

/** Send a request through the lineage and read its event-stream answer to the end. */
async function exchange(lineage: StreamLineage, init: RequestInit, body: string): Promise<StreamRoute> {
  const route = lineage.route(init);
  await lineage.track(new Response(body, SSE), route).text();
  return route;
}

describe('event id scanner', () => {
  it('reads an id line split across chunks', () => {
    const ids = scan('i', 'd: ab', 'c\ndata: x', '\n', '\n');
    expect(ids.has('abc')).toBe(true);
    expect(ids.has('ab')).toBe(false);
  });

  it.each([
    ['LF', '\n'],
    ['CR', '\r'],
    ['CRLF', '\r\n'],
  ])('ends lines at %s', (_name, end) => {
    expect(scan(`id: e1${end}data: x${end}${end}`).has('e1')).toBe(true);
  });

  it('treats a CRLF split across chunks as one line end, not an empty line', () => {
    // Read as CR then LF, the LF would be an empty line that dispatches the event before its id.
    const ids = scan('data: x\r', '\nid: e1\r\n\r', '\n');
    expect(ids.has('e1')).toBe(true);
  });

  it('keeps an empty line that follows a lone LF chunk ending a split CRLF', () => {
    // Only the first LF after a CR belongs to it; the next chunk's LF is the event's empty line.
    expect(scan('id: e1\ndata: x\r', '\n', '\n').has('e1')).toBe(true);
  });

  it('ignores an id containing NUL and keeps the previous one', () => {
    const ids = scan('id: e1\ndata: x\n\n', 'id: e\u00002\ndata: y\n\n');
    expect(ids.has('e1')).toBe(true);
    expect(ids.has('e\u00002')).toBe(false);
  });

  it('never replaces an id with an empty one, which is never sent as Last-Event-ID', () => {
    const ids = scan('id: e1\ndata: x\n\n', 'id:\ndata: y\n\n', 'id\ndata: z\n\n');
    expect(ids.has('e1')).toBe(true);
    expect(ids.has('')).toBe(false);
  });

  it('records an id only once its event is dispatched with data', () => {
    expect(scan('id: e1\ndata: x\n').has('e1')).toBe(false);
    expect(scan('id: e1\n\n').has('e1')).toBe(false);
    // An id-only event's id is carried into the next event by the SSE spec, but not by every parser.
    const carried = scan('id: e1\ndata: x\n\n', 'id: e2\n\n', 'data: y\n\n');
    expect(carried.has('e1')).toBe(true);
    expect(carried.has('e2')).toBe(true);
  });

  it('compares ids as header values: one leading space is the separator, outer whitespace is dropped', () => {
    expect(scan('id:e1\ndata\n\n').has('e1')).toBe(true);
    expect(scan('id:  e1 \t\ndata\n\n').has('e1')).toBe(true);
  });

  it('cuts a long line of another field to its start, but keeps a long id whole', () => {
    const scanner = new EventIdScanner([new StreamIds()]);
    scanner.push(`data: ${'x'.repeat(10 * MAX_PENDING_LINE)}`);
    // Reflect.get reads the private buffer; there is no other way to observe its size.
    expect(String(Reflect.get(scanner, 'pending')).length).toBeLessThanOrEqual(MAX_PENDING_LINE);

    const long = 'e'.repeat(4 * MAX_PENDING_LINE);
    const ids = scan(
      `data: ${'x'.repeat(10 * MAX_PENDING_LINE)}`,
      '\n',
      `id: ${long.slice(0, 100)}`,
      long.slice(100),
      '\n\n',
    );
    expect(ids.has(long)).toBe(true);
  });

  it('keeps only the latest id of a stream, however many events it sent', () => {
    const ids = new StreamIds();
    const scanner = new EventIdScanner([ids]);
    for (let n = 1; n <= 20_000; n++) scanner.push(`id: ${n}\ndata: x\n\n`);
    expect(ids.has('20000')).toBe(true);
    expect(ids.has('19999')).toBe(false);
    expect(ids.has('1')).toBe(false);
  });
});

describe('stream lineage', () => {
  it('opens own streams with POST and the background stream with a GET without Last-Event-ID', () => {
    const lineage = new StreamLineage();
    expect(lineage.route({ method: 'POST' })).toEqual({});
    expect(lineage.route(get()).resume).toBeUndefined();
  });

  it('attributes a resume by the last id of each stream', async () => {
    const lineage = new StreamLineage();
    await exchange(lineage, get(), 'id: b1\ndata: x\n\n');
    await exchange(lineage, { method: 'POST' }, 'id: o1\ndata: x\n\n');
    expect(lineage.route(get('o1')).resume).toBe('own');
    expect(lineage.route(get('b1')).resume).toBe('background');
    expect(lineage.route(get('never-sent')).resume).toBe('unsure');
  });

  it('is unsure when an own stream and the background stream both end with the same id', async () => {
    const lineage = new StreamLineage();
    await exchange(lineage, get(), 'id: 1\ndata: x\n\n');
    await exchange(lineage, { method: 'POST' }, 'id: 1\ndata: x\n\n');
    expect(lineage.route(get('1')).resume).toBe('unsure');
  });

  it('forgets an id once its stream moved on, so an early shared id stops being ambiguous', async () => {
    const lineage = new StreamLineage();
    await exchange(lineage, get(), 'id: 1\ndata: x\n\nid: 2\ndata: x\n\n');
    await exchange(lineage, { method: 'POST' }, 'id: 1\ndata: x\n\n');
    expect(lineage.route(get('1')).resume).toBe('own');
    expect(lineage.route(get('2')).resume).toBe('background');
  });

  it('continues a stream with its resume, also past many events', async () => {
    const lineage = new StreamLineage();
    await exchange(lineage, get(), 'id: b1\ndata: x\n\n');
    await exchange(lineage, { method: 'POST' }, 'id: o1\ndata: x\n\n');
    const events = Array.from({ length: 20_000 }, (_, n) => `id: o${n + 2}\ndata: x\n\n`).join('');
    expect((await exchange(lineage, get('o1'), events)).resume).toBe('own');
    expect(lineage.route(get('o20001')).resume).toBe('own');
    await exchange(lineage, get('b1'), 'id: b2\ndata: x\n\n');
    expect(lineage.route(get('b2')).resume).toBe('background');
  });

  it('keeps the streams an unsure resume may continue unsure, never certain', async () => {
    const lineage = new StreamLineage();
    await exchange(lineage, get(), 'id: 1\ndata: x\n\n');
    await exchange(lineage, { method: 'POST' }, 'id: 1\ndata: x\n\n');
    expect((await exchange(lineage, get('1'), 'id: 2\ndata: x\n\n')).resume).toBe('unsure');
    expect(lineage.route(get('2')).resume).toBe('unsure');
    // A resume matching no stream also counts for a new own stream besides the background one.
    expect((await exchange(lineage, get('lost'), 'id: 9\ndata: x\n\n')).resume).toBe('unsure');
    expect(lineage.route(get('9')).resume).toBe('unsure');
  });

  it('records nothing for a resume that is routed but never answered', () => {
    const lineage = new StreamLineage();
    // The new own stream it would continue is left for track() to open, so a refused resume
    // leaves no stream behind.
    const route = lineage.route(get('lost'));
    expect(route).toMatchObject({ resume: 'unsure', opensOwn: true });
    expect(route.sinks).toHaveLength(1);
  });

  it('passes other responses through untouched', async () => {
    const lineage = new StreamLineage();
    const json = new Response('{"id: 1":1}', { headers: { 'content-type': 'application/json' } });
    expect(lineage.track(json, {})).toBe(json);
    const failed = new Response('id: 1\ndata: x\n\n', { status: 500, ...SSE });
    expect(lineage.track(failed, {})).toBe(failed);
    expect(lineage.route(get('1')).resume).toBe('unsure');
  });
});
