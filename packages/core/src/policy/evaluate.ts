import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import { classifyToolRisk, isToolRisk, parseAnnotations, type ToolRisk } from './risk.js';

/**
 * Policy levels. `environment` applies to calls of a REST connection sent in one of its environments
 * (ADR 0036); its `target` is `<connectionId>/<environmentId>` and it decides only once the call's
 * environment is known.
 */
export type PolicyLevel = 'instance' | 'user' | 'connection' | 'tool' | 'environment';
export type PolicyAction = 'discover' | 'invoke';
export type PolicyEffect = 'allow' | 'deny' | 'approve';

/**
 * A rule at any level. `target` is `*`, `<connectionId>`, `<connectionId>/<toolName>` or, at the
 * `environment` level, `<connectionId>/<environmentId>`.
 */
export interface PolicyRule {
  id: string;
  level: PolicyLevel;
  target: string;
  action: PolicyAction;
  /** Kept as a string: a stored value outside {@link PolicyEffect} fails closed as a deny. */
  effect: string;
}

/** Operator rules from instance configuration; they apply to every owner. */
export type InstancePolicy = Omit<PolicyRule, 'level'>;

/** Machine-readable decision reasons. */
export type DecisionReason =
  | 'tool_not_found'
  | 'tool_disabled'
  | 'schema_drift'
  | 'catalog_stale'
  | 'policy_deny'
  | 'policy_invalid'
  | 'policy_approve'
  | 'policy_allow'
  | 'discover_allowed'
  | 'risk_read'
  | 'risk_read_hinted'
  | 'risk_write'
  | 'risk_destructive'
  | 'risk_unknown'
  /** Not a `read` and no rule matched, but the account runs in automatic mode (ADR 0050). */
  | 'automatic_mode'
  /** A replayed call of an operation that is not a `read` (ADR 0036): always re-approved. */
  | 'replay_requires_approval';

export interface Decision {
  effect: 'allow' | 'deny' | 'approval_required';
  reason: DecisionReason;
  /** Ids of the policies that produced the effect, when a policy decided. */
  matched?: string[];
}

/** The `catalog_tools` columns the evaluator reads. */
export interface CatalogToolRow {
  connection_id: string;
  owner: string;
  name: string;
  fingerprint: string;
  approved_fingerprint: string | null;
  annotations: string | null;
  risk: string;
  /** `active`, `quarantined` or `stale`; any value other than `active` gates invocation. */
  state: string;
  enabled: number;
  discovered_at: number;
}

export interface EvaluateInput {
  /** Token subject of the caller; must own the catalog row. */
  subject: string;
  action: PolicyAction;
  tool: CatalogToolRow;
  instancePolicies?: readonly InstancePolicy[];
  /** When set, a row discovered longer ago than this is `catalog_stale`. Milliseconds. */
  maxCatalogAgeMs?: number;
  /** Clock in Unix milliseconds. */
  now?: number;
  /**
   * The REST environment the call is sent in, once known: `environment` rules for it then apply.
   * Without it no `environment` rule matches.
   */
  environmentId?: string;
  /**
   * The account runs in automatic mode (`isAutomatic`): the risk default allows instead of asking.
   * Every rule still wins. Absent means ask, so a caller that does not know the mode fails closed.
   */
  automatic?: boolean;
}

/**
 * Loads the owner's policies that apply to one tool and action, with the `environment` rules of the
 * tool's connection (which {@link decide} applies only for the environment a call names). Never
 * reads other owners' rows.
 */
export async function loadPolicies(
  db: SqlDatabase,
  owner: string,
  action: PolicyAction,
  connectionId: string,
  toolName: string,
): Promise<PolicyRule[]> {
  const { results } = await policyStatement(db, owner, action, connectionId, toolName).all<PolicyRule>();
  return results;
}

