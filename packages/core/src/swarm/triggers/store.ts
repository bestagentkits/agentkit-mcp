import { batchChanges, type ChangeCommit, type SqlDatabase } from '../../store/sql.js';
import { dayOf } from '../spend-limits.js';
import { stopRunsStatements } from '../store.js';
import type { Intent, TriggerRule, TriggerState } from './policy.js';

/** Longer than an event may be old, so a replayed body is known for as long as it could be accepted. */
const DELIVERY_MEMORY_MS = 24 * 60 * 60 * 1000;
/** How many outcomes a rule keeps to show its owner. */
const KEPT_OUTCOMES = 20;
/** How often one rule may leave an audit row for what it turns away unasked. */
const QUIET_AUDIT_MS = 60 * 60 * 1000;
/** How exact the time of the owner's last use is. */
const SEEN_STEP_MS = 60 * 60 * 1000;

/** What a delivery led to. Ids and typed words only. */
export interface TriggerOutcome {
  at: number;
  issue: number;
  kind: string;
  result: string;
  reason?: string;
  /** The run that was started or linked. */
  runId?: string;
}

/** The client a triggered run belongs to. A paused or revoked rule starts nothing under it. */
export const triggerClientId = (ruleId: string) => `github-trigger:${ruleId}`;

/** Marks the one status comment of an intent; no two rules or intents share it. */
export const triggerCommentKey = (ruleId: string, { issue, generation }: { issue: number; generation: number }) =>
  `${ruleId}-${issue}-${generation}`;

interface RuleRow {
  id: string;
  owner: string;
  repository_id: number;
  repository: string;
  installation_id: number;
  github_user_id: number;
  triggers: string;
  actors: string;
  assignee: string;
  per_run_micros: number;
  per_day_micros: number;
  model: string;
  state: TriggerState;
  created_at: number;
  expires_at: number;
  owner_seen_at: number;
  outcomes: string;
  comment_block: string | null;
  updates_draft: number | null;
}
const toRule = (row: RuleRow): TriggerRule => ({
  id: row.id,
  owner: row.owner,
  repositoryId: row.repository_id,
  repository: row.repository,
  installationId: row.installation_id,
  githubUserId: row.github_user_id,
  triggers: JSON.parse(row.triggers),
  actors: JSON.parse(row.actors),
  assignee: row.assignee,
  perRunMicros: row.per_run_micros,
  perDayMicros: row.per_day_micros,
  model: row.model,
  state: row.state,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  ownerSeenAt: row.owner_seen_at,
  updatesDraft: row.updates_draft !== 0,
});
export type StoredRule = TriggerRule & { lastOutcomes: TriggerOutcome[]; commentsBlocked: boolean };
const toStored = (row: RuleRow): StoredRule => ({
  ...toRule(row),
  lastOutcomes: JSON.parse(row.outcomes),
  commentsBlocked: row.comment_block !== null,
});

export interface IntentKey {
  owner: string;
  repositoryId: number;
  issue: number;
  generation: number;
}

/** The idempotency key of an intent's run. {@link purgeTriggerRecords} builds the same in SQL. */
export const intentRunKey = ({ repositoryId, issue, generation }: IntentKey) =>
  `gh-${repositoryId}-${issue}-${generation}`;

