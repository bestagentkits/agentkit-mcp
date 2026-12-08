import * as z from 'zod/v4';
import { type AuditSink, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { DEFAULT_DECISION_CONFIG, DecisionConfig, parseStoredConfig } from '../../decisions/decision-config.js';
import { logFailure } from '../../observability/log-line.js';
import { batchRows, type SqlDatabase } from '../../store/sql.js';

/**
 * Storage of each owner's Decision Layer config (migration `0026_decision_configs`): one row per
 * owner, absent while the defaults apply. Only {@link writeDecisionConfig} changes it, committed
 * with its durable audit record; reads never cross owners.
 */

/** The audit action of a config change. */
export const DECISION_CONFIG_UPDATE_ACTION = 'gateway.decisions.config.update';

export const DecisionConfigView = z.object({
  config: DecisionConfig,
  revision: z.number().int().min(0).describe('0 while the defaults apply; pass it back to change the config'),
  isDefault: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type DecisionConfigView = z.infer<typeof DecisionConfigView>;

interface ConfigRow {
  config: string;
  revision: number;
  updated_at: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

function viewOf(row: ConfigRow | null | undefined): DecisionConfigView {
  if (!row) return { config: DEFAULT_DECISION_CONFIG, revision: 0, isDefault: true, updatedAt: null };
  const config = parseStoredConfig(row.config);
  if (!config) {
    // Preferences only: falling back to the defaults can make routing less specific, never wider.
    logFailure('gateway.decisions', 'config_unreadable', new Error('stored decision config does not parse'));
  }
  return {
    config: config ?? DEFAULT_DECISION_CONFIG,
    revision: row.revision,
    isDefault: config === null,
    updatedAt: iso(row.updated_at),
  };
}

/** The owner's config, defaults filled in. One query; throws when storage does not answer. */
export async function readDecisionConfig(db: SqlDatabase, owner: string): Promise<DecisionConfigView> {
  const row = await db
    .prepare('SELECT config, revision, updated_at FROM decision_configs WHERE owner = ?')
    .bind(owner)
    .first<ConfigRow>();
  return viewOf(row);
}

export type DecisionConfigWriteResult = { ok: true; view: DecisionConfigView } | { ok: false; error: 'conflict' };

/**
 * Replace the principal's config, committed in one batch with its durable audit record: a change
 * whose record cannot be stored is not applied (it throws `AuditWriteError`). With `expectedRevision`
 * the write applies only while the stored revision still equals it (0: no config stored yet), so two
 * editors cannot silently overwrite each other; a refused write records nothing.
 */
export async function writeDecisionConfig(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  config: DecisionConfig,
  expectedRevision: number | undefined,
  now: number,
): Promise<DecisionConfigWriteResult> {
  const owner = principal.subject;
  const changeId = crypto.randomUUID();
  const expected = expectedRevision ?? null;
  const text = JSON.stringify(config);
  const [result] = await recordWithChange(db, audit, principal, {
    statements: [
      db
        .prepare(
          `INSERT INTO decision_configs (owner, config, revision, change_id, updated_at)
           SELECT ?, ?, 1, ?, ?
           WHERE ? IS NULL OR ? = 0 OR EXISTS (SELECT 1 FROM decision_configs WHERE owner = ?)
           ON CONFLICT (owner) DO UPDATE SET config = excluded.config, revision = decision_configs.revision + 1,
             change_id = excluded.change_id, updated_at = excluded.updated_at
             WHERE ? IS NULL OR decision_configs.revision = ?
           RETURNING config, revision, updated_at`,
        )
        .bind(owner, text, changeId, now, expected, expected, owner, expected, expected),
    ],
    event: {
      action: DECISION_CONFIG_UPDATE_ACTION,
      outcome: 'success',
      target: 'decision_config',
      // Counts only: rules name connections and tags, which the config itself keeps.
      detail: {
        maxRecommendations: config.maxRecommendations,
        kinds: config.kinds.join(','),
        rules: config.rules.length,
      },
    },
    guard: {
      sql: 'EXISTS (SELECT 1 FROM decision_configs WHERE owner = ? AND change_id = ?)',
      params: [owner, changeId],
    },
    applied: (results) => batchRows<ConfigRow>(results[0]).length > 0,
  });
  const [row] = batchRows<ConfigRow>(result);
  if (!row) return { ok: false, error: 'conflict' };
  return { ok: true, view: viewOf(row) };
}
