import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';

const HOUR = 3_600_000;
const WIDTH = 960;
const HEIGHT = 140;
const BASE = HEIGHT - 20;
const TOP = 16;

/** One bar: a slice of the window, and how many of its records did not or did fail. */
export interface Bucket {
  start: number;
  other: number;
  failed: number;
}

/** The window cut into equal slices: 5 minutes for an hour, 1 hour for a day, 6 hours beyond. */
export function auditBuckets(rows: readonly DiagnosticRecord[], since: number, until: number): Bucket[] {
  // The answer's window can be a few seconds off a whole hour; that must not add a sliver of a bar.
  const span = Math.round((until - since) / 60_000) * 60_000;
  if (!(span > 0)) return [];
  const size = span <= HOUR ? HOUR / 12 : span <= 24 * HOUR ? HOUR : 6 * HOUR;
  const buckets: Bucket[] = Array.from({ length: Math.ceil(span / size) }, (_, index) => ({
    start: since + index * size,
    other: 0,
    failed: 0,
  }));
  for (const row of rows) {
    const at = new Date(row.eventTime).getTime();
    const bucket = buckets[Math.min(buckets.length - 1, Math.floor((at - since) / size))];
    if (!bucket) continue;
    if (row.outcome === 'error') bucket.failed += 1;
    else bucket.other += 1;
  }
  return buckets;
}

const label = (start: number, days: boolean) => {
  const iso = new Date(start).toISOString();
  return days ? iso.slice(5, 10) : iso.slice(11, 16);
};

export const countLabel = (count: number, failed: number) =>
  `${count} ${count === 1 ? 'record' : 'records'}, ${failed} failed`;

/**
 * Records over the window. Drawn only when every record of the window has been read, so a bar never
 * stands for part of a slice. The table below holds the same records as text.
 */
export function AuditChart({
  rows,
  since,
  until,
}: {
  rows: readonly DiagnosticRecord[];
  since: number;
  until: number;
}) {
  const buckets = auditBuckets(rows, since, until);
  if (rows.length === 0 || buckets.length === 0) return null;
  const max = Math.max(1, ...buckets.map((bucket) => bucket.other + bucket.failed));
  const slot = WIDTH / buckets.length;
  const bar = Math.min(16, slot * 0.6);
  const tall = (count: number) => (count === 0 ? 0 : Math.max(2, (count / max) * (BASE - TOP)));
  const days = until - since > 25 * HOUR;
  const every = Math.ceil(buckets.length / 8);
  const failed = buckets.reduce((sum, bucket) => sum + bucket.failed, 0);
  return (
    <figure class="audit-chart">
      <figcaption>
        <span class="meta">At most {max} in one bar. Times are UTC.</span>
        <span class="legend">
          <span class="key-other">Other records</span>
          <span class="key-failed">Failed</span>
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`Records over the window: ${countLabel(rows.length, failed)}`}
      >
        <line class="grid" x1="0" x2={WIDTH} y1={TOP} y2={TOP} />
        <line class="axis" x1="0" x2={WIDTH} y1={BASE} y2={BASE} />
        {buckets.map((bucket, index) => {
          const x = index * slot + (slot - bar) / 2;
          const other = tall(bucket.other);
          const bad = tall(bucket.failed);
          return (
            <g key={bucket.start}>
              <title>{`${label(bucket.start, days)}: ${countLabel(bucket.other + bucket.failed, bucket.failed)}`}</title>
              <rect class="hit" x={index * slot} y="0" width={slot} height={BASE} />
              <rect class="other" x={x} y={BASE - other} width={bar} height={other} rx="2" />
              <rect class="failed" x={x} y={BASE - other - (other ? 2 : 0) - bad} width={bar} height={bad} rx="2" />
              {index % every === 0 ? (
                <text x={index * slot + slot / 2} y={HEIGHT - 4}>
                  {label(bucket.start, days)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
