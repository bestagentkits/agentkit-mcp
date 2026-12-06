import { describe, expect, it, vi } from 'vitest';
import { sealedAuditCursorCodecs, sealedTraceCursorCodec } from '../../src/observability/cursor.js';
import { ObservabilityQueryError } from '../../src/observability/query-service.js';
import { createTraceQueryService } from '../../src/observability/trace-query.js';
import { createTraceStore, type TraceStoreOptions, traceTiming } from '../../src/observability/trace-store.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import type { FinishedTrace, SpanRecord } from '../../src/telemetry/tracer.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const hex = (seed: number, length: number) => seed.toString(16).padStart(length, '0').slice(-length);
const traceIdOf = (seed: number) => hex(seed, 32);
const spanIdOf = (seed: number) => hex(seed, 16);

interface TraceSpec {
  owner?: string;
  seed: number;
  traceSeed?: number;
  at?: number;
  durationMs?: number;
  outcome?: string;
  status?: SpanRecord['status'];
  invocationId?: string;
  connectionIds?: string[];
  extra?: (root: SpanRecord) => SpanRecord[];
  attributes?: SpanRecord['attributes'];
  name?: string;
}

function trace(spec: TraceSpec): FinishedTrace {
  const at = spec.at ?? NOW - HOUR;
  const root: SpanRecord = {
    traceId: traceIdOf(spec.traceSeed ?? spec.seed),
    spanId: spanIdOf(spec.seed),
    name: spec.name ?? 'POST /mcp',
    kind: 'server',
    startMs: at,
    endMs: at + (spec.durationMs ?? 40),
    status: spec.status ?? 'ok',
    attributes: { 'mcp.method.name': 'tools/call', ...spec.attributes },
  };
  return {
    spans: [root, ...(spec.extra?.(root) ?? [])],
    owner: spec.owner ?? 'user-1',
    outcome: spec.outcome,
    invocationIds: spec.invocationId ? [spec.invocationId] : [],
    connectionIds: spec.connectionIds ?? [],
    droppedSpans: 0,
  };
}

function child(
  root: SpanRecord,
  seed: number,
  name: string,
  offset: number,
  duration: number,
  extra: Partial<SpanRecord> = {},
): SpanRecord {
  return {
    traceId: root.traceId,
    spanId: spanIdOf(seed),
    parentSpanId: root.spanId,
    name,
    kind: 'internal',
    startMs: root.startMs + offset,
    endMs: root.startMs + offset + duration,
    status: 'ok',
    attributes: {},
    ...extra,
  };
}

async function setup(options: Partial<TraceStoreOptions> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const store = createTraceStore({ db, now: () => NOW, random: () => 0.99, ...options });
  const query = createTraceQueryService({ db, now: () => NOW, cursors: sealedTraceCursorCodec(vault) });
  return { db, vault, store, query };
}

async function rows(db: SqlDatabase, owner?: string) {
  const { results } = await db
    .prepare(
      `SELECT owner, span_id, kept, priority FROM trace_summaries ${owner ? 'WHERE owner = ?' : ''} ORDER BY started_at`,
    )
    .bind(...(owner ? [owner] : []))
    .all<{ owner: string; span_id: string; kept: string; priority: number }>();
  return results;
}

const since = new Date(NOW - 6 * DAY).toISOString();

