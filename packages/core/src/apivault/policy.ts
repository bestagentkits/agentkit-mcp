import type { PolicyEffect, PolicyRule } from '../policy/evaluate.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';

/**
 * Call policy of REST collections (ADR 0036), as people name it: `auto` runs a call without asking,
 * `ask` holds it for a person's approval, `deny` refuses it before anything is sent, and `inherit`
 * removes the rule so the next level (and finally the operation's risk default) decides. These are
 * the existing policy lattice's `invoke` effects at the `connection` (collection), `tool`
 * (endpoint) and `environment` levels, not a second policy system: any `deny` at any level wins,
 * then any `approve`, then any `allow`, then the account's
 * Automatic mode, then the risk default (`read` runs, anything else asks). How an operation came to
 * exist changes nothing: an imported one gets no rule of its own.
 */
export const POLICY_MODES = ['auto', 'ask', 'deny', 'inherit'] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/** The lattice effect of a mode; `inherit` has none (no row). */
export function modeEffect(mode: PolicyMode): PolicyEffect | null {
  switch (mode) {
    case 'auto':
      return 'allow';
    case 'ask':
      return 'approve';
    case 'deny':
      return 'deny';
    default:
      return null;
  }
}

/**
 * The mode several `invoke` rules at one target give together, with the lattice's order: any
 * unrecognised effect or `deny` is `deny`, then `ask`, then `auto`; no rule is `inherit`.
 */
export function modeOf(rules: readonly Pick<PolicyRule, 'effect'>[]): PolicyMode {
  if (rules.length === 0) return 'inherit';
  if (rules.some((rule) => rule.effect !== 'allow' && rule.effect !== 'approve')) return 'deny';
  if (rules.some((rule) => rule.effect === 'approve')) return 'ask';
  return 'auto';
}

/**
 * Who wrote a policy row: a person (`null`), a migrated environment binding, or `import`: the Ask that
 * earlier versions gave each imported operation. A migration removed those rows; one written since by
 * an older build still counts as a rule.
 */
export type PolicyOrigin = 'import' | 'environment_binding' | null;

/** The policy levels a REST collection's modes are set at. */
export type ModeLevel = 'connection' | 'tool' | 'environment';

/** The policy target of a mode: the collection, one of its operations, or one of its environments. */
export function modeTarget(level: ModeLevel, connectionId: string, name?: string): string {
  return level === 'connection' ? connectionId : `${connectionId}/${name ?? ''}`;
}

/** Rows of a policy origin that do not count against the per-owner policy cap. */
export const UNCAPPED_ORIGIN = 'import';

/**
 * The SQL condition that counts a row against the per-owner policy cap: every row a person wrote,
 * never one an older build wrote for an imported operation (see {@link PolicyOrigin}).
 */
export const CAPPED_POLICY_SQL = `(origin IS NULL OR origin <> '${UNCAPPED_ORIGIN}')`;

/**
 * Statements that set the `invoke` mode at one target: every `invoke` row at exactly that level and
 * target goes, then, unless the mode is `inherit`, one
 * row with the mode's effect is written. With `guard`, both run only while the guard holds (for
 * example while the environment it names exists, or while the owner's policy cap, not counting the
 * rows at this target, leaves room), so a refused change removes nothing either.
 */
export function setModeStatements(
  db: SqlDatabase,
  input: {
    owner: string;
    level: ModeLevel;
    target: string;
    mode: PolicyMode;
    now: number;
    origin?: PolicyOrigin;
    id?: string;
    guard?: { sql: string; params: SqlValue[] };
  },
): SqlStatement[] {
  const where = input.guard ? ` WHERE ${input.guard.sql}` : '';
  const statements = [
    db
      .prepare(
        `DELETE FROM policies WHERE owner = ? AND level = ? AND target = ? AND action = 'invoke'${
          input.guard ? ` AND ${input.guard.sql}` : ''
        }`,
      )
      .bind(input.owner, input.level, input.target, ...(input.guard?.params ?? [])),
  ];
  const effect = modeEffect(input.mode);
  if (effect !== null) {
    statements.push(
      db
        .prepare(
          `INSERT INTO policies (id, owner, level, target, action, effect, created_at, origin)
           SELECT ?, ?, ?, ?, 'invoke', ?, ?, ?${where}`,
        )
        .bind(
          input.id ?? crypto.randomUUID(),
          input.owner,
          input.level,
          input.target,
          effect,
          input.now,
          input.origin ?? null,
          ...(input.guard?.params ?? []),
        ),
    );
  }
  return statements;
}

/**
 * Statements that remove the operation-level `allow` rules of a deleted REST operation, to commit
 * after the deletion in its batch. A rule names its operation only by name, so an Auto left behind
 * would run a later, different operation of that name. An Ask or Deny stays: a rollback or an import
 * can bring the operation back, and a person's restriction must not be lost on the way. Runs only
 * once the operation is gone.
 */
export function forgetOperationPolicy(
  db: SqlDatabase,
  input: { owner: string; connectionId: string; name: string },
): SqlStatement[] {
  return [
    db
      .prepare(
        `DELETE FROM policies WHERE owner = ? AND level = 'tool' AND target = ? AND action = 'invoke' AND effect = 'allow'
           AND NOT EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?)`,
      )
      .bind(
        input.owner,
        modeTarget('tool', input.connectionId, input.name),
        input.owner,
        input.connectionId,
        input.name,
      ),
  ];
}

/** A policy row as the collection policy view reads it. */
export interface ModeRule {
  id: string;
  level: string;
  target: string;
  effect: string;
  origin: string | null;
}

/** The owner's `invoke` rules of one REST collection at the three mode levels: one query. */
export async function collectionRules(db: SqlDatabase, owner: string, connectionId: string): Promise<ModeRule[]> {
  const { results } = await db
    .prepare(
      `SELECT id, level, target, effect, origin FROM policies
       WHERE owner = ? AND action = 'invoke' AND (
         (level = 'connection' AND target = ?)
         OR (level IN ('tool', 'environment') AND substr(target, 1, length(?) + 1) = ? || '/'))
       ORDER BY level, target, id`,
    )
    .bind(owner, connectionId, connectionId, connectionId)
    .all<ModeRule>();
  return results;
}
