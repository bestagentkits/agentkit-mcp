/**
 * Which pieces of a run wait for a person, read from the snapshot the gateway stored. The state of the
 * run alone does not tell: it counts as active for as long as any of its agents works.
 */

export type WaitReason = 'approval' | 'budget';

/**
 * Whether assignment `a` (a row of `json_each`) of the snapshot in `r.snapshot` can go on only once a
 * person did something. Work without enough money can still get what other work leaves over, so it waits
 * for a person only when no other work goes on or was paused halfway. A pause of the run changes neither:
 * who waited before it still waits after it.
 */
export const WAITS_SQL = `json_extract(r.snapshot, '$.cancelRequested') = 0
  AND (json_extract(a.value, '$.state') = 'waiting_approval'
    OR (json_extract(a.value, '$.state') = 'waiting_budget'
      AND NOT EXISTS (SELECT 1 FROM json_each(r.snapshot, '$.assignments') other
        WHERE json_extract(other.value, '$.state') IN ('running', 'recovering', 'paused'))))`;
export const WAIT_REASON_SQL = `CASE json_extract(a.value, '$.state') WHEN 'waiting_budget' THEN 'budget' ELSE 'approval' END`;

/**
 * What a notice calls one of several pieces of work: its number, never its title, which can be text of
 * others. Null for the only piece of a run.
 */
export function waitingName(assignmentId: string): string | null {
  const [, kind, number] = /^(issue|task)-(\d+)$/.exec(assignmentId) ?? [];
  if (kind) return kind === 'issue' ? `#${number}` : `task ${number}`;
  return assignmentId === 'main' ? null : 'the closing review';
}
