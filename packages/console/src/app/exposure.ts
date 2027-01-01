import type { PolicyView, ProfileView } from '@agentkit-mcp/core/console-api';

/**
 * Exposure helpers: what the effective profile means for one connection or tool, and the profile
 * change that pins or unpins a tool or sets the mode. Pure, so they are tested without a browser.
 */

export const EXPOSURE_MODES = ['hybrid', 'on_demand', 'direct'] as const;
export type ExposureMode = (typeof EXPOSURE_MODES)[number];

export const MODE_LABELS: Record<ExposureMode, string> = {
  hybrid: 'Hybrid: the core tools, which find and run everything else, plus the tools you pin',
  on_demand: 'On demand: only the meta-tools; agents search and call tools through them',
  direct: 'Direct: every connected MCP tool in scope listed by itself; API endpoints and database queries never are',
};

/** Name of the default profile the console creates when the owner stores none yet. */
export const CONSOLE_PROFILE_NAME = 'default';

/** The `<connectionId>/<toolName>` reference profiles and policies use. */
export const toolRef = (connectionId: string, name: string) => `${connectionId}/${name}`;

/** Whether the profile serves this connection at all. */
export const connectionInScope = (profile: ProfileView, connectionId: string) =>
  profile.connections === null || profile.connections.includes(connectionId);

/** Whether the profile's allow list lets this tool through (the connection must be in scope too). */
export const toolInScope = (profile: ProfileView, connectionId: string, name: string) =>
  connectionInScope(profile, connectionId) &&
  (profile.tools === null || profile.tools.includes(toolRef(connectionId, name)));

/** The change a console request makes to the effective profile. */
export type ProfileChange =
  | {
      kind: 'create';
      body: { name: string; mode: ExposureMode; hybridLimit: number; pinned: string[] };
    }
  | {
      kind: 'patch';
      id: string;
      body: { mode?: ExposureMode; hybridLimit?: number; pinned?: string[]; revision: number };
    }
  | { kind: 'refused'; reason: string };

/**
 * The request that applies `update` to the effective profile: a patch of the stored default, or,
 * while only the built-in profile applies, a new stored profile that starts from the built-in
 * values (the gateway makes an owner's first profile the default). Nothing else of the profile (its connection scope or tool allow list) is touched. A patch
 * carries the revision `effective` was read at, so the gateway refuses it (409 `conflict`) when the
 * profile changed since; a create is refused (409 `name_taken`) when another editor stored one first.
 */
export function profileChange(
  effective: ProfileView,
  update: { mode?: ExposureMode; hybridLimit?: number; pinned?: string[] },
): ProfileChange {
  const mode = update.mode ?? effective.mode;
  const hybridLimit = update.hybridLimit ?? effective.hybridLimit;
  const pinned = update.pinned ?? effective.pinned;
  if (pinned.length > hybridLimit) {
    return {
      kind: 'refused',
      reason: `At most ${hybridLimit} tools can be pinned (the hybrid limit); unpin one or raise the limit first`,
    };
  }
  if (effective.id === null) {
    return {
      kind: 'create',
      body: { name: CONSOLE_PROFILE_NAME, mode, hybridLimit, pinned: [...pinned] },
    };
  }
  return { kind: 'patch', id: effective.id, body: { ...update, revision: effective.revision } };
}

/** The pinned list with `ref` added or removed, in its existing order. */
export function withPin(pinned: readonly string[], ref: string, pin: boolean): string[] {
  const rest = pinned.filter((entry) => entry !== ref);
  return pin ? [...rest, ref] : rest;
}

/**
 * Most specific first, as the gateway decides them: tool, then environment (a REST connection's
 * calls in one environment), then connection, then user-wide rules.
 */
const LEVEL_ORDER: Record<PolicyView['level'], number> = { tool: 0, environment: 1, connection: 2, user: 3 };

/** The owner's policies that apply to a connection, or to one of its tools when `name` is given. */
export function policiesFor(policies: readonly PolicyView[], connectionId: string, name?: string): PolicyView[] {
  return policies
    .filter((policy) => {
      if (policy.level === 'user') return true;
      if (policy.level === 'connection') return policy.target === connectionId;
      return name === undefined
        ? policy.target.startsWith(`${connectionId}/`)
        : policy.target === toolRef(connectionId, name);
    })
    .sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
}

/** What the owner's own rules give for one action on one tool. */
export interface RuleOutcome {
  effect: 'allow' | 'deny' | 'approval_required';
  /** The rules that decided it; empty when the tool's risk default applies. */
  matched: string[];
  reason: string;
}

/**
 * A preview of what the owner's rules give for `action` on a tool of `risk`, by the order the
 * gateway documents: any deny wins, then (for invoke) any approve, then any allow, then the
 * account's Automatic mode, then the risk default (read tools are allowed, others need approval). It is a reading aid, never authority: the
 * gateway also applies the operator's instance rules and the tool's state on every call.
 */
export function ruleOutcome(
  rules: readonly PolicyView[],
  action: 'discover' | 'invoke',
  risk: string,
  automatic: boolean,
): RuleOutcome {
  const relevant = rules.filter((rule) => rule.action === action);
  const pick = (effect: PolicyView['effect']) => relevant.filter((rule) => rule.effect === effect).map((r) => r.id);
  const denies = pick('deny');
  if (denies.length) return { effect: 'deny', matched: denies, reason: 'a deny rule matches' };
  if (action === 'discover') return { effect: 'allow', matched: [], reason: 'discovery is allowed unless denied' };
  const approves = pick('approve');
  if (approves.length) return { effect: 'approval_required', matched: approves, reason: 'an approve rule matches' };
  const allows = pick('allow');
  if (allows.length) return { effect: 'allow', matched: allows, reason: 'an allow rule matches' };
  if (risk === 'read') {
    return { effect: 'allow', matched: [], reason: 'no rule matches; read tools are allowed by default' };
  }
  return automatic
    ? { effect: 'allow', matched: [], reason: 'no rule matches; the account runs in Automatic mode' }
    : { effect: 'approval_required', matched: [], reason: `no rule matches; ${risk} tools need approval by default` };
}
