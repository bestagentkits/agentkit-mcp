/**
 * Which pieces of a run wait for a person, read from the snapshot the gateway stored. The state of the
 * run alone does not tell: it counts as active for as long as any of its agents works.
 */

export type WaitReason = 'approval' | 'budget';

/**
 * Whether assignment `a` (a row of `json_each`) of the snapshot in `r.snapshot` can go on only once a
 * person did something. Work without enough money can still get what other work leaves over, so it waits
 * for a person only when no other work goes on, sleeps for a set time or was paused halfway. A pause of the
 * run changes neither: who waited before it still waits after it.
 */
export const WAITS_SQL = `json_extract(r.snapshot, '$.cancelRequested') = 0
  AND (json_extract(a.value, '$.state') = 'waiting_approval'
    OR (json_extract(a.value, '$.state') = 'waiting_budget'
      AND NOT EXISTS (SELECT 1 FROM json_each(r.snapshot, '$.assignments') other
        WHERE json_extract(other.value, '$.state') IN ('running', 'recovering', 'paused', 'sleeping'))))`;
export const WAIT_REASON_SQL = `CASE json_extract(a.value, '$.state') WHEN 'waiting_budget' THEN 'budget' ELSE 'approval' END`;

/** What the run remembers about a piece its owner was told about: the piece, and what it waits for. */
const TOLD_KEY_SQL = `${WAIT_REASON_SQL} || ' ' || json_extract(a.value, '$.id')`;
const TOLD_SQL = `${TOLD_KEY_SQL} IN (SELECT value FROM json_each(COALESCE(swarm_runs.stuck_told, '[]')))`;

/** Whether piece `c.assignment` of the snapshot given as the parameter waits and the owner was not told yet. */
export const NEWLY_WAITS_SQL = `EXISTS (
  SELECT 1 FROM (SELECT ? AS snapshot) r, json_each(r.snapshot, '$.assignments') a
  WHERE json_extract(a.value, '$.id') = c.assignment AND ${WAITS_SQL} AND NOT ${TOLD_SQL})`;

/**
 * What `swarm_runs` remembers once `snapshot` (an SQL expression) replaces the stored one. A piece stays
 * told until it leaves its state: other work that goes on in between makes its wait no new one.
 */
export const toldSql = (snapshot: string) => `(
  SELECT json_group_array(${TOLD_KEY_SQL}) FROM (SELECT ${snapshot} AS snapshot) r, json_each(r.snapshot, '$.assignments') a
  WHERE json_extract(a.value, '$.state') IN ('waiting_approval', 'waiting_budget') AND ((${WAITS_SQL}) OR ${TOLD_SQL}))`;

/**
 * What a notice calls one of several pieces of work: its number, never its title, which can be text of
 * others. Null for the only piece of a run.
 */
export function waitingName(assignmentId: string): string | null {
  const [, kind, number] = /^(issue|task)-(\d+)$/.exec(assignmentId) ?? [];
  if (kind) return kind === 'issue' ? `#${number}` : `task ${number}`;
  return assignmentId === 'main' ? null : 'the closing review';
}
