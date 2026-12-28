import * as z from 'zod/v4';
import { logFailure } from '../../observability/log-line.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { SwarmFailureCode } from '../failure.js';
import { checkedStatusConnector, type GitHubStatusConnector, type StatusComment } from '../github-connection.js';
import { triggerCommentKey } from './store.js';

/** After these, a comment that could not be written is left alone. */
const MAX_TRIES = 8;
const FIRST_RETRY_MS = 60_000;
const LONGEST_RETRY_MS = 60 * 60 * 1000;
/** Longer than a call to the GitHub Worker may take, so two callers never write at once. */
const LEASE_MS = 5 * 60_000;

/** Whether status comments can be written for a repository. */
export type CommentAbility = 'on' | 'permission_missing' | 'unavailable';

export type CommentRefusal = Extract<
  NonNullable<StatusComment['reason']>,
  'day_limit' | 'approval_required' | 'busy' | 'spending_limit' | 'owner_stopped' | 'not_possible'
>;

const REFUSALS: Partial<Record<SwarmFailureCode | 'day_limit' | 'month_limit' | 'approval_required', CommentRefusal>> =
  {
    day_limit: 'day_limit',
    month_limit: 'spending_limit',
    approval_required: 'approval_required',
    run_limit: 'busy',
    limit_reached: 'spending_limit',
    gateway_limit: 'spending_limit',
    emergency_stopped: 'owner_stopped',
    app_stopped: 'owner_stopped',
  };
/** The fixed words a refusal is told in. A reason of the gateway never reaches GitHub as it is. */
export const refusalOf = (code: string): CommentRefusal => REFUSALS[code as keyof typeof REFUSALS] ?? 'not_possible';

export interface CommentIntent {
  owner: string;
  repositoryId: number;
  issue: number;
  generation: number;
}

interface DueRow {
  owner: string;
  repository_id: number;
  issue: number;
  generation: number;
  rule_id: string;
  run_id: string | null;
  refusal: CommentRefusal | null;
  posted: string | null;
  comment_id: number | null;
  tries: number;
  revision: number;
  created_at: number;
  installation_id: number;
  rule_state: string;
  github_user_id: number;
  connected: number | null;
  phase: string | null;
  run_state: string | null;
  pull_url: string | null;
}

const pullNumber = z
  .string()
  .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d{0,9}$/)
  .transform((url) => Number(url.slice(url.lastIndexOf('/') + 1)));

const DUE = `SELECT c.*, t.installation_id, t.state AS rule_state, t.github_user_id,
    a.github_user_id AS connected, r.phase, r.state AS run_state,
    (SELECT json_extract(effect.value, '$.receipt')
       FROM json_each(r.snapshot, '$.assignments') done, json_each(done.value, '$.effects') effect
      WHERE json_extract(effect.value, '$.kind') = 'pull_request'
        AND json_extract(effect.value, '$.state') = 'applied' LIMIT 1) AS pull_url
  FROM swarm_trigger_comments c
  JOIN swarm_triggers t ON t.id = c.rule_id
  LEFT JOIN swarm_github_accounts a ON a.owner = c.owner
  LEFT JOIN swarm_runs r ON r.owner = c.owner AND r.id = c.run_id
  WHERE c.next_at <= ?1 AND c.lease_until <= ?1
    AND (c.posted IS NULL OR c.run_id IS NULL OR r.phase IS NULL OR r.phase NOT IN ('starting', 'running'))
  ORDER BY c.next_at LIMIT ?2`;

const KEY = 'owner = ? AND repository_id = ? AND issue = ? AND generation = ?';
const keyOf = (row: DueRow) => [row.owner, row.repository_id, row.issue, row.generation];

export interface StatusCommentDeps {
  db: SqlDatabase;
  now(): number;
  connector: GitHubStatusConnector | undefined;
  /** The Swarm page of the console. */
  consoleUrl: string;
}

/**
 * The one comment a trigger leaves on its issue (ADR 0070), edited in place from started to its end.
 * The gateway only picks a state and a fixed reason; the GitHub Worker writes the words. A comment
 * that cannot be written changes nothing about the run.
 */
