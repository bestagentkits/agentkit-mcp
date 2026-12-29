import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';

const HOUR = 3_600_000;
const HEIGHT = 140;
/** Room one time label needs, and half of it: how close to an edge its middle may sit. */
const LABEL = 56;
const HALF_LABEL = 18;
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

/** Label every n-th bar so the labels never touch, and never more than about eight. */
export const labelEvery = (bars: number, width: number) =>
  Math.max(1, Math.ceil(bars / Math.max(1, Math.min(8, Math.floor(width / LABEL)))));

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
  return <Bars buckets={buckets} total={rows.length} days={until - since > 25 * HOUR} />;
}

/** Drawn at the width it is shown at, so labels keep the page's type size on every screen. */
function Bars({ buckets, total, days }: { buckets: readonly Bucket[]; total: number; days: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.other + bucket.failed));
  const slot = width / buckets.length;
  const bar = Math.min(16, slot * 0.6);
  const tall = (count: number) => (count === 0 ? 0 : Math.max(2, (count / max) * (BASE - TOP)));
  const every = labelEvery(buckets.length, width);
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
      <div ref={box}>
        <svg
          viewBox={`0 0 ${width} ${HEIGHT}`}
          height={HEIGHT}
          role="img"
          aria-label={`Records over the window: ${countLabel(total, failed)}`}
        >
          <line class="grid" x1="0" x2={width} y1={TOP} y2={TOP} />
          <line class="axis" x1="0" x2={width} y1={BASE} y2={BASE} />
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
                  <text x={Math.min(width - HALF_LABEL, Math.max(HALF_LABEL, index * slot + slot / 2))} y={HEIGHT - 4}>
                    {label(bucket.start, days)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}