describe('trace store sampling', () => {
  it('keeps failures, refusals and slow requests whatever the sample, and samples the rest', async () => {
    const { db, store } = await setup();
    await store.record(trace({ seed: 1, outcome: 'tool_error' }));
    // No outcome set: an error span decides.
    await store.record(trace({ seed: 2, status: 'error' }));
    await store.record(trace({ seed: 3, outcome: 'outcome_unknown' }));
    await store.record(trace({ seed: 4, outcome: 'policy_denied' }));
    await store.record(trace({ seed: 5, outcome: 'success', durationMs: 2_500 }));
    await store.record(trace({ seed: 6, outcome: 'success' }));
    await store.record(trace({ seed: 7, outcome: 'jsonrpc_error' }));
    const kept = Object.fromEntries((await rows(db)).map((row) => [row.span_id, row.kept]));
    expect(kept).toEqual({
      [spanIdOf(1)]: 'error',
      [spanIdOf(2)]: 'error',
      [spanIdOf(3)]: 'error',
      [spanIdOf(4)]: 'refusal',
      [spanIdOf(5)]: 'slow',
      [spanIdOf(7)]: 'error',
    });
    expect(store.stats()).toEqual({ since: NOW, stored: 6, sampledOut: 1, skipped: 0, failed: 0, lastFailureAt: null });
  });

  it('reads failure from the outcome when one is set, not from a failed attempt it recovered from', async () => {
    const { db, store } = await setup();
    const retried = (root: SpanRecord) => [
      child(root, 20, 'upstream request', 1, 5, { kind: 'client', status: 'error' }),
    ];
    await store.record(trace({ seed: 1, outcome: 'success', extra: retried }));
    await store.record(trace({ seed: 2, outcome: 'policy_denied', extra: retried }));
    await store.record(trace({ seed: 3, extra: retried }));
    const kept = Object.fromEntries((await rows(db)).map((row) => [row.span_id, row.kept]));
    expect(kept).toEqual({ [spanIdOf(2)]: 'refusal', [spanIdOf(3)]: 'error' });
    expect(store.stats().sampledOut).toBe(1);
  });

  it('keeps a successful request when the sample draws it', async () => {
    const { db, store } = await setup({ random: () => 0.05 });
    await store.record(trace({ seed: 1, outcome: 'success' }));
    expect((await rows(db)).map((row) => row.kept)).toEqual(['sample']);
  });

  it('honours a zero sample ratio and rejects an invalid one', async () => {
    const { db, store } = await setup({ random: () => 0, successSampleRatio: 0 });
    await store.record(trace({ seed: 1, outcome: 'success' }));
    expect(await rows(db)).toEqual([]);
    expect(() => createTraceStore({ db, successSampleRatio: 1.5 })).toThrow(RangeError);
    expect(() => createTraceStore({ db, maxTracesPerOwner: 0 })).toThrow(RangeError);
  });

  it('skips listen streams and roots without a valid trace id', async () => {
    const { db, store } = await setup();
    await store.record(trace({ seed: 1, outcome: 'error', attributes: { 'mcp.method.name': 'subscriptions/listen' } }));
    const bad = trace({ seed: 2, outcome: 'error' });
    await store.record({ ...bad, spans: [{ ...(bad.spans[0] as SpanRecord), traceId: 'not-hex' }] });
    await store.record({ ...bad, spans: [] });
    expect(await rows(db)).toEqual([]);
    expect(store.stats().skipped).toBe(3);
  });
});

describe('trace store quota and retention', () => {
  it('evicts the lowest priority, then oldest, rows past the owner cap without touching other owners', async () => {
    const { db, store } = await setup({ maxTracesPerOwner: 3, random: () => 0 });
    await store.record(trace({ owner: 'user-2', seed: 100, outcome: 'success', at: NOW - 5 * HOUR }));
    await store.record(trace({ seed: 1, outcome: 'error', at: NOW - 5 * HOUR }));
    await store.record(trace({ seed: 2, outcome: 'success', at: NOW - 4 * HOUR }));
    await store.record(trace({ seed: 3, outcome: 'success', at: NOW - 3 * HOUR }));
    await store.record(trace({ seed: 4, outcome: 'success', at: NOW - 2 * HOUR }));
    await store.record(trace({ seed: 5, outcome: 'success', at: NOW - HOUR }));
    expect((await rows(db, 'user-1')).map((row) => row.span_id)).toEqual([spanIdOf(1), spanIdOf(4), spanIdOf(5)]);
    expect((await rows(db, 'user-2')).map((row) => row.span_id)).toEqual([spanIdOf(100)]);
  });

  it('drops the owner rows past retention and sweeps expired rows of owners who stopped writing', async () => {
    const { db, store } = await setup({ random: () => 0 });
    await store.record(trace({ owner: 'user-2', seed: 100, outcome: 'error', at: NOW - 8 * DAY }));
    await store.record(trace({ owner: 'user-1', seed: 1, outcome: 'error', at: NOW - 8 * DAY }));
    // Both expired rows were written past retention, so the same batch already removed them.
    expect(await rows(db)).toEqual([]);

    // Rows that expire later (written while fresh) are reclaimed by any owner's next write.
    const later = await setup({ random: () => 0, now: () => NOW - 6 * DAY });
    await later.store.record(trace({ owner: 'user-2', seed: 100, outcome: 'error', at: NOW - 6 * DAY - HOUR }));
    expect(await rows(later.db)).toHaveLength(1);
    const writer = createTraceStore({ db: later.db, now: () => NOW + DAY, random: () => 0 });
    await writer.record(trace({ owner: 'user-1', seed: 1, outcome: 'error', at: NOW + DAY - HOUR }));
    expect((await rows(later.db)).map((row) => row.owner)).toEqual(['user-1']);
  });

  it('never returns rows past retention even before they are pruned', async () => {
    const { db, query } = await setup();
    const store = createTraceStore({ db, now: () => NOW - 7 * DAY, random: () => 0 });
    await store.record(trace({ seed: 1, outcome: 'error', at: NOW - 7 * DAY - HOUR }));
    expect(await rows(db)).toHaveLength(1);
    const page = await query.searchTraces('user-1', {
      since: new Date(NOW - 7 * DAY - 2 * HOUR).toISOString(),
      until: new Date(NOW - DAY).toISOString(),
    });
    expect(page.items).toEqual([]);
    expect(page.partialReasons).toEqual(['retention']);
    expect(await query.getTrace('user-1', traceIdOf(1))).toBeNull();
  });
});

