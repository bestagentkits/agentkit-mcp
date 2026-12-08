import { describe, expect, it } from 'vitest';
import { csvCell, csvDocument } from '../../src/observability/csv.js';
import type { DiagnosticRecord } from '../../src/observability/envelope.js';
import {
  appliedFilters,
  exportFilename,
  exportUnits,
  fitSnapshot,
  serializeSnapshot,
  toSnapshot,
} from '../../src/observability/export-format.js';
import { csvCell as usageCsvCell } from '../../src/observability/usage-export.js';

const DAY = 86_400_000;
const SINCE = Date.parse('2026-12-05T00:00:00Z');
const UNTIL = SINCE + DAY;

function record(i: number, target = 'search'): DiagnosticRecord {
  return {
    schema: 'diagnostics/v1',
    id: `r-${i}`,
    eventTime: new Date(UNTIL - i * 1_000).toISOString(),
    severity: 'info',
    component: 'gateway.tool',
    action: 'gateway.tool.invoke',
    outcome: 'success',
    errorCode: null,
    target,
    principal: { kind: 'user', clientId: 'client-1', actorChain: null, serviceOwner: null, enterprise: null },
    correlation: {
      requestId: null,
      traceId: null,
      spanId: null,
      invocationId: null,
      connectionId: null,
      approvalId: null,
      jobId: null,
      eventId: null,
      artifactId: null,
    },
    detail: {},
    // Justified cast: a fixture of the fields the serializer reads, not a full scrubbed record.
  } as unknown as DiagnosticRecord;
}

const read = (count: number, more = false, beforeRetention = false) =>
  ({
    source: 'audit',
    read: {
      window: { since: SINCE, until: UNTIL },
      beforeRetention,
      more,
      records: [...Array(count)].map((_, i) => record(i)),
    },
  }) as const;

describe('spreadsheet-safe CSV', () => {
  it('prefixes cells that could start a formula and quotes per RFC 4180', () => {
    for (const lead of ['=', '+', '-', '@', '\t', '\r']) expect(csvCell(`${lead}1+2`)).toMatch(/^"?'/);
    expect(csvCell('1+2')).toBe('1+2');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(null)).toBe('');
    expect(csvCell(3)).toBe('3');
    expect(csvDocument(['a', 'b'], [['=x', 1]])).toBe("a,b\r\n'=x,1\r\n");
  });

  it('is the same writer the usage export uses', () => {
    expect(usageCsvCell).toBe(csvCell);
  });
});

describe('export snapshots', () => {
  it('drops the window from the applied filters and keeps only scalar ones', () => {
    expect(
      appliedFilters({ since: 'x', until: 'y', action: 'a.*', error: true, nested: { a: 1 }, absent: undefined }),
    ).toEqual({
      action: 'a.*',
      error: true,
    });
  });

  it('names every reason records were left out', () => {
    expect(toSnapshot(read(3), {}, 10, UNTIL)).toMatchObject({ recordCount: 3, partial: false, partialReasons: [] });
    expect(toSnapshot(read(12), {}, 10, UNTIL)).toMatchObject({ recordCount: 10, partialReasons: ['record_limit'] });
    expect(toSnapshot(read(2, true, true), {}, 10, UNTIL).partialReasons).toEqual(['retention', 'record_limit']);
  });

  it('serializes audit records as CSV with formula-safe cells', () => {
    const snapshot = toSnapshot(
      { ...read(0), read: { ...read(0).read, records: [record(0, '=HYPERLINK("x")')] } },
      {},
      10,
      UNTIL,
    );
    const csv = serializeSnapshot(snapshot, 'csv');
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(exportFilename(snapshot, 'csv')).toBe('diagnostics-audit-2026-12-05-2026-12-06.csv');
  });

  it('fits a snapshot within the size limit by dropping the oldest records', () => {
    const snapshot = toSnapshot(read(200), {}, 500, UNTIL);
    const whole = new TextEncoder().encode(serializeSnapshot(snapshot, 'json')).byteLength;
    const fitted = fitSnapshot(snapshot, 'json', Math.floor(whole / 3));
    expect(fitted.bytes.byteLength).toBeLessThanOrEqual(Math.floor(whole / 3));
    expect(fitted.snapshot.recordCount).toBeGreaterThan(0);
    expect(fitted.snapshot.recordCount).toBeLessThan(200);
    expect(fitted.snapshot.records[0]?.id).toBe('r-0');
    expect(fitted.snapshot.partialReasons).toEqual(['size_limit']);
    expect(JSON.parse(new TextDecoder().decode(fitted.bytes)).recordCount).toBe(fitted.snapshot.recordCount);
    expect(fitSnapshot(snapshot, 'json', whole).snapshot.partial).toBe(false);
  });

  it('costs two units per started day of an audit window and two for traces', () => {
    expect(exportUnits('audit', { since: SINCE, until: UNTIL })).toBe(2);
    expect(exportUnits('audit', { since: SINCE, until: SINCE + 7 * DAY })).toBe(14);
    expect(exportUnits('audit', { since: SINCE, until: SINCE + DAY + 1 })).toBe(4);
    expect(exportUnits('audit', null)).toBe(1);
    expect(exportUnits('traces', { since: SINCE, until: SINCE + 7 * DAY })).toBe(2);
  });
});