export function createTriggerStore(db: SqlDatabase) {
  const reservedToday = async (owner: string, repositoryId: number, now: number) => {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(cap_micros), 0) AS total FROM swarm_trigger_intents
         WHERE owner = ? AND repository_id = ? AND created_at >= ?`,
      )
      .bind(owner, repositoryId, dayOf(now).from)
      .first<{ total: number }>();
    return row?.total ?? 0;
  };

  return {
    reservedToday,

    /** The one rule of a repository that was not revoked. */
    async ruleOf(repositoryId: number): Promise<TriggerRule | null> {
      const row = await db
        .prepare(`SELECT * FROM swarm_triggers WHERE repository_id = ? AND state <> 'revoked'`)
        .bind(repositoryId)
        .first<RuleRow>();
      return row ? toRule(row) : null;
    },

    async rule(owner: string, id: string): Promise<StoredRule | null> {
      const row = await db
        .prepare('SELECT * FROM swarm_triggers WHERE owner = ? AND id = ?')
        .bind(owner, id)
        .first<RuleRow>();
      return row ? toStored(row) : null;
    },

    async rules(owner: string, page: { limit: number; offset: number }) {
      const { results } = await db
        .prepare('SELECT * FROM swarm_triggers WHERE owner = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?')
        .bind(owner, page.limit, page.offset)
        .all<RuleRow>();
      const count = await db
        .prepare('SELECT COUNT(*) AS total FROM swarm_triggers WHERE owner = ?')
        .bind(owner)
        .first<{ total: number }>();
      return { rules: results.map(toStored), total: count?.total ?? 0 };
    },

    /** The owner was on the console: their rules may go on. */
    async seen(owner: string, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_triggers SET owner_seen_at = ?1
           WHERE owner = ?2 AND state <> 'revoked' AND owner_seen_at <= ?3`,
        )
        .bind(now, owner, now - SEEN_STEP_MS)
        .run();
    },

    /** The App lacks what a status comment needs; the owner is told on the console. */
    async blockComments(ruleId: string): Promise<void> {
      await db.prepare(`UPDATE swarm_triggers SET comment_block = 'permission' WHERE id = ?`).bind(ruleId).run();
    },

    /** Newest first, and no more than the last few. */
    async addOutcome(ruleId: string, outcome: TriggerOutcome): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_triggers SET outcomes = (
             SELECT json_group_array(json(item)) FROM (
               SELECT ?1 AS item, -1 AS position
               UNION ALL SELECT value, key FROM json_each(swarm_triggers.outcomes)
               ORDER BY position LIMIT ${KEPT_OUTCOMES}))
           WHERE id = ?2`,
        )
        .bind(JSON.stringify(outcome), ruleId)
        .run();
    },

    /** True for the one caller that may write the rule's audit row of this hour. */
    async claimQuietAudit(ruleId: string, now: number): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE swarm_triggers SET quiet_audit_at = ?1
           WHERE id = ?2 AND (quiet_audit_at IS NULL OR quiet_audit_at <= ?3)`,
        )
        .bind(now, ruleId, now - QUIET_AUDIT_MS)
        .run();
      return result.meta.changes > 0;
    },

    /** False when another live rule holds the repository. An expired one makes room. */
    async insertRule(rule: TriggerRule, commit: ChangeCommit, declined = false): Promise<boolean> {
      const results = await commit(
        [
          db
            .prepare(
              `UPDATE swarm_triggers SET state = 'revoked', updated_at = ?1
               WHERE repository_id = ?2 AND state <> 'revoked' AND expires_at <= ?1`,
            )
            .bind(rule.createdAt, rule.repositoryId),
          db
            .prepare(
              `INSERT INTO swarm_triggers (id, owner, client_id, repository_id, repository, installation_id,
                 github_user_id, triggers, actors, assignee, per_run_micros, per_day_micros, model, state,
                 created_at, updated_at, expires_at, owner_seen_at, updates_draft)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
            )
            .bind(
              rule.id,
              rule.owner,
              triggerClientId(rule.id),
              rule.repositoryId,
              rule.repository,
              rule.installationId,
              rule.githubUserId,
              JSON.stringify(rule.triggers),
              JSON.stringify(rule.actors),
              rule.assignee,
              rule.perRunMicros,
              rule.perDayMicros,
              rule.model,
              rule.state,
              rule.createdAt,
              rule.createdAt,
              rule.expiresAt,
              rule.ownerSeenAt,
              declined ? 0 : rule.updatesDraft ? 1 : null,
            ),
        ],
        {
          guard: { sql: 'EXISTS (SELECT 1 FROM swarm_triggers WHERE id = ?)', params: [rule.id] },
          applied: (rows) => batchChanges(rows[1]) > 0,
        },
      );
      return batchChanges(results[1]) > 0;
    },

    /** A revoked rule stays revoked. Revoking also ends the runs the rule started. */
    async setState(rule: TriggerRule, state: TriggerState, now: number, commit: ChangeCommit): Promise<void> {
      await commit([
        db
          .prepare(
            `UPDATE swarm_triggers SET state = ?, updated_at = ? WHERE owner = ? AND id = ? AND state <> 'revoked'`,
          )
          .bind(state, now, rule.owner, rule.id),
        ...(state === 'revoked'
          ? stopRunsStatements(db, { owner: rule.owner, clientId: triggerClientId(rule.id), by: rule.owner }, now)
          : []),
      ]);
    },

    async latestIntent(rule: TriggerRule, issue: number): Promise<Intent | null> {
      const row = await db
        .prepare(
          `SELECT i.generation, i.run_id, i.occurred_at, i.rule_id, r.phase, r.updated_at, r.content_state
           FROM swarm_trigger_intents i
           LEFT JOIN swarm_runs r ON r.owner = i.owner AND r.id = i.run_id
           WHERE i.owner = ? AND i.repository_id = ? AND i.issue = ?
           ORDER BY i.generation DESC LIMIT 1`,
        )
        .bind(rule.owner, rule.repositoryId, issue)
        .first<{
          generation: number;
          run_id: string | null;
          occurred_at: number;
          rule_id: string;
          phase: string | null;
          updated_at: number | null;
          content_state: string | null;
        }>();
      if (!row) return null;
      const working = row.phase === 'starting' || row.phase === 'running';
      const gone =
        row.run_id !== null && (row.phase === null || ['purging', 'purged'].includes(row.content_state ?? ''));
      return {
        generation: row.generation,
        runId: row.run_id,
        working,
        occurredAt: row.occurred_at,
        // `updated_at` moves once more when a reconciling run ends: a command written before that links.
        endedAt: working ? null : row.updated_at,
        stale: row.rule_id !== rule.id || gone,
      };
    },

    /**
     * Reserve the limit of one run against the day of the rule, in one statement, so triggers of several
     * issues at the same moment cannot pass the limit together. True when this intent may be started.
     */
    async claimIntent(rule: TriggerRule, key: IntentKey, occurredAt: number, now: number): Promise<boolean> {
      await db
        .prepare(
          `INSERT INTO swarm_trigger_intents (owner, repository_id, issue, generation, rule_id, cap_micros,
             occurred_at, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
           WHERE EXISTS (SELECT 1 FROM swarm_triggers WHERE id = ?5 AND state = 'active' AND expires_at > ?8)
             AND (SELECT COALESCE(SUM(cap_micros), 0) FROM swarm_trigger_intents
                  WHERE owner = ?1 AND repository_id = ?2 AND created_at >= ?9) + ?6 <= ?10
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          key.owner,
          key.repositoryId,
          key.issue,
          key.generation,
          rule.id,
          rule.perRunMicros,
          occurredAt,
          now,
          dayOf(now).from,
          rule.perDayMicros,
        )
        .run();
      const row = await db
        .prepare(
          `SELECT 1 AS found FROM swarm_trigger_intents
           WHERE owner = ? AND repository_id = ? AND issue = ? AND generation = ?`,
        )
        .bind(key.owner, key.repositoryId, key.issue, key.generation)
        .first();
      return row !== null;
    },

    /** Also restores a reservation that a parallel, refused attempt of the same intent gave back. */
    async recordRun(rule: TriggerRule, key: IntentKey, runId: string, occurredAt: number, now: number) {
      await db
        .prepare(
          `INSERT INTO swarm_trigger_intents (owner, repository_id, issue, generation, rule_id, cap_micros,
             occurred_at, created_at, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner, repository_id, issue, generation) DO UPDATE SET run_id = excluded.run_id`,
        )
        .bind(
          key.owner,
          key.repositoryId,
          key.issue,
          key.generation,
          rule.id,
          rule.perRunMicros,
          occurredAt,
          now,
          runId,
        )
        .run();
    },

    /** Nothing started: the intent and its reservation are given back. */
    async dropIntent(key: IntentKey): Promise<void> {
      await db
        .prepare(
          `DELETE FROM swarm_trigger_intents
           WHERE owner = ? AND repository_id = ? AND issue = ? AND generation = ? AND run_id IS NULL`,
        )
        .bind(key.owner, key.repositoryId, key.issue, key.generation)
        .run();
    },

    /** A body seen before comes with what it led to; null while no outcome was stored. */
    async rememberDelivery(digest: string, now: number): Promise<{ fresh: boolean; outcome: string | null }> {
      const results = await db.batch([
        db
          .prepare('DELETE FROM swarm_trigger_deliveries WHERE body_digest = ? AND received_at < ?')
          .bind(digest, now - DELIVERY_MEMORY_MS),
        db
          .prepare(
            'INSERT INTO swarm_trigger_deliveries (body_digest, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
          )
          .bind(digest, now),
      ]);
      if (batchChanges(results[1]) > 0) return { fresh: true, outcome: null };
      const row = await db
        .prepare('SELECT outcome FROM swarm_trigger_deliveries WHERE body_digest = ?')
        .bind(digest)
        .first<{ outcome: string | null }>();
      return { fresh: false, outcome: row?.outcome ?? null };
    },

    async settleDelivery(digest: string, outcome: string): Promise<void> {
      await db
        .prepare('UPDATE swarm_trigger_deliveries SET outcome = ? WHERE body_digest = ?')
        .bind(outcome, digest)
        .run();
    },

    /** After a passing failure, so that a redelivery is handled. */
    async forgetDelivery(digest: string): Promise<void> {
      await db.prepare('DELETE FROM swarm_trigger_deliveries WHERE body_digest = ?').bind(digest).run();
    },
  };
}

/**
 * Deletes bodies past their memory, and intents older than a day whose run is no longer on record:
 * while it is, its key could still answer for a new intent of the same number. That holds too for a
 * run whose id was never recorded on the intent. Runs also with the feature off.
 */
export async function purgeTriggerRecords(db: SqlDatabase, now: number, limit: number): Promise<number> {
  const before = now - DELIVERY_MEMORY_MS;
  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM swarm_trigger_deliveries WHERE body_digest IN
           (SELECT body_digest FROM swarm_trigger_deliveries WHERE received_at < ? LIMIT ?)`,
      )
      .bind(before, limit),
    db
      .prepare(
        `DELETE FROM swarm_trigger_intents WHERE rowid IN
           (SELECT i.rowid FROM swarm_trigger_intents i
             WHERE i.created_at < ? AND NOT EXISTS
               (SELECT 1 FROM swarm_runs r WHERE r.owner = i.owner AND r.id = i.run_id)
             AND NOT EXISTS
               (SELECT 1 FROM swarm_runs r WHERE r.owner = i.owner AND r.client_id = ? || i.rule_id
                  AND r.grant_id = '' AND r.idempotency_key =
                    'gh-' || i.repository_id || '-' || i.issue || '-' || i.generation)
             LIMIT ?)`,
      )
      .bind(before, triggerClientId(''), limit),
    // A comment's row lasts as long as its intent, which is as long as a repeat could name it.
    db
      .prepare(
        `DELETE FROM swarm_trigger_comments WHERE rowid IN
           (SELECT c.rowid FROM swarm_trigger_comments c
             WHERE c.updated_at < ? AND NOT EXISTS
               (SELECT 1 FROM swarm_trigger_intents i WHERE i.owner = c.owner AND i.repository_id = c.repository_id
                  AND i.issue = c.issue AND i.generation = c.generation)
             LIMIT ?)`,
      )
      .bind(before, limit),
  ]);
  return results.reduce<number>((sum, result) => sum + batchChanges(result), 0);
}
