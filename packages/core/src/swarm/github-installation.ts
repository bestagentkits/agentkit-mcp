import * as z from 'zod/v4';
import { sha256Hex } from '../artifacts/artifact-service.js';
import { type AuditSink, durableCommit } from '../audit/audit.js';
import { batchChanges, batchRows, type SqlDatabase } from '../store/sql.js';
import { checkedConnector, type GitHubConnector } from './github-connection.js';

/** The only facts a signed installation event may give us. A webhook can never grant access. */
export interface AccessLoss {
  action: 'suspend' | 'deleted' | 'removed';
  installationId: number;
  /** Null for the whole installation or a change to selected repositories without a list. */
  repositoryIds: number[] | null;
  /** Signed time of the change, in milliseconds. Deleted installation ids cannot be reused. */
  at: number | null;
}

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const instant = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value));
const eventTime = z.union([
  instant,
  z
    .number()
    .int()
    .positive()
    .max(253402300799)
    .transform((s) => s * 1000),
]);

/** X-GitHub-Event is unsigned. Require the full installation, never just the id on a deleted issue. */
export function parseAccessLoss(event: 'installation' | 'installation_repositories', text: string): AccessLoss | null {
  const body = JSON.parse(text);
  const { action } = z.object({ action: z.string() }).parse(body);
  const removes = event === 'installation_repositories';
  if (removes ? action !== 'removed' && action !== 'added' : action !== 'deleted' && action !== 'suspend') return null;
  const installation = z.object({ id, app_id: id, account: z.object({ id }).nullable() }).parse(body.installation);
  const installationId = installation.id;
  if (removes) {
    const repositories = z.array(z.object({ id })).parse(body.repositories_removed);
    // When all repositories become a selection, GitHub sends an empty array.
    if (repositories.length === 0) {
      if (action === 'added') return null;
      z.literal('selected').parse(body.repository_selection);
    }
    return {
      action: 'removed',
      installationId,
      repositoryIds: repositories.length ? repositories.map(({ id }) => id) : null,
      at: eventTime.parse(body.installation.updated_at),
    };
  }
  if (action === 'deleted') return { action, installationId, repositoryIds: null, at: null };
  return {
    action: 'suspend',
    installationId,
    repositoryIds: null,
    at: eventTime.parse(body.installation.suspended_at),
  };
}

/**
 * The access check started before the GitHub lookup, when the installation was not known yet.
 * Check in the INSERT itself for a loss on this repository while GitHub was answering. The
 * delivery log holds only the ids needed here for a day. Issue outcomes are plain words.
 */
export function accessUnchanged(installationId: number | null, repositoryId: number | null, since: number) {
  if (installationId === null) return { sql: '1', params: [] };
  return {
    sql: `NOT EXISTS (SELECT 1 FROM swarm_trigger_deliveries WHERE received_at >= ?
      AND CASE WHEN json_valid(outcome) THEN json_extract(outcome, '$.installationId') = ?
        AND (json_extract(outcome, '$.repositoryIds') IS NULL
          OR ? IN (SELECT value FROM json_each(outcome, '$.repositoryIds'))) END)`,
    params: [since, installationId, repositoryId],
  };
}

/**
 * A switch from all repositories to selected names none of the removed ones. Also, updated_at
 * belongs to the installation and may predate the change in selection. A start may also use
 * a lookup begun before a suspension. Recheck grants written after either event. The owner
 * and repository pairs stay local.
 */
