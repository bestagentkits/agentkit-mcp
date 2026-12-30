import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { scopeRefusal } from '../../apivault/device/device-adapter.js';
import {
  type ApiDevice,
  DEVICE_LIMITS,
  DEVICE_RUNNER,
  type DeviceRoute,
  secretFits,
} from '../../apivault/device/device-model.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import type { RestEnvironment } from '../../apivault/model.js';
import { parseSharedServerName } from '../../apivault/sharing-model.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { mayCallHost, type Principal, rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { type CatalogTool, policyRow } from '../../catalog/index.js';
import { decide, type PolicyRule } from '../../policy/evaluate.js';
import { STOPPED_MESSAGE, stoppedAt } from '../../policy/owner-stop.js';
import { callsAutomatically, choiceStatement, type PermissionChoice } from '../../policy/permission-choice.js';
import { batchRows } from '../../store/sql.js';
import { CONNECTION_NAME, type UpstreamConnection } from '../../upstream/connection-model.js';
import type { OAuthGrantDescription } from '../../upstream/oauth-grant.js';
import { canSend } from './api-credential-requests.js';
import type { GatewayContext } from './context.js';
import { CALL_WAIT_MS } from './limits.js';
import { type ExposureProfile, profileAllowsConnection, profileAllowsTool } from './profile-store.js';
import { allSteps, type WorkflowDefinition } from './workflow-model.js';

/**
 * The check before a run (ADR 0058): what the servers and tools of a run still need, found together
 * before the first call instead of one by one in the middle. What only a person can give (a sign-in, a
 * key, an approval of a changed tool) is collected behind one console link. It is an early answer, never
 * a grant: every call still passes the whole governed path of `invoke-tool.ts`.
 *
 * It reads stored state in a fixed number of queries. The only outbound request it may make is the
 * renewal of an OAuth grant that ends soon, which a call would make too, and only for a caller that
 * may call tools.
 */

/** The console page that lists what named servers need; each server is one path segment. */
export const SETUP_PATH = '/console/setup';
/** Most tools one check takes. */
export const MAX_CHECKED_TOOLS = 50;
/** Most servers the setup page lists. */
export const MAX_SETUP_SERVERS = 50;
/** A sign-in returns to a path of at most 512 characters (`consoleReturnPath`). */
const MAX_SETUP_PATH = 512;
/** A renewable grant that ends within this is renewed now, which also proves that it can be. */
const RENEW_AHEAD_MS = 10 * 60_000;
/** Most grants one check renews; the others renew when a call uses them. */
const MAX_RENEWALS = 5;
/** A sign-in that cannot be renewed is announced this long before it ends. */
const SIGN_IN_ENDS_SOON_MS = 24 * 60 * 60_000;

/** What a person fixes on the setup page. */
const PERSON_CODES = [
  'server_missing',
  'server_disabled',
  'sign_in_needed',
  'credential_missing',
  'credential_refused',
  'environment_missing',
  'device_offline',
  'tool_changed',
  'sign_in_ends',
] as const;

export const SetupItem = z
  .object({
    code: z.enum([
      ...PERSON_CODES,
      'renewal_failed',
      'server_failing',
      'tool_missing',
      'tool_denied',
      'tool_asks',
      'scope_missing',
      'calls_used_up',
      'stopped',
      'not_checked',
    ]),
    server: z.string().nullable(),
    tool: z.string().nullable(),
    message: z.string().describe("The gateway's own words, never the server's"),
  })
  .meta({ id: 'SetupItem' });
export type SetupItem = z.infer<typeof SetupItem>;
type SetupCode = SetupItem['code'];

export const SetupReport = z.object({
  ready: z.boolean().describe('Nothing in `missing`: the run can start'),
  missing: z.array(SetupItem).describe('What stops the run'),
  warnings: z.array(SetupItem).describe('What may stop it later, or makes it wait'),
  setupUrl: z.string().nullable().describe('The one page where the owner completes everything only a person can'),
  next: z.string(),
});
export type SetupReport = z.infer<typeof SetupReport>;

