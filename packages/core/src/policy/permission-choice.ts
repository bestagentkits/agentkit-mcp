import type { SqlGuard } from '../audit/audit.js';
import { ownerAllowsAutomatic, type Principal } from '../auth/principal.js';
import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import type { PolicyEffect } from './evaluate.js';
import { permissionModeOf } from './permission-mode.js';

/**
 * What an account that never chose a permission mode gets (`PERMISSION_PRESET`): `automatic` runs
 * every tool the owner's rules do not hold or refuse, `review` holds each call that is not a `read`.
 */
export const PERMISSION_PRESETS = ['automatic', 'review'] as const;
export type PermissionPreset = (typeof PERMISSION_PRESETS)[number];

/** How long after its first notice an account from before the automatic preset switches to it. */
export const PRESET_NOTICE_MS = 24 * 60 * 60 * 1000;

/**
 * What is stored about an owner's choice; an owner without a row never chose. `mode` is `chosen`, when
 * the owner's rules alone say which mode (an account-wide `allow` is automatic, none asks), or
 * `notice`: an account older than the automatic preset, which keeps asking until it was told and
 * `automatic_at` (set with the first notice) has passed.
 */
export interface PermissionChoice {
  mode: string;
  automatic_at: number | null;
}

/** Reads the owner's {@link PermissionChoice}, for a caller that batches it with the rules. */
export function choiceStatement(db: SqlDatabase, owner: string): SqlStatement {
  return db.prepare('SELECT mode, automatic_at FROM permission_choices WHERE owner = ?').bind(owner);
}

/**
 * Records that the owner chose, in the batch of the change that says so. With `guard` only while it
 * holds, so a change that was refused in the batch records nothing.
 */
export function chosenStatement(db: SqlDatabase, owner: string, now: number, guard: SqlGuard): SqlStatement {
  return db
    .prepare(
      `INSERT INTO permission_choices (owner, mode, updated_at) SELECT ?, 'chosen', ? WHERE ${guard.sql}
       ON CONFLICT (owner) DO UPDATE SET mode = excluded.mode, automatic_at = NULL, updated_at = excluded.updated_at`,
    )
    .bind(owner, now, ...guard.params);
}

/** The owner's {@link PermissionChoice}, or null when they never chose. */
export function loadChoice(db: SqlDatabase, owner: string): Promise<PermissionChoice | null> {
  return choiceStatement(db, owner).first<PermissionChoice>();
}

/**
 * Whether the preset lets calls run without approval where only the risk default would hold them. It
 * never outranks a rule (see `automatic` in `evaluate.ts`) and never applies once the owner chose, so
 * removing the account-wide `allow` rule asks again. An unknown stored mode asks.
 */
export function isAutomatic(choice: PermissionChoice | null, preset: PermissionPreset, now: number): boolean {
  if (choice === null) return preset === 'automatic';
  return (
    choice.mode === 'notice' && preset === 'automatic' && choice.automatic_at !== null && choice.automatic_at <= now
  );
}

/**
 * Whether the caller's own calls run in automatic mode. A service principal's tenant has no person who
 * chose or was told, so the preset and the stored choice never cover it: only its owner's setting,
 * signed in its token, does (ADR 0052).
 */
export function callsAutomatically(
  principal: Principal,
  choice: PermissionChoice | null,
  preset: PermissionPreset,
  now: number,
): boolean {
  return principal.kind === 'service' ? ownerAllowsAutomatic(principal) : isAutomatic(choice, preset, now);
}

/**
 * One value holding what {@link accountIsAutomatic} decides from, for work that runs without a caller (a
 * catalog refresh): the owner's account-wide rules, its stored choice and, for a service client's
 * tenant, the mode its newest token carried. One expression, so it joins a query that runs anyway.
 */
export function accountValue(owner: string): { sql: string; params: string[] } {
  return {
    sql: `(SELECT json_object(
      'effects', (SELECT json_group_array(effect) FROM policies
                  WHERE owner = ? AND action = 'invoke' AND level = 'user' AND target = '*'),
      'choice', (SELECT json_object('mode', mode, 'automatic_at', automatic_at) FROM permission_choices WHERE owner = ?),
      'tenant', EXISTS (SELECT 1 FROM service_tenants WHERE subject = ?),
      'agentMode', (SELECT agent_mode FROM service_tenants WHERE subject = ?)))`,
    params: [owner, owner, owner, owner],
  };
}

/** What a service client's subject starts with, for a tenant whose record was never written. */
const SERVICE_SUBJECT = 'aksvc_';

/**
 * Whether the account is in automatic mode, from its {@link accountValue}. A service client's setting is
 * the one its newest token carried (ADR 0052), never the preset. A value it cannot read is not automatic.
 */
export function accountIsAutomatic(owner: string, value: unknown, preset: PermissionPreset, now: number): boolean {
  if (typeof value !== 'string') return false;
  const account = JSON.parse(value) as {
    effects: string;
    choice: string | null;
    tenant: number;
    agentMode: string | null;
  };
  const nested = <T>(json: unknown) => (typeof json === 'string' ? JSON.parse(json) : json) as T;
  const automatic =
    account.tenant || owner.startsWith(SERVICE_SUBJECT)
      ? account.agentMode === 'automatic'
      : isAutomatic(nested<PermissionChoice | null>(account.choice), preset, now);
  const rules = nested<PolicyEffect[]>(account.effects).map((effect) => ({ effect }));
  return permissionModeOf(rules, automatic) === 'allow_all';
}

/** The announced or still unannounced (`at: null`) switch to the automatic preset, if one is ahead. */
export function upcomingSwitch(
  choice: PermissionChoice | null,
  preset: PermissionPreset,
  now: number,
): { mode: 'allow_all'; at: number | null } | null {
  if (preset !== 'automatic' || choice?.mode !== 'notice' || isAutomatic(choice, preset, now)) return null;
  return { mode: 'allow_all', at: choice.automatic_at };
}