describe('trace store scrubbing', () => {
  it('scrubs seeded secrets out of span names and attributes before storing them', async () => {
    const { db, store, query } = await setup();
    const jwt = [
      btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
      btoa(JSON.stringify({ sub: 'seeded-subject', n: 1 })),
      btoa('seeded-signature-bytes'),
    ]
      .join('.')
      .replace(/=+/g, '');
    const bearer = btoa('seeded-bearer-value-0123456789');
    const userinfo = `https://${'seeded'}:${btoa('pw-0123')}@upstream.example.test/path`;
    const email = ['seeded.person', 'example.test'].join('@');
    const secrets = [jwt, bearer, btoa('pw-0123'), email, 'seeded-header-value'];
    await store.record(
      trace({
        seed: 1,
        outcome: 'error',
        name: `POST /mcp ${jwt}`,
        extra: (root) => [
          child(root, 2, `upstream request Bearer ${bearer}`, 1, 5, {
            kind: 'client',
            attributes: {
              'url.full': userinfo,
              'gateway.note': `contact ${email}`,
              'http.request.header.authorization': 'seeded-header-value',
              'Not A Key': 'seeded-header-value',
            },
          }),
        ],
      }),
    );
    const { results } = await db
      .prepare('SELECT name, spans FROM trace_summaries')
      .all<{ name: string; spans: string }>();
    const stored = JSON.stringify(results);
    for (const secret of secrets) expect(stored).not.toContain(secret);
    const view = await query.getTrace('user-1', traceIdOf(1));
    const answer = JSON.stringify(view);
    for (const secret of secrets) expect(answer).not.toContain(secret);
    const upstream = view?.spans.find((span) => span.spanId === spanIdOf(2));
    expect(upstream?.attributes['http.request.header.authorization']).toBe('[redacted]');
    expect(upstream?.attributes).not.toHaveProperty('Not A Key');
  });

  it('scrubs stored rows again when reading, and tolerates a malformed span list', async () => {
    const { db, query } = await setup();
    const bearer = btoa('seeded-bearer-value-0123456789');
    await db
      .prepare(
        `INSERT INTO trace_summaries (owner, span_id, trace_id, name, started_at, duration_ms, status, outcome, error,
           kept, priority, invocation_id, connection_ids, span_count, dropped_spans, partial, upstream_ms, wait_ms,
           overhead_ms, stored_at, spans)
         VALUES (?, ?, ?, ?, ?, 10, 'ok', 'success', 0, 'sample', 0, NULL, ?, 1, 0, 0, 0, 0, 10, ?, ?)`,
      )
      .bind('user-1', spanIdOf(1), traceIdOf(1), `POST /mcp Bearer ${bearer}`, NOW - HOUR, 'not json', NOW, '{broken')
      .run();
    const view = await query.getTrace('user-1', traceIdOf(1));
    expect(view?.requests).toHaveLength(1);
    expect(view?.requests[0]?.connectionIds).toEqual([]);
    expect(JSON.stringify(view)).not.toContain(bearer);
  });
});