export const SetupServerView = z
  .object({
    name: z.string(),
    connectionId: z.string().nullable().describe('Null when no server of this name is connected'),
    kind: z.enum(['mcp', 'rest', 'database']).nullable(),
    authType: z.string().nullable(),
    url: z.string().nullable().describe('Where a key is sent: the server, or the active environment of a collection'),
    environment: z
      .object({ id: z.string(), name: z.string(), ownKey: z.boolean() })
      .nullable()
      .describe("The collection's active environment; `ownKey` when it keeps a key of its own"),
    runtime: z.enum(['cloud', 'device']).nullable(),
    needs: z.array(z.object({ code: SetupItem.shape.code, message: z.string(), blocks: z.boolean() })),
    toolsWaiting: z
      .number()
      .describe('New or changed tools that wait for the owner to approve them; the run may use none of them'),
  })
  .meta({ id: 'SetupServerView' });
export type SetupServerView = z.infer<typeof SetupServerView>;

export const SetupView = z.object({ ready: z.boolean(), servers: z.array(SetupServerView) }).meta({ id: 'SetupView' });
export type SetupView = z.infer<typeof SetupView>;

/** One server of a run, with the tool it calls there when that is known. */
export interface SetupTarget {
  server?: string | undefined;
  connectionId?: string | undefined;
  tool?: string | undefined;
  fingerprint?: string | undefined;
  /** The run may skip it (a step with a condition), so what it lacks is only a warning. */
  conditional?: boolean;
}

interface Need {
  code: SetupCode;
  message: string;
  /** It stops a call now; otherwise it is a warning. */
  blocks: boolean;
  /**
   * A call is still sent and may work: the server refused the last one but may have recovered, the
   * operation is public, or the sign-in has minutes left. The owner is asked before a long run, but a
   * run that is starting is not refused for it.
   */
  mayWork?: true;
}

/** What a renewal attempt of this check came to; absent when none was made. */
type Renewal = 'renewed' | 'refused' | 'failed';

/** What the needs of one connection are decided from. */
export interface ConnectionFacts {
  connection: UpstreamConnection;
  /** Its stored grant; null when it is unreadable. Undefined for a connection without OAuth. */
  grant?: OAuthGrantDescription | null | undefined;
  renewal?: Renewal | undefined;
  environment?: RestEnvironment | null | undefined;
  route?: DeviceRoute | null | undefined;
  device?: ApiDevice | undefined;
}

const block = (code: SetupCode, message: string): Need => ({ code, message, blocks: true });
const warn = (code: SetupCode, message: string): Need => ({ code, message, blocks: false });

/** See {@link Need.mayWork}. */
const doubt = (code: SetupCode, message: string): Need => ({ code, message, blocks: true, mayWork: true });

/** What stops, or will soon stop, any call to one connection. Pure; the messages quote no upstream text. */
export function connectionNeeds(facts: ConnectionFacts, now: number): Need[] {
  const { connection } = facts;
  if (!connection.enabled) return [block('server_disabled', 'The server is turned off')];
  const needs: Need[] = [];
  let ownKey = false;
  if (connection.kind === 'rest') {
    const environment = facts.environment;
    if (!environment) return [block('environment_missing', 'The collection has no active environment')];
    if (facts.route) {
      const { device } = facts;
      const secret = facts.route.environments[environment.id];
      if (!secret || !secretFits(secret, environment)) {
        needs.push(block('credential_missing', `Environment "${environment.name}" has no AK Vault reference to send`));
      }
      if (device?.status !== 'active') {
        needs.push(block('device_offline', 'The device this collection runs on is no longer enrolled'));
      } else if (device.lastSeenAt === null || now - device.lastSeenAt > DEVICE_LIMITS.onlineWindowMs) {
        needs.push(block('device_offline', `The device is offline; start ${DEVICE_RUNNER} on that machine`));
      }
      return needs;
    }
    // An API may need no credential, so `none` is one that can be sent until the API answers 401.
    if (!canSend(environment, true, null)) {
      return [block('credential_missing', `Environment "${environment.name}" has no key for its host`)];
    }
    if (environment.secretRef.startsWith('environment:')) {
      // The connection's status speaks for the active environment; a key set since was not tried yet.
      const refused =
        environment.authStatus === 'auth_required' ||
        (connection.status === 'auth_required' && environment.updatedAt <= (connection.lastErrorAt ?? 0));
      if (refused) needs.push(doubt('credential_refused', 'The API refused the stored key'));
      ownKey = true;
    }
  }
  if (ownKey) {
    // The connection's own credential is not sent.
  } else if (connection.authType === 'oauth') needs.push(...grantNeeds(facts, now));
  else if (connection.status === 'auth_required') {
    needs.push(
      connection.authType !== 'none'
        ? doubt('credential_refused', 'The server refused the stored key')
        : connection.kind === 'rest'
          ? doubt('credential_missing', 'The API asked for a key and none is stored')
          : doubt('sign_in_needed', 'The server asked for a sign-in or a key'),
    );
  }
  if (connection.status === 'error') {
    needs.push(
      warn('server_failing', `The last request to the server failed (${connection.lastErrorCode ?? 'error'})`),
    );
  }
  return needs;
}