/** The statement {@link loadPolicies} runs, for a caller that batches it with another read. */
export function policyStatement(
  db: SqlDatabase,
  owner: string,
  action: PolicyAction,
  connectionId: string,
  toolName: string,
): SqlStatement {
  return db
    .prepare(
      `SELECT id, level, target, action, effect FROM policies
       WHERE owner = ? AND action = ? AND (
         (level = 'user' AND target = '*') OR (level = 'connection' AND target = ?) OR (level = 'tool' AND target = ?)
         OR (level = 'environment' AND substr(target, 1, length(?) + 1) = ? || '/')
       ) ORDER BY id`,
    )
    .bind(owner, action, connectionId, `${connectionId}/${toolName}`, connectionId, connectionId);
}

/**
 * Evaluates one action on one catalog row with the deny-wins lattice.
 *
 * Scopes come first and are the caller's job: check `mcp:discover` / `mcp:invoke` with `hasScope`
 * before calling this. No policy effect, including `allow`, can grant what the token's scopes do
 * not, and no policy crosses owners (rows are loaded by owner, and a row owned by someone else is
 * `tool_not_found`).
 */
export async function evaluatePolicy(db: SqlDatabase, input: EvaluateInput): Promise<Decision> {
  if (input.tool.owner !== input.subject) return { effect: 'deny', reason: 'tool_not_found' };
  const userRules = await loadPolicies(db, input.subject, input.action, input.tool.connection_id, input.tool.name);
  return decide(input, userRules);
}

/**
 * Pure decision over already loaded rules. Order:
 * 1. owner check, then for `invoke` the tool state gates: disabled, schema drift, stale catalog;
 * 2. any `deny` (or an unrecognised effect) at any level denies;
 * 3. `discover` is otherwise allowed: listing never implies invocation;
 * 4. any `approve` requires approval, else any `allow` allows (an explicit override of the risk
 *    default, still bounded by the caller's scope check);
 * 5. otherwise the risk default: `read` (hinted or not) allows, everything else needs approval,
 *    unless the account runs in automatic mode.
 */
export function decide(input: EvaluateInput, userRules: readonly PolicyRule[]): Decision {
  const { tool, action } = input;
  if (tool.owner !== input.subject) return { effect: 'deny', reason: 'tool_not_found' };
  if (action === 'invoke') {
    const gate = stateGate(tool, input.now ?? Date.now(), input.maxCatalogAgeMs);
    if (gate) return { effect: 'deny', reason: gate };
  }
  const rules = [
    ...instanceRules(input),
    ...userRules.filter((rule) => rule.level !== 'instance' && appliesTo(rule, tool, action, input.environmentId)),
  ];

  const invalid = ids(rules.filter((rule) => !isEffect(rule.effect)));
  if (invalid.length) return { effect: 'deny', reason: 'policy_invalid', matched: invalid };
  const denies = ids(rules.filter((rule) => rule.effect === 'deny'));
  if (denies.length) return { effect: 'deny', reason: 'policy_deny', matched: denies };
  if (action === 'discover') return { effect: 'allow', reason: 'discover_allowed' };

  const approves = ids(rules.filter((rule) => rule.effect === 'approve'));
  if (approves.length) return { effect: 'approval_required', reason: 'policy_approve', matched: approves };
  const allows = ids(rules.filter((rule) => rule.effect === 'allow'));
  if (allows.length) return { effect: 'allow', reason: 'policy_allow', matched: allows };
  return riskDefault(tool, input.automatic === true);
}

/**
 * Decision for an operation on a connection as a whole rather than on one tool: reading one of its
 * resources, getting one of its prompts or completing an argument of either. Such an operation is
 * read-only, so only user-level (`*`) and connection-level rules for the connection apply, with the
 * same lattice as {@link decide}: an unrecognised effect or any `deny` denies, `discover` is
 * otherwise allowed, and for `invoke` an `approve` rule requires approval (which these operations
 * cannot obtain, so callers refuse it), an `allow` allows and the default is the read-only allow.
 * Tool-level rules name a tool and never match.
 */