describe('trace store failures', () => {
  it('resolves and counts a failed write instead of rejecting', async () => {
    const { db } = await setup();
    const broken: SqlDatabase = {
      ...db,
      prepare: db.prepare.bind(db),
      batch: () => Promise.reject(new Error('disk full')),
    };
    const store = createTraceStore({ db: broken, now: () => NOW, random: () => 0 });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(store.record(trace({ seed: 1, outcome: 'error' }))).resolves.toBeUndefined();
      await expect(store.record(trace({ seed: 2, outcome: 'error' }))).resolves.toBeUndefined();
      expect(store.stats()).toMatchObject({ stored: 0, failed: 2, lastFailureAt: NOW });
      // Logged at most once a minute.
      expect(errors.mock.calls.length + warnings.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });
});

describe('trace timing', () => {
  it('separates upstream time and waits from gateway overhead, merging overlaps', () => {
    const at = NOW;
    const root: SpanRecord = {
      traceId: traceIdOf(1),
      spanId: spanIdOf(1),
      name: 'POST /mcp',
      kind: 'server',
      startMs: at,
      endMs: at + 100,
      status: 'ok',
      attributes: {},
    };
    const spans = [
      root,
      child(root, 2, 'upstream', 10, 30, { kind: 'client' }),
      child(root, 3, 'upstream request', 20, 30, { kind: 'client' }),
      child(root, 4, 'approval wait', 60, 20, { attributes: { 'gateway.wait': true } }),
      child(root, 5, 'catalog lookup', 0, 5),
    ];
    expect(traceTiming(spans)).toEqual({ upstreamMs: 40, waitMs: 20, overheadMs: 40 });
    expect(traceTiming([])).toEqual({ upstreamMs: 0, waitMs: 0, overheadMs: 0 });
  });
});

describe('trace queries', () => {
  async function seeded() {
    const context = await setup({ random: () => 0 });
    const { store } = context;
    await store.record(
      trace({ seed: 1, outcome: 'error', at: NOW - 5 * HOUR, invocationId: 'inv-1', connectionIds: ['conn-a'] }),
    );
    await store.record(
      trace({ seed: 2, outcome: 'success', at: NOW - 4 * HOUR, durationMs: 3_000, connectionIds: ['conn-b'] }),
    );
    await store.record(
      trace({
        seed: 3,
        outcome: 'success',
        at: NOW - 3 * HOUR,
        invocationId: 'inv-3',
        connectionIds: ['conn-a', 'conn-b'],
      }),
    );
    await store.record(trace({ seed: 4, outcome: 'policy_denied', at: NOW - 2 * HOUR }));
    await store.record(
      trace({
        owner: 'user-2',
        seed: 9,
        outcome: 'error',
        at: NOW - HOUR,
        invocationId: 'inv-1',
        connectionIds: ['conn-a'],
      }),
    );
    return context;
  }
  const ids = (page: { items: { spanId: string }[] }) => page.items.map((item) => item.spanId);

  it('filters by request, invocation, connection, error and minimum duration, scoped to the owner', async () => {
    const { query } = await seeded();
    expect(ids(await query.searchTraces('user-1', { since }))).toEqual([4, 3, 2, 1].map(spanIdOf));
    expect(ids(await query.searchTraces('user-1', { since, spanId: spanIdOf(3) }))).toEqual([spanIdOf(3)]);
    expect(ids(await query.searchTraces('user-1', { since, traceId: traceIdOf(2) }))).toEqual([spanIdOf(2)]);
    expect(ids(await query.searchTraces('user-1', { since, invocationId: 'inv-1' }))).toEqual([spanIdOf(1)]);
    expect(ids(await query.searchTraces('user-1', { since, connectionId: 'conn-b' }))).toEqual([3, 2].map(spanIdOf));
    expect(ids(await query.searchTraces('user-1', { since, error: true }))).toEqual([spanIdOf(1)]);
    expect(ids(await query.searchTraces('user-1', { since, error: false }))).toEqual([4, 3, 2].map(spanIdOf));
    expect(ids(await query.searchTraces('user-1', { since, minDurationMs: 2_000 }))).toEqual([spanIdOf(2)]);
    expect(ids(await query.searchTraces('user-2', { since }))).toEqual([spanIdOf(9)]);
    expect(ids(await query.searchTraces('user-3', { since }))).toEqual([]);
    const window = await query.searchTraces('user-1', {
      since: new Date(NOW - 4.5 * HOUR).toISOString(),
      until: new Date(NOW - 2.5 * HOUR).toISOString(),
    });
    expect(ids(window)).toEqual([3, 2].map(spanIdOf));
  });

  it('pages with an owner- and query-bound sealed cursor', async () => {
    const { query, vault } = await seeded();
    const first = await query.searchTraces('user-1', { since, limit: 3 });
    expect(ids(first)).toEqual([4, 3, 2].map(spanIdOf));
    const cursor = first.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    if (!cursor) throw new Error('expected a cursor');
    const second = await query.searchTraces('user-1', { since, limit: 3, cursor });
    expect(ids(second)).toEqual([spanIdOf(1)]);
    expect(second.nextCursor).toBeNull();

    const invalid = (promise: Promise<unknown>) =>
      expect(promise).rejects.toSatisfy(
        (error: unknown) => error instanceof ObservabilityQueryError && error.code === 'invalid_cursor',
      );
    await invalid(query.searchTraces('user-2', { since, cursor }));
    await invalid(query.searchTraces('user-1', { since, cursor, error: true }));
    await invalid(query.searchTraces('user-1', { since: new Date(NOW - 5 * DAY).toISOString(), cursor }));
    // A cursor sealed for another purpose never opens as a trace cursor.
    const audit = await sealedAuditCursorCodecs(vault).page.seal('user-1', {
      at: NOW,
      id: 'x',
      since: NOW - DAY,
      until: NOW,
      requestedUntil: null,
      filters: {},
    } as never);
    await invalid(query.searchTraces('user-1', { since, cursor: audit }));
  });

  it('shows each owner only their own requests of a shared trace id', async () => {
    const { store, query } = await setup({ random: () => 0 });
    await store.record(trace({ owner: 'user-1', seed: 1, traceSeed: 77, outcome: 'error', at: NOW - 2 * HOUR }));
    await store.record(trace({ owner: 'user-2', seed: 2, traceSeed: 77, outcome: 'error', at: NOW - HOUR }));
    const mine = await query.getTrace('user-1', traceIdOf(77));
    expect(mine?.requests.map((request) => request.spanId)).toEqual([spanIdOf(1)]);
    expect(mine?.spans.map((span) => span.spanId)).toEqual([spanIdOf(1)]);
    const theirs = await query.getTrace('user-2', traceIdOf(77));
    expect(theirs?.requests.map((request) => request.spanId)).toEqual([spanIdOf(2)]);
    expect(await query.getTrace('user-3', traceIdOf(77))).toBeNull();
    expect(await query.getTrace('user-1', 'zz')).toBeNull();
  });

  it('builds the waterfall with depth, offsets and retry links, and binds related audit rows to the owner', async () => {
    const { db, store, query } = await setup({ random: () => 0 });
    await store.record(
      trace({
        seed: 1,
        outcome: 'tool_error',
        invocationId: 'inv-1',
        connectionIds: ['conn-a'],
        extra: (root) => {
          const upstream = child(root, 2, 'upstream', 5, 30, { kind: 'client' });
          const first = {
            ...child(root, 3, 'upstream request', 6, 10, { kind: 'client', status: 'error' }),
            parentSpanId: upstream.spanId,
          };
          const retry = {
            ...child(root, 4, 'upstream request', 18, 10, {
              kind: 'client',
              attributes: { 'gateway.upstream.retry': true },
            }),
            parentSpanId: upstream.spanId,
            links: [{ traceId: root.traceId, spanId: first.spanId }],
          };
          return [upstream, first, retry];
        },
      }),
    );
    for (const [id, subject] of [
      ['a1', 'user-1'],
      ['a2', 'user-2'],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail, invocation_id)
           VALUES (?, ?, ?, 'client-1', 'user', 'tool.invoke', NULL, 'error', ?, 'inv-1')`,
        )
        .bind(id, NOW - HOUR, subject, JSON.stringify({ invocationId: 'inv-1' }))
        .run();
    }
    const view = await query.getTrace('user-1', traceIdOf(1));
    expect(view?.spans.map((span) => [span.spanId, span.depth, span.offsetMs])).toEqual([
      [spanIdOf(1), 0, 0],
      [spanIdOf(2), 1, 5],
      [spanIdOf(3), 2, 6],
      [spanIdOf(4), 2, 18],
    ]);
    expect(view?.spans[3]?.links).toEqual([{ traceId: traceIdOf(1), spanId: spanIdOf(3) }]);
    expect(view?.related.audit.map((record) => record.id)).toEqual(['a1']);
    expect(view?.related).toMatchObject({ invocationIds: ['inv-1'], connectionIds: ['conn-a'] });
    expect(view?.requests[0]?.timing).toEqual({ upstreamMs: 30, waitMs: 0, overheadMs: 10 });
  });
});
