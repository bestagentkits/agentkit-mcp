/**
 * One outage fails every read of a page the same way. Such a page says it once, with one Retry for
 * all the reads it stands for, and its sections show what they read earlier, or that nothing loaded.
 */
import type { ComponentChildren } from 'preact';
import type { ApiResult, Failure } from './api.js';
import { FailureNotice, Resource, Status, Time } from './components.js';
import type { ResourceState } from './state.js';

export interface SharedFailure<Read> {
  failure: Failure;
  reads: Read[];
}

/** Reads that would show the same notice. A failure only one read met stays where it happened. */
export function sharedFailures<Read extends { result: ApiResult<unknown> | undefined }>(
  reads: readonly Read[],
): SharedFailure<Read>[] {
  const groups = new Map<string, SharedFailure<Read>>();
  for (const read of reads) {
    const { result } = read;
    if (!result || result.ok || result.kind === 'signed_out') continue;
    const key = JSON.stringify([result.kind, result.status, result.code, result.message]);
    const group = groups.get(key);
    if (group) group.reads.push(read);
    else groups.set(key, { failure: result, reads: [read] });
  }
  return [...groups.values()].filter((group) => group.reads.length > 1);
}

type AnyRead = Pick<ResourceState<unknown>, 'result' | 'reload'>;

export interface Outage {
  /** True while some failure is shared. */
  active: boolean;
  /** Whether the shared notice already speaks for this read. */
  covers: (read: AnyRead) => boolean;
  /** A read for a component that shows its own notice: its last answer instead of the shared failure. */
  quiet: <T>(read: ResourceState<T>) => ResourceState<T>;
  notices: ComponentChildren;
}

/** `onRetry` runs beside the failed reads, for parts of the page that read on their own. */
export function outageOf(reads: readonly AnyRead[], onRetry?: () => void): Outage {
  const groups = sharedFailures(reads);
  const covered = new Set<AnyRead>(groups.flatMap((group) => group.reads));
  return {
    active: groups.length > 0,
    covers: (read) => covered.has(read),
    quiet: (read) => (covered.has(read) ? { ...read, result: read.last, loading: false } : read),
    notices: groups.map((group) => (
      <FailureNotice
        key={`${group.failure.status} ${group.failure.code}`}
        failure={group.failure}
        onRetry={() => {
          onRetry?.();
          for (const read of group.reads) read.reload();
        }}
      />
    )),
  };
}

/** A `Resource` section that leaves a shared failure to the page's one notice. */
export function Section<T>({
  outage,
  ...props
}: {
  outage: Outage;
  state: ResourceState<T>;
  now: number;
  maxAgeMs?: number;
  label: string;
  children: (data: T, checkedAt: number) => ComponentChildren;
}) {
  const { state, now, label, children } = props;
  if (!outage.covers(state)) return <Resource {...props} />;
  const { last } = state;
  if (!last) return <p class="meta">Not loaded.</p>;
  return (
    <>
      <p class="meta">
        <Status tone="warn">stale</Status> Showing {label} from <Time value={last.receivedAt} now={now} />.
      </p>
      {children(last.data, last.receivedAt)}
    </>
  );
}