export function createStatusComments(deps: StatusCommentDeps) {
  const { db, now } = deps;
  const connector = deps.connector && checkedStatusConnector(deps.connector);

  /** What the row has to say now, or null while there is nothing to say yet. */
  function wanted(row: DueRow): Pick<StatusComment, 'state' | 'reason' | 'pullRequest' | 'consoleUrl'> | null {
    if (row.run_id === null) {
      if (!row.refusal) return null;
      const consoleUrl = `${deps.consoleUrl}/triggers`;
      return { state: 'refused', reason: row.refusal, pullRequest: null, consoleUrl };
    }
    if (row.phase === null) return null;
    const consoleUrl = `${deps.consoleUrl}/${row.run_id}`;
    if (row.phase === 'starting' || row.phase === 'running') {
      return { state: 'started', reason: null, pullRequest: null, consoleUrl };
    }
    const found = pullNumber.safeParse(row.pull_url);
    const pullRequest = found.success ? found.data : null;
    if (row.run_state === 'completed') return { state: 'finished', reason: null, pullRequest, consoleUrl };
    if (row.run_state === 'partial') return { state: 'finished', reason: 'partly', pullRequest, consoleUrl };
    const reason = row.run_state === 'cancelled' ? 'cancelled' : row.run_state === 'expired' ? 'out_of_time' : 'failed';
    return { state: 'stopped', reason, pullRequest, consoleUrl };
  }

  /** Nothing is stored about the outcome when a newer state arrived meanwhile: it stays due. */
  async function settle(
    row: DueRow,
    result: { posted?: string; commentId: number | null; nextAt: number | null; tries: number },
  ): Promise<void> {
    await db
      .prepare(
        `UPDATE swarm_trigger_comments SET lease_until = 0, comment_id = COALESCE(?, comment_id), updated_at = ?,
           posted = CASE WHEN revision = ? THEN COALESCE(?, posted) ELSE posted END,
           next_at = CASE WHEN revision = ? THEN ? ELSE next_at END,
           tries = CASE WHEN revision = ? THEN ? ELSE tries END
         WHERE ${KEY}`,
      )
      .bind(
        result.commentId,
        now(),
        row.revision,
        result.posted ?? null,
        row.revision,
        result.nextAt,
        row.revision,
        result.tries,
        ...keyOf(row),
      )
      .run();
  }

  const blocked = (ruleId: string, value: 'permission' | null) =>
    db
      .prepare('UPDATE swarm_triggers SET comment_block = ?1 WHERE id = ?2 AND comment_block IS NOT ?1')
      .bind(value, ruleId)
      .run();

  async function post(row: DueRow): Promise<void> {
    // A row another pass has settled since it was read is not written from this old copy.
    const claimed = await db
      .prepare(
        `UPDATE swarm_trigger_comments SET lease_until = ?
         WHERE ${KEY} AND lease_until <= ? AND revision = ? AND posted IS ? AND tries = ?`,
      )
      .bind(now() + LEASE_MS, ...keyOf(row), now(), row.revision, row.posted, row.tries)
      .run();
    if (claimed.meta.changes === 0) return;
    const status = wanted(row);
    if (!status || !connector) {
      await settle(row, { commentId: null, nextAt: null, tries: row.tries });
      return;
    }
    const answer = await connector.comment({
      installationId: row.installation_id,
      repositoryId: row.repository_id,
      issue: row.issue,
      key: triggerCommentKey(row.rule_id, row),
      ...status,
      commentId: row.comment_id,
      // A minute of room for a clock that runs ahead of GitHub's.
      since: Math.max(0, row.created_at - 60_000),
      // Once the owner took the rule or their account away, only what already stands is put right.
      create: row.rule_state !== 'revoked' && row.connected === row.github_user_id,
    });
    if (answer.ok) {
      // A working run is read again when it ended; the query leaves it out until then.
      const nextAt = status.state === 'started' && answer.commentId !== null ? now() : null;
      await settle(row, { posted: status.state, commentId: answer.commentId, nextAt, tries: 0 });
      if (answer.commentId !== null) await blocked(row.rule_id, null);
      return;
    }
    if (answer.reason === 'permission_missing') {
      await blocked(row.rule_id, 'permission');
      await settle(row, { commentId: null, nextAt: null, tries: row.tries });
      return;
    }
    const tries = row.tries + 1;
    const wait = Math.min(FIRST_RETRY_MS * 2 ** row.tries, LONGEST_RETRY_MS);
    await settle(row, { commentId: null, nextAt: tries >= MAX_TRIES ? null : now() + wait, tries });
  }

  /** A new state of an intent's comment. The same state again changes nothing. */
  async function note(rule: { id: string }, intent: CommentIntent, runId: string | null, refusal: string | null) {
    const at = now();
    await db
      .prepare(
        `INSERT INTO swarm_trigger_comments (owner, repository_id, issue, generation, rule_id, run_id, refusal,
           next_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?8)
         ON CONFLICT (owner, repository_id, issue, generation) DO UPDATE SET
           rule_id = ?5, run_id = ?6, refusal = ?7, posted = NULL, tries = 0, next_at = ?8, updated_at = ?8,
           revision = revision + 1
         WHERE (?6 IS NOT NULL AND swarm_trigger_comments.run_id IS NOT ?6)
           OR (?6 IS NULL AND swarm_trigger_comments.run_id IS NULL AND swarm_trigger_comments.refusal IS NOT ?7)`,
      )
      .bind(intent.owner, intent.repositoryId, intent.issue, intent.generation, rule.id, runId, refusal, at)
      .run();
  }

  /** A failure to record a comment never fails what asked for it. */
  const quietly = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      logFailure('gateway.swarm', 'status_comment_failed', error);
    }
  };

  return {
    started: (rule: { id: string }, intent: CommentIntent, runId: string) =>
      connector ? quietly(() => note(rule, intent, runId, null)) : Promise.resolve(),

    refused: (rule: { id: string }, intent: CommentIntent, code: string) =>
      connector ? quietly(() => note(rule, intent, null, refusalOf(code))) : Promise.resolve(),

    async ability(installationId: number, repositoryId: number): Promise<CommentAbility> {
      if (!connector) return 'unavailable';
      const answer = await connector.permitted({ installationId, repositoryId });
      if (!answer.ok) return 'unavailable';
      return answer.permitted ? 'on' : 'permission_missing';
    },

    available: connector !== undefined,

    /** Write what is due. Never throws; returns how many rows it took up. */
    async postDue(limit: number): Promise<number> {
      if (!connector) return 0;
      let taken = 0;
      await quietly(async () => {
        const { results } = await db.prepare(DUE).bind(now(), limit).all<DueRow>();
        for (const row of results) {
          taken += 1;
          await quietly(() => post(row));
        }
      });
      return taken;
    },
  };
}
export type StatusComments = ReturnType<typeof createStatusComments>;