export function decideConnectionOperation(
  action: PolicyAction,
  connectionId: string,
  userRules: readonly PolicyRule[],
): Decision {
  const rules = userRules.filter(
    (rule) =>
      rule.action === action &&
      ((rule.level === 'user' && rule.target === '*') || (rule.level === 'connection' && rule.target === connectionId)),
  );
  const invalid = ids(rules.filter((rule) => !isEffect(rule.effect)));
  if (invalid.length) return { effect: 'deny', reason: 'policy_invalid', matched: invalid };
  const denies = ids(rules.filter((rule) => rule.effect === 'deny'));
  if (denies.length) return { effect: 'deny', reason: 'policy_deny', matched: denies };
  if (action === 'discover') return { effect: 'allow', reason: 'discover_allowed' };
  const approves = ids(rules.filter((rule) => rule.effect === 'approve'));
  if (approves.length) return { effect: 'approval_required', reason: 'policy_approve', matched: approves };
  const allows = ids(rules.filter((rule) => rule.effect === 'allow'));
  if (allows.length) return { effect: 'allow', reason: 'policy_allow', matched: allows };
  return { effect: 'allow', reason: 'risk_read' };
}

/** The tool's risk: a valid stored `risk` column wins, else the annotation classifier. */
export function toolRisk(tool: Pick<CatalogToolRow, 'risk' | 'annotations'>): { risk: ToolRisk; hinted: boolean } {
  const classified = classifyToolRisk(parseAnnotations(tool.annotations));
  if (!isToolRisk(tool.risk)) return classified;
  // A stored `read` that matches a bare upstream read-only hint is still only a hint.
  return { risk: tool.risk, hinted: tool.risk === 'read' && classified.hinted };
}

function riskDefault(tool: CatalogToolRow, automatic: boolean): Decision {
  const { risk, hinted } = toolRisk(tool);
  if (risk === 'read') return { effect: 'allow', reason: hinted ? 'risk_read_hinted' : 'risk_read' };
  if (automatic) return { effect: 'allow', reason: 'automatic_mode' };
  return { effect: 'approval_required', reason: `risk_${risk}` };
}

function stateGate(tool: CatalogToolRow, now: number, maxAgeMs: number | undefined): DecisionReason | undefined {
  if (tool.enabled !== 1) return 'tool_disabled';
  if (tool.state === 'quarantined' || tool.fingerprint !== tool.approved_fingerprint) return 'schema_drift';
  if (tool.state !== 'active') return 'catalog_stale';
  if (maxAgeMs !== undefined && now - tool.discovered_at > maxAgeMs) return 'catalog_stale';
  return undefined;
}

function instanceRules(input: EvaluateInput): PolicyRule[] {
  return (input.instancePolicies ?? [])
    .map((rule): PolicyRule => ({ ...rule, level: 'instance' }))
    .filter((rule) => appliesTo(rule, input.tool, input.action));
}

function appliesTo(rule: PolicyRule, tool: CatalogToolRow, action: PolicyAction, environmentId?: string): boolean {
  if (rule.action !== action) return false;
  switch (rule.level) {
    case 'instance':
      return rule.target === '*' || rule.target === tool.connection_id || rule.target === toolTarget(tool);
    case 'user':
      return rule.target === '*';
    case 'connection':
      return rule.target === tool.connection_id;
    case 'tool':
      return rule.target === toolTarget(tool);
    case 'environment':
      return environmentId !== undefined && rule.target === `${tool.connection_id}/${environmentId}`;
    default:
      return false;
  }
}

function toolTarget(tool: CatalogToolRow): string {
  return `${tool.connection_id}/${tool.name}`;
}

function isEffect(value: string): value is PolicyEffect {
  return value === 'allow' || value === 'deny' || value === 'approve';
}

function ids(rules: PolicyRule[]): string[] {
  return rules.map((rule) => rule.id);
}
