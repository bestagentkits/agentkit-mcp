import {
  type CallToolResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { AuditWriteError } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { clientSupportsUrlElicitation } from './approval-continuation.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { auditRateLimited, rateLimitedToolResult } from './rate-limit.js';
import {
  diagnoseAccount,
  failureMessage,
  followIntent,
  type IntentResult,
  listSubscriptions,
  readSubscriptionUsage,
  refreshSubscriptions,
  requestSubscriptionAccess,
  requestSubscriptionDisconnect,
  SUBSCRIPTION_ERRORS,
  SubscriptionConnectInput,
  SubscriptionDiagnoseInput,
  SubscriptionDiagnosis,
  SubscriptionDisconnectInput,
  SubscriptionList,
  SubscriptionListInput,
  SubscriptionRefreshInput,
  SubscriptionRefreshResult,
  SubscriptionUsage,
  SubscriptionUsageInput,
  type SurfaceFailure,
  type SurfaceResult,
} from './subscription-surface.js';

/**
 * The six subscription MCP tools, registered per request only with `SUBSCRIPTIONS_ENABLED` and only
 * for a caller holding the scope each needs; every call goes through the subscription access
 * service, which checks the scope, the principal kind and the owner's grant again.
 *
 * `subscription_connect` and `subscription_disconnect` only ask: they create a single-use intent the
 * owner decides on the console (`confirmationUrl`, #78). A 2026-07-28 client that declares URL
 * elicitation gets the page in-band as an `input_required` result with a sealed `requestState`; its
 * retry with that state answers the intent's decision (or asks again while it waits). Any other
 * client gets the intent and the URL to open, and follows the decision with `intentId`.
 */

/** The `inputRequests` key of the confirmation elicitation. */
export const CONFIRMATION_INPUT_KEY = 'confirmation';
const STATE_PURPOSE = 'gateway.subscription_intent_state';
const STATE_BINDING = 'subscription-intent';
const MAX_STATE_CHARS = 4096;

type ConfirmTool = 'subscription_connect' | 'subscription_disconnect';

/** What the sealed state of a confirmation elicitation carries. */
interface IntentState {
  v: 1;
  tool: ConfirmTool;
  intentId: string;
  /** Unix ms: the intent's expiry. */
  exp: number;
}

const MANAGE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function failed(failure: SurfaceFailure): CallToolResult {
  return toolError(failure.code, failureMessage(failure), SUBSCRIPTION_ERRORS[failure.code].remediation, {
    ...(failure.scopes ? { scopes: failure.scopes.join(' ') } : {}),
    ...(failure.field ? { field: failure.field } : {}),
  });
}

function answer<T extends Record<string, unknown>>(result: SurfaceResult<T>): CallToolResult {
  return result.ok ? jsonResult(result.value) : failed(result);
}

async function sealState(ctx: GatewayContext, owner: string, state: IntentState): Promise<string> {
  const sealed = await ctx.vault.sealData(state, { owner, connectionId: STATE_BINDING }, STATE_PURPOSE);
  return btoa(JSON.stringify(sealed));
}

async function openState(ctx: GatewayContext, owner: string, token: string): Promise<IntentState | null> {
  if (token.length > MAX_STATE_CHARS) return null;
  try {
    const envelope = JSON.parse(atob(token)) as EncryptedCredential;
    const opened = (await ctx.vault.openData(
      envelope,
      { owner, connectionId: STATE_BINDING },
      STATE_PURPOSE,
    )) as Partial<IntentState> | null;
    if (opened?.v !== 1 || typeof opened.intentId !== 'string' || typeof opened.exp !== 'number') return null;
    if (opened.tool !== 'subscription_connect' && opened.tool !== 'subscription_disconnect') return null;
    return opened as IntentState;
  } catch {
    return null;
  }
}

/** The `input_required` result that sends the person to the confirmation page. */
async function confirmationRequired(
  ctx: GatewayContext,
  owner: string,
  tool: ConfirmTool,
  result: IntentResult,
  waiting: boolean,
): Promise<CallToolResult> {
  const what = tool === 'subscription_connect' ? 'access to a subscription' : 'to disconnect a subscription';
  const outcome = inputRequired({
    inputRequests: {
      [CONFIRMATION_INPUT_KEY]: inputRequired.elicitUrl({
        url: result.confirmationUrl ?? '',
        message: waiting
          ? 'This request is still waiting for your decision. Approve or deny it on the page, then continue.'
          : `An agent asks ${what}. Review the request on the page, approve or deny it, then continue.`,
      }),
    },
    requestState: await sealState(ctx, owner, {
      v: 1,
      tool,
      intentId: result.intent.id,
      exp: Date.parse(result.intent.expiresAt),
    }),
  });
  // Justified cast: an `input_required` result is not a `CallToolResult`; the SDK passes a
  // `resultType` other than "complete" through on tools/call.
  return outcome as unknown as CallToolResult;
}

/**
 * The confirmation flow of a manage tool: a retry carrying the sealed state follows its intent (and
 * asks again while it waits, unless the person declined in the client); `intentId` follows an intent
 * without elicitation; otherwise a new intent is created and handed to the person in-band when the
 * client supports URL elicitation, or as `confirmationUrl` for a browser.
 */
async function confirmFlow(
  ctx: GatewayContext,
  principal: Principal,
  tool: ConfirmTool,
  request: ServerContext,
  intentId: string | undefined,
  create: () => Promise<SurfaceResult<IntentResult>>,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const raw = request.mcpReq.requestState();
  if (typeof raw === 'string') {
    const state = await openState(ctx, owner, raw);
    if (!state || state.tool !== tool || (intentId !== undefined && intentId !== state.intentId)) {
      return toolError(
        'invalid_request',
        'The requestState is invalid, or for another tool or request',
        'Repeat the call without requestState, or follow the request with intentId.',
        { field: 'requestState' },
      );
    }
    const followed = await followIntent(ctx, principal, state.intentId);
    if (!followed.ok) return failed(followed);
    const declined = inputResponse(request.mcpReq.inputResponses, CONFIRMATION_INPUT_KEY);
    const asked = declined.kind === 'elicit' && declined.action !== 'accept';
    if (followed.value.intent.status === 'pending' && !asked && state.exp > ctx.now()) {
      return confirmationRequired(ctx, owner, tool, followed.value, true);
    }
    return jsonResult(followed.value);
  }
  if (intentId !== undefined) return answer(await followIntent(ctx, principal, intentId));
  const created = await create();
  if (!created.ok) return failed(created);
  if (clientSupportsUrlElicitation(request)) return confirmationRequired(ctx, owner, tool, created.value, false);
  return jsonResult(created.value);
}

/**
 * Run a call after charging it to the owner's `tool_call` budget (a call over it is refused with
 * `rate_limited` and audited as `gateway.<tool>` denied), answering a change whose audit record
 * could not be stored with `audit_unavailable`.
 */
function run(
  load: () => Promise<GatewayContext>,
  principal: Principal,
  tool: string,
  call: (ctx: GatewayContext) => Promise<CallToolResult>,
) {
  return guarded(async () => {
    try {
      const ctx = await load();
      const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
      if (!limited.ok) {
        await auditRateLimited(ctx.audit, principal, `gateway.${tool.replace('_', '.')}`, limited);
        return rateLimitedToolResult(limited);
      }
      return await call(ctx);
    } catch (error) {
      if (error instanceof AuditWriteError) {
        return toolError(
          'audit_unavailable',
          error.applied
            ? 'The request was recorded, but its audit record could not be stored; do not repeat it'
            : 'The request and its audit record could not be committed together, so nothing was recorded',
          error.applied ? 'Follow the request with subscription_list later.' : 'Try again later.',
        );
      }
      throw error;
    }
  });
}

/** Register the subscription tools the caller's scopes allow; the caller's instance has the flag on. */
export function registerSubscriptionTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!principal) return;
  const read = hasScope(principal, SCOPES.subscriptionsRead);
  const refresh = hasScope(principal, SCOPES.subscriptionsRefresh);
  const diagnose = hasScope(principal, SCOPES.subscriptionsDiagnose);
  const manage = hasScope(principal, SCOPES.subscriptionsManage);

  if (read) {
    server.registerTool(
      'subscription_list',
      {
        title: 'List subscription accounts',
        description:
          'List the coding subscription accounts (Codex, Claude, OpenCode Go and others) the owner granted this ' +
          'client read access to, a page at a time (page with nextOffset). Read their quota with subscription_usage; ' +
          'ask for access to more with subscription_connect.',
        inputSchema: SubscriptionListInput,
        outputSchema: SubscriptionList,
        annotations: DISCOVERY_ANNOTATIONS,
      },
      (input) =>
        run(load, principal, 'subscription_list', async (ctx) =>
          answer(await listSubscriptions(ctx, principal, input)),
        ),
    );

    server.registerTool(
      'subscription_usage',
      {
        title: 'Read subscription quota',
        description:
          'Read the remaining quota of granted subscription accounts from stored snapshots (never a live refresh): ' +
          'each pool (workspace and model group) with its windows, reset times, provenance and freshness; a pool ' +
          'several devices report counts once. remainingPercent null means unknown, never zero or unlimited. Name ' +
          'up to 10 accountIds, or page through every granted account with limit and offset; filter by groups or ' +
          'workspace; maxAgeSeconds sets when a window reads stale. Accounts this client may not read are listed ' +
          'in errors while the others are answered.',
        inputSchema: SubscriptionUsageInput,
        outputSchema: SubscriptionUsage,
        annotations: DISCOVERY_ANNOTATIONS,
      },
      (input) =>
        run(load, principal, 'subscription_usage', async (ctx) =>
          answer(await readSubscriptionUsage(ctx, principal, input)),
        ),
    );
  }

  if (refresh) {
    server.registerTool(
      'subscription_refresh',
      {
        title: 'Ask for fresh subscription quota',
        description:
          'Ask the sources of up to 5 granted accounts (the owner gave this client refresh access) for a newer ' +
          "observation. Answers at once with each account's status (requested, coalesced, rate_limited, offline, " +
          'unsupported); read the figures afterwards with subscription_usage. Never returns figures.',
        inputSchema: SubscriptionRefreshInput,
        outputSchema: SubscriptionRefreshResult,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (input) =>
        run(load, principal, 'subscription_refresh', async (ctx) =>
          answer(await refreshSubscriptions(ctx, principal, input)),
        ),
    );
  }

  if (diagnose) {
    server.registerTool(
      'subscription_diagnose',
      {
        title: 'Diagnose a subscription account',
        description:
          'Show the devices and gateway sources linked to one granted account (the owner gave this client diagnose ' +
          'access): integration, status, generation and when each last observed and reported. Use it when usage ' +
          'reads stale or unknown.',
        inputSchema: SubscriptionDiagnoseInput,
        outputSchema: SubscriptionDiagnosis,
        annotations: DISCOVERY_ANNOTATIONS,
      },
      ({ accountId }) =>
        run(load, principal, 'subscription_diagnose', async (ctx) =>
          answer(await diagnoseAccount(ctx, principal, accountId)),
        ),
    );
  }

  if (read || refresh || diagnose || manage) {
    server.registerTool(
      'subscription_connect',
      {
        title: 'Ask for subscription access',
        description:
          'Ask the owner to grant this client access (read by default; refresh or diagnose too) to one of their ' +
          'subscription accounts, or (kind connect, with subscriptions:manage) to a subscription they connect now. ' +
          'Nothing is granted until the owner approves on the trusted page: a client with URL elicitation is sent ' +
          'there in-band; otherwise open confirmationUrl in a browser, then call again with intentId to read the ' +
          "decision. Requests expire after 10 minutes. Ask only for access your token's scopes cover.",
        inputSchema: SubscriptionConnectInput,
        annotations: MANAGE_ANNOTATIONS,
      },
      (input, request) =>
        run(load, principal, 'subscription_connect', (ctx) =>
          confirmFlow(ctx, principal, 'subscription_connect', request, input.intentId, async () => {
            if (input.provider === undefined) return { ok: false, code: 'invalid_request', field: 'provider' };
            const { intentId: _follow, ...ask } = input;
            return requestSubscriptionAccess(ctx, principal, { ...ask, provider: input.provider });
          }),
        ),
    );
  }

  if (manage) {
    server.registerTool(
      'subscription_disconnect',
      {
        title: 'Ask to disconnect a subscription',
        description:
          'Ask the owner to disconnect (delete) one of their subscription accounts: its devices are unlinked, its ' +
          "figures deleted and every client's grant on it revoked. Only an account this client holds a grant on can " +
          'be named. Nothing changes until the owner approves on the ' +
          'trusted page: a client with URL elicitation is sent there in-band; otherwise open confirmationUrl in a ' +
          'browser, then call again with intentId to read the decision.',
        inputSchema: SubscriptionDisconnectInput,
        annotations: MANAGE_ANNOTATIONS,
      },
      (input, request) =>
        run(load, principal, 'subscription_disconnect', (ctx) =>
          confirmFlow(ctx, principal, 'subscription_disconnect', request, input.intentId, async () =>
            input.accountId === undefined
              ? { ok: false, code: 'invalid_request', field: 'accountId' }
              : requestSubscriptionDisconnect(ctx, principal, input.accountId, input.redirectUri),
          ),
        ),
    );
  }
}
