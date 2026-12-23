import type { PolicyEffect, PolicyRule } from '../policy/evaluate.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';

/**
 * Call policy of REST collections (ADR 0036), as people name it: `auto` runs a call without asking,
 * `ask` holds it for a person's approval, `deny` refuses it before anything is sent, and `inherit`
 * removes the rule so the next level (and finally the operation's risk default) decides. These are
 * the existing policy lattice's `invoke` effects at the `connection` (collection), `tool`
 * (endpoint) and `environment` levels, not a second policy system: any `deny` at any level wins,
 * then any `approve`, then any `allow`, then the account's
 * Automatic mode, then the risk default (`read` runs, anything else asks).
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

/** Who wrote a policy row: a person (`null`), an import's default, or a migrated environment binding. */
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
 * never an imported operation's default (those are bounded by the operation limits instead and go
 * with their operation).
 */
export const CAPPED_POLICY_SQL = `(origin IS NULL OR origin <> '${UNCAPPED_ORIGIN}')`;

/**
 * Statements that set the `invoke` mode at one target: every `invoke` row at exactly that level and
 * target goes (a person's and an import's default alike), then, unless the mode is `inherit`, one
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

/** How a REST operation came to exist: entered by a manager, or imported from a document. */
export type OperationOrigin = 'manual' | 'import';

/**
 * The default policy of newly created REST operations, as statements to commit in the same batch
 * as the operations themselves. An imported operation (`origin: "import"`) defaults to Ask: one
 * `tool`-level `invoke` row with effect `approve` and origin `import` per operation, written only
 * while the operation exists and no `invoke` rule targets it yet (a person's rule wins). Such a row
 * does not count against the per-owner policy cap, goes when its operation is deleted (a trigger,
 * and {@link forgetOperationPolicy} with a person's rules), and is replaced when a person sets the
 * operation's mode. A manually entered operation gets no
 * row: its risk default decides (a `read` runs; anything else asks unless
 * the account runs in Automatic mode).
 *
 * Ask holds every call for approval even when a broader `auto` rule exists; deny still wins.
 */
export function defaultImportedPolicy(
  db: SqlDatabase,
  input: { owner: string; connectionId: string; operations: readonly string[]; origin: OperationOrigin; now: number },
): SqlStatement[] {
  if (input.origin !== 'import') return [];
  return input.operations.map((name) => {
    const target = modeTarget('tool', input.connectionId, name);
    return db
      .prepare(
        `INSERT INTO policies (id, owner, level, target, action, effect, created_at, origin)
         SELECT ?, ?, 'tool', ?, 'invoke', 'approve', ?, 'import'
         WHERE EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?)
           AND NOT EXISTS (SELECT 1 FROM policies WHERE owner = ? AND level = 'tool' AND target = ? AND action = 'invoke')`,
      )
      .bind(
        crypto.randomUUID(),
        input.owner,
        target,
        input.now,
        input.owner,
        input.connectionId,
        name,
        input.owner,
        target,
      );
  });
}

/**
 * Statements that remove the operation-level `invoke` rules of a deleted REST operation, a person's
 * and an import's default alike, to commit after the deletion in its batch. A rule names its
 * operation only by name, so a rule left behind would decide for a later, different operation of
 * that name: a person's Auto would suppress the Ask default of the next import. Runs only once the
 * operation is gone.
 */
export function forgetOperationPolicy(
  db: SqlDatabase,
  input: { owner: string; connectionId: string; name: string },
): SqlStatement[] {
  return [
    db
      .prepare(
        `DELETE FROM policies WHERE owner = ? AND level = 'tool' AND target = ? AND action = 'invoke'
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