async function stillAllowed(
  db: SqlDatabase,
  connector: GitHubConnector | null | undefined,
  loss: AccessLoss,
  before: number | null,
) {
  if (loss.action === 'deleted') return [];
  const { installationId, repositoryIds } = loss;
  const { results } = await db
    .prepare(
      `SELECT DISTINCT owner, repository_id, github_user_id FROM (
       SELECT owner, json_extract(request, '$.assignments[0].target.repositoryId') repository_id, created_at
       FROM swarm_runs WHERE installation_id = ?1 AND phase IN ('starting','running')
       UNION ALL
       SELECT owner, json_extract(terms, '$.repository.repositoryId'), created_at FROM swarm_approvals
       WHERE installation_id = ?1 AND state IN ('pending','approved')
       UNION ALL
       SELECT owner, repository_id, created_at FROM swarm_triggers WHERE installation_id = ?1 AND state <> 'revoked'
     ) JOIN swarm_github_accounts USING (owner)
     WHERE (?2 IS NULL OR repository_id IN (SELECT value FROM json_each(?2)))
       AND (?3 IS NULL OR created_at >= ?3)`,
    )
    .bind(installationId, repositoryIds && JSON.stringify(repositoryIds), before)
    .all<{ owner: string; repository_id: number; github_user_id: number }>();
  const github = connector && checkedConnector(connector);
  const keep: [string, number][] = [];
  for (const { owner, repository_id: repositoryId, github_user_id: userId } of results) {
    const confirmed = await github?.confirm({ installationId, repositoryId, userId });
    if (confirmed?.ok) keep.push([owner, repositoryId]);
  }
  return keep;
}

/** Mark everything relying on this grant in one transaction. A redelivery never touches new work. */
export async function revokeInstallation(
  db: SqlDatabase,
  audit: AuditSink,
  connector: GitHubConnector | null | undefined,
  loss: AccessLoss,
  body: Uint8Array,
  now: () => number,
): Promise<string[]> {
  const { action, installationId, repositoryIds, at } = loss;
  // A delivery may arrive after a later grant. GitHub dates have second precision.
  if (at !== null && at > now() + 5 * 60_000) return [];
  const before = at === null || (action === 'removed' && !repositoryIds) ? null : at + 1000;
  const digest = await sha256Hex(body);
  // Avoid even the lookups on a replay. The guard inside the batch handles simultaneous deliveries.
  if (await db.prepare('SELECT 1 FROM swarm_trigger_deliveries WHERE body_digest = ?').bind(digest).first()) return [];
  const keep = await stillAllowed(db, connector, loss, before);
  const unseen = 'NOT EXISTS (SELECT 1 FROM swarm_trigger_deliveries WHERE body_digest = ?)';
  const affected = (repository: string) =>
    `installation_id = ?2 AND (?3 IS NULL OR ${repository} IN (SELECT value FROM json_each(?3)))
     AND ((?4 IS NOT NULL AND created_at < ?4) OR NOT EXISTS (SELECT 1 FROM json_each(?5) kept
       WHERE json_extract(kept.value,'$[0]') = owner AND json_extract(kept.value,'$[1]') = ${repository}))
     AND ${unseen}`;
  const received = now();
  const args = [
    received,
    installationId,
    repositoryIds && JSON.stringify(repositoryIds),
    before,
    JSON.stringify(keep),
    digest,
  ];
  const commit = durableCommit(db, audit, undefined, {
    action: 'swarm.github.access_lost',
    outcome: 'success',
    detail: { reason: action, repositories: repositoryIds?.length ?? null },
  });
  const results = await commit(
    [
      db
        .prepare(
          `UPDATE swarm_runs SET ending = 'revoke', updated_at = ?1
         WHERE phase IN ('starting', 'running') AND ending IS NOT 'revoke'
           AND ${affected("json_extract(request, '$.assignments[0].target.repositoryId')")} RETURNING owner`,
        )
        .bind(...args),
      db
        .prepare(
          `UPDATE swarm_approvals SET state = 'denied', decided_by = 'github', decided_at = ?1
         WHERE state IN ('pending','approved') AND ${affected("json_extract(terms, '$.repository.repositoryId')")}`,
        )
        .bind(...args),
      db
        .prepare(
          `UPDATE swarm_triggers SET state = 'revoked', updated_at = ?1
         WHERE state <> 'revoked' AND ${affected('repository_id')}`,
        )
        .bind(...args),
      db
        .prepare(
          'INSERT INTO swarm_trigger_deliveries (body_digest, received_at, outcome) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
        )
        .bind(digest, received, JSON.stringify({ installationId, repositoryIds })),
    ],
    { before: true, guard: { sql: unseen, params: [digest] }, applied: (rows) => batchChanges(rows[3]) > 0 },
  );
  return batchRows<{ owner: string }>(results[0]).map(({ owner }) => owner);
}
