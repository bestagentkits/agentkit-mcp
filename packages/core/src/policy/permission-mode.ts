import type { PolicyEffect, PolicyRule } from './evaluate.js';

/**
 * The account-wide permission mode for invoking upstream tools, as people name it. It is not a
 * second policy system: it is the owner's user-level (`*`) `invoke` rule of the existing lattice.
 *
 * - `default` (shown as "Review risky actions"): no user-level `invoke` rule and a stored choice to be
 *   asked, so each tool's risk default decides (`read` runs, any other risk is held for approval).
 * - `allow_all` (shown as "Automatic"): every tool runs without an approval prompt. Choosing it writes
 *   one user-level `invoke` `allow` rule; an account that never chose gets it from the instance's
 *   preset without a rule (`permission-choice.ts`).
 *   Connection and tool overrides still win: any `deny` refuses and any `approve` asks, at any level.
 *   The tool state gates (disabled, quarantined, drifted or stale tools) and the token's scopes,
 *   exposure profile and discover rules still apply, and every call is still audited.
 * - `custom` (read only): user-level `invoke` rules other than exactly one `allow`, written through
 *   `POST /policies` (for example an account-wide `approve` or `deny`).
 */
export const PERMISSION_MODES = ['default', 'allow_all'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * A connection or tool override, with the vocabulary of the API Vault policy modes: `auto` runs
 * without asking (`allow`), `ask` holds each call for approval (`approve`), `deny` refuses it, and
 * `inherit` removes the override so the account mode (or the risk default) decides.
 */
export const OVERRIDE_MODES = ['inherit', 'auto', 'ask', 'deny'] as const;
export type OverrideMode = (typeof OVERRIDE_MODES)[number];

/** The lattice effect an override writes; `inherit` writes none. */
export function overrideEffect(mode: OverrideMode): PolicyEffect | null {
  if (mode === 'auto') return 'allow';
  if (mode === 'ask') return 'approve';
  if (mode === 'deny') return 'deny';
  return null;
}

/**
 * The mode several `invoke` rules at one target give together, in the lattice's order: any
 * unrecognised effect or `deny` is `deny`, then `ask`, then `auto`; no rule is `inherit`.
 */
export function overrideModeOf(rules: readonly Pick<PolicyRule, 'effect'>[]): OverrideMode {
  if (rules.length === 0) return 'inherit';
  if (rules.some((rule) => rule.effect !== 'allow' && rule.effect !== 'approve')) return 'deny';
  if (rules.some((rule) => rule.effect === 'approve')) return 'ask';
  return 'auto';
}

/** The account mode the owner's user-level `invoke` rules give, or without one the stored choice or preset. */
export function permissionModeOf(
  userRules: readonly Pick<PolicyRule, 'effect'>[],
  automatic: boolean,
): PermissionMode | 'custom' {
  if (userRules.length === 0) return automatic ? 'allow_all' : 'default';
  if (userRules.length === 1 && userRules[0]?.effect === 'allow') return 'allow_all';
  return 'custom';
}