function grantNeeds({ connection, grant, renewal, environment }: ConnectionFacts, now: number): Need[] {
  const signIn = (message: string) => [block('sign_in_needed', message)];
  if (!grant) return signIn('The stored sign-in cannot be read');
  if (environment && !sameOrigin(grant.resource, environment.baseUrl)) {
    return signIn(`The sign-in was given for another address than environment "${environment.name}"`);
  }
  if (renewal === 'renewed') return [];
  const ended = grant.expiresAt !== null && grant.expiresAt <= now;
  if (renewal === 'refused') {
    return ended
      ? signIn('The sign-in ended and can no longer be renewed')
      : [doubt('sign_in_needed', 'The sign-in ends in a few minutes and can no longer be renewed')];
  }
  // A grant obtained after the refusal has not been tried yet.
  const refused = connection.status === 'auth_required' && grant.obtainedAt <= (connection.lastErrorAt ?? 0);
  if (renewal === 'failed') {
    const message = 'The sign-in could not be renewed because its authorization server did not answer';
    if (ended) return [block('renewal_failed', `${message}; try again in a minute`)];
    return [
      refused
        ? doubt('renewal_failed', `${message}, and the server refused the current one; try again in a minute`)
        : warn('renewal_failed', `${message}; the current one works until it ends`),
    ];
  }
  if (grant.refreshable) return [];
  if (ended) return signIn('The sign-in ended');
  if (refused) return [doubt('sign_in_needed', 'The server refused the stored sign-in')];
  // A new sign-in would last no longer when this one is as new as that.
  if (grant.expiresAt !== null && grant.expiresAt - now <= RENEW_AHEAD_MS && now - grant.obtainedAt > RENEW_AHEAD_MS) {
    return [doubt('sign_in_needed', 'The sign-in ends in a few minutes and cannot be renewed')];
  }
  if (grant.expiresAt !== null && grant.expiresAt - now <= SIGN_IN_ENDS_SOON_MS) {
    return [
      warn('sign_in_ends', `The sign-in ends at ${new Date(grant.expiresAt).toISOString()} and cannot be renewed`),
    ];
  }
  return [];
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Why this caller may never use the server, whatever its owner completes; null when it may. */
function callerNeed(
  ctx: GatewayContext,
  principal: Principal,
  { connection, environment, route }: ConnectionFacts,
): Need | null {
  if (!mayCallHost(principal, environment?.baseUrl ?? connection.url)) {
    return block('tool_denied', "The owner of this client did not list the server's host for it");
  }
  if (connection.kind === 'rest' && !ctx.config.apiVaultEnabled) {
    return block('tool_denied', 'API collections are turned off on this gateway');
  }
  if (!route) return null;
  if (route.secretScope === 'organization' && !ctx.config.apiVaultSharingEnabled) {
    return block('tool_denied', 'The collection uses organization secrets, and sharing is turned off on this gateway');
  }
  if (!ctx.config.apiVaultDeviceEnabled) {
    return block('tool_denied', 'The collection runs on a device, which is turned off on this gateway');
  }
  return scopeRefusal(route, principal.kind, undefined)
    ? block('tool_denied', "The collection uses its owner's personal device, which serves only the owner's own calls")
    : null;
}

/** Everything the check reads about the owner's connections, by connection id. */
export interface OwnerFacts {
  connections: UpstreamConnection[];
  of(connection: UpstreamConnection): ConnectionFacts;
}

/** Read the facts of the owner's connections: at most four queries however many there are. */
export async function readOwnerFacts(ctx: GatewayContext, owner: string): Promise<OwnerFacts> {
  const connections = await ctx.connections.list(owner);
  const rest = connections.some((connection) => connection.kind === 'rest');
  const devices = createDeviceStore(ctx.db);
  const [grants, environments, routes] = await Promise.all([
    connections.some((connection) => connection.authType === 'oauth') ? ctx.connections.oauthGrantSummaries(owner) : [],
    rest ? createApiVaultStore(ctx.db, ctx.now).activeEnvironments(owner) : [],
    rest ? devices.listRoutes(owner) : new Map<string, DeviceRoute>(),
  ]);
  const enrolled = routes.size > 0 ? await devices.listDevices(owner) : [];
  const grantOf = new Map(grants.map((entry) => [entry.connectionId, entry.grant]));
  const environmentOf = new Map(environments.map((environment) => [environment.connectionId, environment]));
  const deviceOf = new Map(enrolled.map((device) => [device.id, device]));
  return {
    connections,
    of(connection) {
      const route = routes.get(connection.id) ?? null;
      return {
        connection,
        grant: connection.authType === 'oauth' ? (grantOf.get(connection.id) ?? null) : undefined,
        environment: environmentOf.get(connection.id) ?? null,
        route,
        device: route ? deviceOf.get(route.deviceId) : undefined,
      };
    },
  };
}

/** Whether to renew this grant now: it can be, and it ends soon or the server refused it since. */
function renewalDue({ connection, grant }: ConnectionFacts, now: number): boolean {
  if (!connection.enabled || !grant?.refreshable) return false;
  if (grant.expiresAt !== null && grant.expiresAt - now <= RENEW_AHEAD_MS) return true;
  return connection.status === 'auth_required' && grant.obtainedAt <= (connection.lastErrorAt ?? 0);
}

/** Renew one grant, counted as one tool call because it asks a third party; null when the limit is used up. */
async function renew(ctx: GatewayContext, principal: Principal, connectionId: string): Promise<Renewal | undefined> {
  const allowed = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
  if (!allowed.ok) return undefined;
  const outcome = await ctx.connections.refreshOAuth(principal.subject, connectionId, principal);
  if (!outcome.failure) return 'renewed';
  return outcome.failure.code === 'auth_required' ? 'refused' : 'failed';
}

/** The servers and tools a workflow's steps use. */
export function workflowTargets(definition: Pick<WorkflowDefinition, 'steps'>): SetupTarget[] {
  return allSteps(definition).map((step) => ({
    server: step.server,
    connectionId: step.connectionId,
    tool: step.tool,
    fingerprint: step.fingerprint,
    conditional: step.when !== undefined,
  }));
}

/** `server` or `server/tool`, as the caller names what its run will use. */
export function parseTarget(text: string): SetupTarget {
  const slash = text.indexOf('/');
  return slash === -1 ? { server: text } : { server: text.slice(0, slash), tool: text.slice(slash + 1) };
}

/** What the tool decision reads besides the catalog row. */
interface ToolRules {
  profile: ExposureProfile;
  rules: PolicyRule[];
  automatic: boolean;
}

/** What stops, or holds, a call of one tool; the reasons are those the call itself would be given. */
function toolNeed(
  principal: Principal,
  target: SetupTarget,
  connection: UpstreamConnection,
  tool: CatalogTool | undefined,
  environment: RestEnvironment | null | undefined,
  { profile, rules, automatic }: ToolRules,
): Need | null {
  const owner = principal.subject;
  const missing = block(
    'tool_missing',
    'The server offers no such tool to this client; find one with mcp_search_tools',
  );
  if (!tool?.enabled || tool.hold !== null || !profileAllowsTool(profile, connection.id, tool.name)) return missing;
  const row = policyRow(tool);
  const of = (action: PolicyRule['action']) => rules.filter((rule) => rule.action === action);
  if (decide({ subject: owner, action: 'discover', tool: row }, of('discover')).effect !== 'allow') return missing;
  if (tool.state === 'stale') return missing;
  const decision = decide(
    {
      subject: owner,
      action: 'invoke',
      tool: row,
      automatic,
      ...(environment ? { environmentId: environment.id } : {}),
    },
    of('invoke'),
  );
  if (decision.reason === 'schema_drift') {
    return block('tool_changed', 'The tool is new or changed and waits for the owner to approve it');
  }
  if (target.fingerprint !== undefined && target.fingerprint !== tool.fingerprint) {
    return block('tool_missing', 'The tool changed since the workflow pinned its definition; save the workflow again');
  }
  if (decision.effect === 'deny') {
    return block('tool_denied', "The owner's rules do not allow this tool; use another one");
  }
  if (decision.effect === 'approval_required') {
    // No person signs in as a service client, so nobody could approve its call (`approval_unavailable`).
    if (principal.kind === 'service') {
      return block('tool_denied', 'Each call of this tool needs an approval, which nobody can give to this client');
    }
    return warn('tool_asks', 'Each call of this tool waits for the owner to approve it');
  }
  return null;
}

export interface CheckOptions {
  /** How many calls the run makes at least; 1 when unknown. */
  calls?: number;
  /** The run starts when this check passes, so it is refused only for what would refuse its calls too. */
  starting?: boolean;
}

/** How many calls a workflow makes at least: its steps without a condition. */
export const leastCalls = (targets: readonly SetupTarget[]) =>
  Math.max(1, targets.filter((target) => target.conditional !== true).length);

/**
 * Check what `targets` need, or every enabled server this caller may use when it is null. For a caller
 * that may call tools it first renews the grants that end soon.
 */
export async function checkSetup(
  ctx: GatewayContext,
  principal: Principal,
  targets: readonly SetupTarget[] | null,
  { calls = 1, starting = false }: CheckOptions = {},
): Promise<SetupReport> {
  const owner = principal.subject;
  const now = ctx.now();
  const mayCall = hasScope(principal, SCOPES.mcpInvoke);
  const [facts, profile] = await Promise.all([readOwnerFacts(ctx, owner), ctx.profiles.effective(owner)]);
  const byName = new Map(facts.connections.map((connection) => [connection.name, connection]));
  const byId = new Map(facts.connections.map((connection) => [connection.id, connection]));
  const found = (target: SetupTarget) =>
    target.connectionId !== undefined ? byId.get(target.connectionId) : byName.get(target.server ?? '');
  const usable = (connection: UpstreamConnection) =>
    connection.enabled &&
    profileAllowsConnection(profile, connection.id) &&
    callerNeed(ctx, principal, facts.of(connection)) === null;
  const wanted =
    targets ?? facts.connections.filter(usable).map((connection): SetupTarget => ({ connectionId: connection.id }));

  // Renew first, so what is reported is what is left.
  const used = [...new Set(wanted.map(found).filter((connection) => connection !== undefined))];
  const renewals = new Map<string, Renewal | undefined>();
  if (mayCall) {
    const due = used
      .filter((connection) => usable(connection) && renewalDue(facts.of(connection), now))
      .slice(0, MAX_RENEWALS);
    await Promise.all(
      due.map(async (connection) => renewals.set(connection.id, await renew(ctx, principal, connection.id))),
    );
  }

  const named = wanted.flatMap((target) => {
    const connection = found(target);
    return connection && target.tool !== undefined ? [{ connectionId: connection.id, name: target.tool }] : [];
  });
  const [tools, toolRules, callsLeft, stopped] = await Promise.all([
    ctx.catalog.getMany(owner, named),
    named.length > 0 ? readToolRules(ctx, principal, profile, now) : null,
    mayCall ? ctx.rateLimiter.left?.(rateLimitKey(principal), 'tool_call') : undefined,
    stoppedAt(ctx.db, principal),
  ]);

  const report = collector();
  if (stopped !== null) {
    const how = 'only they can let agents work again, in the gateway console';
    report.add(null, null, block('stopped', `${STOPPED_MESSAGE}; ${how}`));
  }
  if (!mayCall) {
    report.add(null, null, block('scope_missing', 'This client may not call tools; sign it in again with mcp:invoke'));
  }
  // A window that ends within the wait of a call is waited out by the calls themselves (ADR 0057).
  if (callsLeft && callsLeft.left < calls && callsLeft.resetsAt - now > (ctx.callWaitMs ?? CALL_WAIT_MS)) {
    const resets = new Date(callsLeft.resetsAt).toISOString();
    const used =
      callsLeft.left === 0
        ? 'The tool calls of this period are used up'
        : `The run makes at least ${calls} tool calls and ${callsLeft.left} are left in this period`;
    report.add(null, null, block('calls_used_up', `${used}; they return at ${resets}`));
  }
  for (const target of wanted) {
    const connection = found(target);
    const optional = target.conditional === true;
    if (!connection || !profileAllowsConnection(profile, connection.id)) {
      const name = connection?.name ?? target.server ?? null;
      // A workflow step names its connection, and cannot use a shared collection.
      const shared =
        !connection && target.connectionId === undefined && name !== null && parseSharedServerName(name) !== null;
      report.add(
        name,
        target.tool ?? null,
        shared
          ? warn('not_checked', 'A shared collection is checked when it is called')
          : connection
            ? block('tool_missing', 'This client cannot use the server')
            : block('server_missing', 'No server of this name is connected'),
        optional,
      );
      continue;
    }
    const connectionFacts = { ...facts.of(connection), renewal: renewals.get(connection.id) };
    const refused = callerNeed(ctx, principal, connectionFacts);
    if (refused) {
      report.add(connection.name, null, refused, optional);
      continue;
    }
    for (const need of connectionNeeds(connectionFacts, now)) {
      report.add(connection.name, null, need, optional || (starting && need.mayWork === true));
    }
    if (target.tool !== undefined && toolRules && connection.enabled) {
      const tool = tools.get(`${connection.id}/${target.tool}`);
      const need = toolNeed(principal, target, connection, tool, connectionFacts.environment, toolRules);
      if (need) report.add(connection.name, target.tool, need, optional);
    }
  }
  return report.done(ctx, principal);
}

/** What the named servers need, as the setup page shows it. Reads only: it renews and tests nothing. */
export async function readSetupView(ctx: GatewayContext, owner: string, names: readonly string[]): Promise<SetupView> {
  const now = ctx.now();
  const facts = await readOwnerFacts(ctx, owner);
  const byName = new Map(facts.connections.map((connection) => [connection.name, connection]));
  const ids = names.flatMap((name) => byName.get(name)?.id ?? []);
  const waiting = await ctx.catalog.countWaiting(owner, ids);
  const servers = names.map((name): SetupServerView => {
    const connection = byName.get(name);
    if (!connection) {
      const { code, message, blocks } = block('server_missing', 'No server of this name is connected');
      return {
        name,
        connectionId: null,
        kind: null,
        authType: null,
        url: null,
        environment: null,
        runtime: null,
        needs: [{ code, message, blocks }],
        toolsWaiting: 0,
      };
    }
    const known = facts.of(connection);
    const { environment, route } = known;
    return {
      name,
      connectionId: connection.id,
      kind: connection.kind,
      authType: connection.authType,
      url: environment?.baseUrl ?? connection.url,
      environment: environment
        ? { id: environment.id, name: environment.name, ownKey: environment.secretRef.startsWith('environment:') }
        : null,
      runtime: route ? 'device' : 'cloud',
      needs: connectionNeeds(known, now).map(({ code, message, blocks }) => ({ code, message, blocks })),
      toolsWaiting: waiting.get(connection.id) ?? 0,
    };
  });
  return {
    // Tools that wait are listed but do not count: the link does not say which tools the run uses.
    ready: !servers.some((server) => server.needs.some((need) => need.blocks)),
    servers,
  };
}

/** The answer to a run that cannot start: everything it lacks at once, and the one link. */
export function setupRequired(report: SetupReport): CallToolResult {
  const error = {
    code: 'setup_required',
    message: `Nothing ran. The run still needs: ${report.missing.map(describe).join('; ')}`,
    remediation: report.next,
    retryable: false,
    ...(report.setupUrl ? { setupUrl: report.setupUrl } : {}),
    details: { missing: report.missing, warnings: report.warnings },
  };
  return { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true };
}

function describe({ server, tool, message }: SetupItem): string {
  const of = [server, tool].filter((part) => part !== null).join('/');
  return of ? `${of}: ${message}` : message;
}

async function readToolRules(
  ctx: GatewayContext,
  principal: Principal,
  profile: ExposureProfile,
  now: number,
): Promise<ToolRules> {
  const [policies, chosen] = await ctx.db.batch([
    ctx.db
      .prepare('SELECT id, level, target, action, effect FROM policies WHERE owner = ? ORDER BY id')
      .bind(principal.subject),
    choiceStatement(ctx.db, principal.subject),
  ]);
  const choice = batchRows<PermissionChoice>(chosen)[0] ?? null;
  return {
    profile,
    rules: batchRows<PolicyRule>(policies),
    automatic: callsAutomatically(principal, choice, ctx.config.permissionPreset, now),
  };
}

/** Gathers the items of a check, each once; what a definite step lacks outranks what an optional one does. */
function collector() {
  const items = new Map<string, SetupItem & { blocks: boolean }>();
  return {
    add(server: string | null, tool: string | null, need: Need, optional = false) {
      const key = JSON.stringify([need.code, server, tool]);
      const blocks = (need.blocks && !optional) || items.get(key)?.blocks === true;
      items.set(key, { code: need.code, server, tool, message: need.message, blocks });
    },
    done(ctx: GatewayContext, principal: Principal): SetupReport {
      const all = [...items.values()];
      const pick = (blocks: boolean) =>
        all.filter((item) => item.blocks === blocks).map(({ blocks: _, ...item }) => item);
      const missing = pick(true);
      const warnings = pick(false);
      const setupUrl = setupUrlFor(ctx, principal, [...missing, ...warnings]);
      return { ready: missing.length === 0, missing, warnings, setupUrl, next: nextStep(missing, warnings, setupUrl) };
    },
  };
}

/**
 * The one link for everything a person completes. Only a person (or an agent acting for one) has a
 * console that shows these servers. Server names are plain path characters, so the link survives a
 * sign-in; names past the longest path a sign-in returns to are left for the next check.
 */
function setupUrlFor(ctx: GatewayContext, principal: Principal, items: readonly SetupItem[]): string | null {
  if (!ctx.config.consoleEnabled || (principal.kind !== 'user' && principal.kind !== 'delegated')) return null;
  const person: readonly string[] = PERSON_CODES;
  const names = [...new Set(items.filter((item) => person.includes(item.code)).map((item) => item.server))]
    .filter((name) => name !== null && CONNECTION_NAME.test(name))
    .slice(0, MAX_SETUP_SERVERS) as string[];
  let path = SETUP_PATH;
  for (const name of names) {
    if (path.length + 1 + name.length > MAX_SETUP_PATH) break;
    path += `/${name}`;
  }
  return path === SETUP_PATH ? null : `${new URL(ctx.config.resourceUrl).origin}${path}`;
}

function nextStep(missing: readonly SetupItem[], warnings: readonly SetupItem[], setupUrl: string | null): string {
  if (missing.length > 0) {
    return setupUrl
      ? 'Ask the owner once to open setupUrl and complete what it lists, then check again and start the run. Never ask for a key in the chat.'
      : 'Resolve what is missing, then check again before the run.';
  }
  if (warnings.length === 0) return 'Everything the run needs is in place; start it.';
  return setupUrl
    ? 'The run can start. For a long run, first ask the owner to open setupUrl and complete what it lists.'
    : 'The run can start; read the warnings first.';
}
