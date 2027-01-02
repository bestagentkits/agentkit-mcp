import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { controlsOf, type RestCallControls } from '../../apivault/call-controls.js';
import { cloudRestAdapter, type PreparedRestCall, restoreRestHealth } from '../../apivault/cloud-rest-adapter.js';
import { deviceRestAdapter } from '../../apivault/device/device-adapter.js';
import { isUnsent } from '../../apivault/device/device-call.js';
import type { DeviceRoute } from '../../apivault/device/device-model.js';
import { type RouteRow, routeOf, routeStatement } from '../../apivault/device/device-store.js';
import {
  type ExecutionAdapter,
  type ExecutionTrace,
  issueTraceId,
  type SendMetrics,
} from '../../apivault/execution-adapter.js';
import { type CompiledProjection, compileProjection, isProjectionError } from '../../apivault/projection.js';
import { parseSharedServerName, workspaceApprovalOwner } from '../../apivault/sharing-model.js';
import type { AuditEvent } from '../../audit/audit.js';
import { mayCallHost } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import { type CatalogSummary, type CatalogTool, markCatalogStale, policyRow } from '../../catalog/index.js';
import { logFailure } from '../../observability/log-line.js';
import {
  APPROVED_USE_MS,
  argsDigest,
  HELD_CALL_TTL_MS,
  KEPT_RESULT_MS,
  type OpenCallRow,
  openCallsStatement,
} from '../../policy/approvals.js';
import {
  type Decision,
  decide,
  evaluatePolicy,
  type PolicyRule,
  policyStatement,
  toolRisk,
} from '../../policy/evaluate.js';
import { type ChoiceAndStop, choiceAndStopStatement, isStopped, STOPPED_BY_OWNER } from '../../policy/owner-stop.js';
import { callsAutomatically, type PermissionChoice } from '../../policy/permission-choice.js';
import { toolEffect } from '../../policy/risk.js';
import { batchRows } from '../../store/sql.js';
import { startUpstreamSpan, tracePolicyDecision, traceStep } from '../../telemetry/instrument.js';
import { parseTraceparent, type Trace, traceOf, traceUnder } from '../../telemetry/tracer.js';
import { notARead } from '../../tools/own-tools.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { credentialSecrets, type UpstreamCredential } from '../../upstream/credential.js';
import { callTool, type UpstreamTarget } from '../../upstream/upstream-client.js';
import { isOutcomeUnknown, UpstreamError } from '../../upstream/upstream-error.js';
import { type CallHistoryFacts, recordCallHistory, resultPayload, resultStatus } from './api-history-record.js';
import { enableOperationsUrl } from './api-vault-next.js';
import {
  approvalAnswer,
  approvalInputRequired,
  approvalPageUrl,
  awaitDecision,
  callerDigest,
  clientSupportsUrlElicitation,
  openApprovalState,
  sealApprovalArguments,
} from './approval-continuation.js';
import { callInBackground, mayDetach, mayTakeLong, runningCall } from './background-calls.js';
import { type CallChain, chainOf, issueSpanId } from './call-chain.js';
import {
  claimKey,
  type Ending,
  earlierCall,
  holdKey,
  isBlankKey,
  KEPT_ERROR_HINT,
  KEY_CONFLICT,
  KEY_RUNNING,
  KEY_UNKNOWN,
  type KeyedCall,
  keyDigest,
  keyedDigest,
  NO_UPSTREAM_KEY_HINT,
  settleKey,
  UPSTREAM_KEY_HINT,
  upstreamKeyOf,
  upstreamKeyProperty,
} from './call-keys.js';
import type { GatewayContext } from './context.js';
import { databaseDispatch, databaseOutcome, isDatabaseWrite } from './database.js';
import {
  finishDatabaseCall,
  listSavedQueries,
  recordDatabaseCall,
  saveQuery,
  statementRequest,
} from './database-records.js';
import { keptAnswer, SENT_AT_KEY, sealHeldCall } from './held-call.js';
import { quarantinedTool } from './held-tool.js';
import { BACKGROUND_CALL_TIMEOUT_MS, pendingApprovalsFull, REQUEST_CALL_TIMEOUT_MS } from './limits.js';
import { type Delivery, deliver } from './mcp-result.js';
import { enabledServer, isToolResult } from './meta-shared.js';
import { stoppedResult } from './owner-stop.js';
import { switchNotice } from './permission-notice.js';
import { type ExposureProfile, profileAllowsTool } from './profile-store.js';
import { consumeToolCall } from './rate-limit.js';
import {
  type CachePlan,
  endCacheWrite,
  planCache,
  readCache,
  startCacheWrite,
  storeCache,
  withoutCacheMeta,
} from './response-cache.js';
import { validateArguments } from './schema-validate.js';
import { approvalUnavailableHint, hostRefusal } from './service-access.js';
import {
  checkSharedCall,
  consumeShareLimits,
  resolveSharedServer,
  type SharedTarget,
  sharedDiscoverable,
  sharingOn,
} from './sharing-access.js';
import {
  BACKGROUND_CALL_MAX_RESUMES,
  CALL_BUDGET_EXCEEDED,
  CALL_MAX_REDIRECTS,
  CALL_MAX_REQUESTS,
  describeFailure,
  eraTracking,
  isRenewalBusy,
  RENEWAL_BUSY_RETRY_AFTER_S,
  recordFailure,
  requestBudget,
  targetFor,
} from './upstream-ops.js';

/** One upstream tool call, as `mcp_call_tool` takes it and a direct tool call is mapped to it. */
export interface InvokeInput {
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  fingerprint?: string | undefined;
  approvalId?: string | undefined;
  /**
   * Skip the response cache for this call and refresh its entry (with
   * `GATEWAY_RESPONSE_CACHE_ENABLED`, for a tool with a reviewed cache rule); ignored otherwise.
   */
  fresh?: boolean | undefined;
  /**
   * The per-call controls (ADR 0034): environment, projection and page. An MCP tool takes only
   * `projection`; every control is joined to the digest an approval and a cached result bind.
   */
  rest?: RestCallControls | undefined;
  /** The caller's name for a call that writes, so a repeat is answered, not sent again (ADR 0057). */
  idempotencyKey?: string | undefined;
  /** The caller expects the call to take minutes and does not want to wait for it (ADR 0064). */
  background?: boolean | undefined;
}

/**
 * Results that are the upstream tool's own answer (passed through, or served from the response
 * cache), as opposed to a result the gateway wrote (a refusal, an approval hold, a failed call).
 * The text of an upstream answer is the upstream's to choose, so a caller that classifies a result
 * by its error code (a workflow step) trusts that code only when this does not hold.
 */
const upstreamAnswers = new WeakSet<CallToolResult>();

function upstreamAnswer(result: CallToolResult): CallToolResult {
  upstreamAnswers.add(result);
  return result;
}

/** True when `result` came back from {@link invokeTool} as the upstream tool's own answer. */
export function isUpstreamAnswer(result: CallToolResult): boolean {
  return upstreamAnswers.has(result);
}

/** How the call reached the gateway; a direct call names the alias the host used. */
export interface InvokeVia {
  /** The effective exposure profile when the caller already loaded it (saves one query). */
  profile?: ExposureProfile;
  /** Set for a call through a directly listed tool. */
  alias?: string;
  /** The caller already consumed the per-owner call limit for this call (before resolving it). */
  limitConsumed?: boolean;
  /** The server-issued invocation id the caller already used (for its own rate limit refusal). */
  invocationId?: string;
  /** The digest of the upstream view handle a view-marked call named, once checked (ADR 0026). */
  view?: string;
  /**
   * The history entry this call replays (ADR 0036), recorded on its audit and history rows. The
   * replay is decided like any call (ADR 0050).
   */
  replayOf?: string;
  /** Set for an `api_call_batch` item, which a device-routed connection refuses (ADR 0041). */
  batchItem?: boolean;
  /**
   * The gateway sends this call itself, because a person approved it (ADR 0053): its approval is marked
   * so, and losing that approval to the agent's own repeat is not a refusal to record.
   */
  continued?: true;
  /**
   * The run and step this call belongs to: a call of its own, never the client coming back for an
   * identical one. Its approval request is not shared; only a call that names its id could use it instead.
   */
  workflowStep?: string;
  /** Never the caller coming back for an earlier identical call: another of its calls already took that one. */
  newCall?: boolean;
  /**
   * The owner pressed Send on the console (ADR 0085): a person is looking at these exact arguments, so
   * a rule that asks for approval is answered by that, a Deny and a stop still refuse, the response
   * carries every header, and nothing is read from or kept in the response cache.
   */
  byPerson?: true;
  /** The Code Mode run this call is an SDK call of (ADR 0042), recorded on its audit rows. */
  codeRun?: string;
  /** Told when the call targets a database, before anything is read from it. */
  onDatabase?: () => void;
  /**
   * Asked in a batch before anything is read from a database, whose read costs more than other
   * calls: false refuses the item, so the batch stays within its query budget.
   */
  databaseRoom?: () => boolean;
  /**
   * The code making this call has read a database (ADR 0090), so its arguments and answer may hold
   * database values: none is recorded, cached or stored, and a call a person must approve is refused
   * instead of held.
   */
  holdsDatabaseValues?: true;
  /**
   * The id of the function call this call is nested in (ADR 0043): recorded on its audit rows only,
   * so the call correlates with its `gateway.function.call` row. It changes no check.
   */
  functionCall?: string;
  /** The caller can come back for the answer, so a long call may go on without it (ADR 0064). */
  detachable?: true;
  /** Only a tool known to only read may run ({@link knownRead}): the host was told that nothing changes. */
  readOnly?: true;
  /** The call runs in the background, with the time a long call needs. */
  detached?: true;
  /** Stream resumes left to the whole run this call is part of. */
  sharedResumes?: { left: number };
  /**
   * A call for a Swarm run, with nobody there to ask (ADR 0074). Whatever the permission mode says, only a
   * tool that reads and that the rules allow by themselves runs: never an approval, a shared or device
   * route, a cached answer or a later attempt. `secrets` gets what the call sent, to be looked for in
   * its answer; neither arguments nor answers are recorded.
   */
  unattended?: {
    runId: string;
    assignmentId: string;
    connectionId: string;
    grantExpiresAt?: number | undefined;
    mayDispatch: () => Promise<boolean>;
    secrets: string[];
  };
}

/**
 * The ways of calling that may read a database: the caller waits, and nothing read is stored. An
 * allow-list: a way not marked here is refused, and a new field of {@link InvokeVia} does not compile
 * until it is marked one way or the other.
 */
const DATABASE_WAYS: Record<keyof InvokeVia, boolean> = {
  profile: true,
  alias: true,
  limitConsumed: true,
  invocationId: true,
  batchItem: true,
  codeRun: true,
  onDatabase: true,
  databaseRoom: true,
  holdsDatabaseValues: true,
  detachable: true,
  readOnly: true,
  newCall: true,
  sharedResumes: true,
  view: false,
  replayOf: false,
  continued: false,
  workflowStep: false,
  byPerson: false,
  functionCall: false,
  detached: false,
  unattended: false,
};

export const storesNothing = (via: InvokeVia): boolean =>
  Object.entries(via).every(([way, set]) => set === undefined || DATABASE_WAYS[way as keyof InvokeVia] === true);

/** Whether the tool only reads, by the owner's classification and by the server's own hint. */
export const onlyReads = (tool: CatalogSummary): boolean =>
  toolRisk(policyRow(tool)).risk === 'read' && toolEffect(tool.annotations, tool.risk) === 'read';

/**
 * Whether the gateway itself can say that the tool only reads, so that a host may be told so: the
 * owner declared it (an API operation), the gateway built it (a database read), or the owner trusts
 * this server's annotations. A server's own unverified claim is not enough.
 */
export const knownRead = (
  tool: CatalogSummary,
  connection: Pick<UpstreamConnection, 'kind' | 'trustAnnotations'>,
): boolean =>
  onlyReads(tool) && (connection.kind !== 'mcp' || connection.trustAnnotations || !toolRisk(policyRow(tool)).hinted);

/** The reason a new or changed tool waits for approval, the only one a caller is told. */
const SCHEMA_DRIFT = 'schema_drift';
/** A call this slow leaves its tool's next one no margin within a request. */
const SLOW_CALL_MS = 15_000;
/** Longest between using up an approval and sending its call. */
const STARTING_MS = 30_000;

/**
 * Why a tool is hidden from the caller, or null when it is discoverable: excluded by the exposure
 * profile, disabled, held by a manager's quarantine (stale or not), denied by a `discover` policy, or
 * else new or changed and quarantined (a disabled connection is already `server_not_found`).
 */
export async function hiddenReason(
  ctx: GatewayContext,
  owner: string,
  profile: ExposureProfile,
  tool: CatalogTool,
): Promise<string | null> {
  if (!profileAllowsTool(profile, tool.connectionId, tool.name)) return 'profile_excluded';
  if (!tool.enabled) return 'tool_disabled';
  if (tool.hold !== null) return 'tool_held';
  const discover = await evaluatePolicy(ctx.db, { subject: owner, action: 'discover', tool: policyRow(tool) });
  if (discover.effect !== 'allow') return `discover_${discover.reason}`;
  return tool.state === 'quarantined' ? SCHEMA_DRIFT : null;
}

/**
 * The one governed path every upstream tool call takes, whether through `mcp_call_tool` or a
 * directly listed tool; the caller already holds `mcp:invoke`. Order: consume the per-owner call
 * limit (a direct call consumes it before resolving its alias), resolve the owner's enabled tool and refuse one the caller could not discover (or that the
 * effective profile excludes), check a supplied fingerprint, evaluate `invoke` policy (deny wins,
 * state gates), validate the arguments against the catalogued input schema (bounded; see
 * `schema-validate.ts`), consume a supplied approval for the exact call, request one when policy
 * requires it (up to the owner's pending cap), and only then call upstream with the stored
 * credential. Invalid arguments never reach an approver or the upstream, and never use up an
 * approval. An approval is consumed before the upstream call, so it is single use even when that
 * call fails. Every outcome, including each refusal, is audited with ids, fingerprint, digest and
 * timing; argument values are recorded only when the deployment opts into audit payloads, and are
 * redacted there.
 *
 * The upstream call inherits the caller's request signal, so a cancelled or disconnected caller
 * aborts the upstream request. When the caller sent a progress token, upstream progress is relayed
 * as `notifications/progress` on the caller's response stream. Stateless serving bounds both: a
 * `notifications/cancelled` sent as a separate HTTP request reaches a different server instance and
 * cannot cancel this call (closing the request does, in streamed and JSON mode alike), and a caller
 * that forces JSON responses gets no mid-call notifications. The result is capped at
 * `UPSTREAM_MAX_RESULT_BYTES` and an oversized one is refused with `too_large`. The upstream may
 * make at most `CALL_MAX_REQUESTS` HTTP requests, each following at most `CALL_MAX_REDIRECTS`
 * redirects (`budget_exceeded` otherwise), so a call fits the Workers Free subrequest limit; the
 * audit detail records how many it sent (`upstreamRequests`). An
 * upstream `notifications/tools/list_changed` seen during the call marks the catalog stale for the
 * next scheduled refresh.
 */
export async function invokeTool(
  ctx: GatewayContext,
  principal: Principal,
  input: InvokeInput,
  request: ServerContext,
  via: InvokeVia = {},
): Promise<CallToolResult> {
  const requestTrace = traceOf(request.http?.authInfo);
  const chain = chainOf(request);
  // One call of a chain (a batch item, a Code Mode or function call, a workflow step, a replay) runs
  // as its own span under the chain's, and its steps nest under that span (ADR 0046). A call that is
  // the whole request is the request's root span, as before.
  const callSpan =
    requestTrace && chain
      ? requestTrace.startSpan(
          'tool call',
          'internal',
          {
            'gateway.chain.kind': chain.kind,
            ...(PLAIN_TOOL_NAME.test(input.tool) ? { 'gen_ai.tool.name': input.tool } : {}),
          },
          chain.span,
        )
      : undefined;
  const ids: CallIds = {
    chain,
    spanId: callSpan?.context()?.spanId ?? (chain || !requestTrace ? issueSpanId() : undefined),
    parentSpanId: chain ? chain.spanId : null,
  };
  try {
    const answer = await governedInvoke(
      ctx,
      principal,
      input,
      request,
      via,
      requestTrace && callSpan ? traceUnder(requestTrace, callSpan) : requestTrace,
      ids,
    );
    // Projected and cut here, on the way out, so the response cache and kept answers hold it whole. A
    // call the gateway makes by itself only stores its answer: that is delivered when it is collected.
    const stored = via.detached || via.continued;
    const result =
      ids.deliver && !stored && isUpstreamAnswer(answer) ? upstreamAnswer(deliver(answer, ids.deliver)) : answer;
    callSpan?.setAttribute('gateway.outcome', result.isError ? 'error' : 'success');
    callSpan?.end(result.isError ? 'error' : 'ok');
    return result;
  } catch (error) {
    callSpan?.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
    callSpan?.end('error');
    throw error;
  }
}

/** A tool name with the plain shape a span may carry. */
const PLAIN_TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;

/** The call-chain ids of one invocation (ADR 0046). */
interface CallIds {
  chain: CallChain | undefined;
  /** The span the call ran as; undefined for a top-level call whose span is the request's root. */
  spanId: string | undefined;
  /** The chain's span, or null for a top-level call. */
  parentSpanId: string | null;
  /** Set for an MCP answer that goes to a model rather than to code. */
  deliver?: Delivery;
}

async function governedInvoke(
  ctx: GatewayContext,
  principal: Principal,
  input: InvokeInput,
  request: ServerContext,
  via: InvokeVia,
  trace: Trace | undefined,
  ids: CallIds,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const { chain } = ids;
  // Every record of this invocation carries one server-issued id (and the request's trace and root
  // span when telemetry is on), so the observability lookup can gather them; ids only, never values.
  // Issued first, so even a rate limit refusal is recorded under it.
  const invocationId = via.invocationId ?? crypto.randomUUID();
  trace?.correlate('invocation', invocationId);
  if (!via.limitConsumed) {
    const rateLimited = await consumeToolCall(ctx, principal, { signal: request.mcpReq.signal, invocationId });
    if (rateLimited) {
      trace?.setOutcome('rate_limited');
      return rateLimited;
    }
  }
  const traceIds = trace ? parseTraceparent(trace.root.traceparent() ?? '') : undefined;
  // The trace id every record of the call carries: the request's, else its chain's (ADR 0046).
  const callTraceId = traceIds?.traceId ?? chain?.traceId;
  const channel: Record<string, string> = {
    invocationId,
    ...(traceIds ? { traceId: traceIds.traceId, spanId: traceIds.spanId } : {}),
    ...(!traceIds && callTraceId ? { traceId: callTraceId } : {}),
    ...(chain && ids.spanId !== undefined ? { callSpanId: ids.spanId } : {}),
    ...(chain ? { parentSpanId: chain.spanId, chainKind: chain.kind, chainId: chain.id } : {}),
    ...(via.alias === undefined ? {} : { via: 'direct', alias: via.alias }),
    // A call an upstream MCP Apps view made: the handle's digest, never the upstream view URI.
    ...(via.view === undefined ? {} : { view: via.view }),
    ...(via.replayOf === undefined ? {} : { replayOf: via.replayOf }),
    ...(via.codeRun === undefined ? {} : { codeRun: via.codeRun }),
    ...(via.functionCall === undefined ? {} : { functionCall: via.functionCall }),
    ...(via.continued ? { continued: 'true' } : {}),
    ...(via.detached ? { background: 'true' } : {}),
    ...(via.byPerson ? { sentBy: 'person' } : {}),
    ...(via.unattended ? { runId: via.unattended.runId, assignmentId: via.unattended.assignmentId } : {}),
  };
  // A REST call's history row (ADR 0036) is written with each of its audited outcomes once the
  // operation is resolved; `history` holds what that row knows beyond the audit event.
  let history: CallHistoryFacts | undefined;
  // `payload` is recorded only when the deployment opts in (GatewayModuleOptions.recordAuditPayloads).
  // The request outcome for the local trace: a step that knows the exact code sets it first, and
  // any other refusal this path audits is a plain `refused`.
  // Withhold payloads until we have positively identified a non-database target.
  let captureArguments = false;
  const audit = async (event: Omit<AuditEvent, 'action'>) => {
    if (event.outcome === 'denied') trace?.setOutcome('refused', 'default');
    await ctx.audit.record(principal, {
      action: 'gateway.tool.invoke',
      ...(!captureArguments || via.unattended ? {} : { payload: { arguments: input.arguments } }),
      ...event,
      detail: { ...channel, ...event.detail },
    });
    if (history) await recordCallHistory(ctx, event, history);
  };
  // One span for resolving the call against the stored catalog: profile, connection, tool and the
  // discover filter, labelled with the fixed reason a tool is hidden or `found`.
  const lookup = await traceStep(
    trace,
    'catalog lookup',
    async (): Promise<{
      connection: Awaited<ReturnType<typeof enabledServer>>;
      tool: CatalogTool | null;
      hidden: string | null;
      profile: ExposureProfile;
      shared?: SharedTarget;
    }> => {
      const profile = via.profile ?? (await ctx.profiles.effective(owner));
      // A collection shared into a workspace (ADR 0039): resolved through the caller's membership,
      // read live, and catalogued under its owner. Profiles curate the caller's own connections only.
      if (sharingOn(ctx) && parseSharedServerName(input.server)) {
        const shared = await resolveSharedServer(ctx, principal, input.server);
        if (!shared) {
          const missing = toolError(
            'server_not_found',
            `No enabled server named "${input.server}"`,
            'List servers with mcp_list_servers.',
          );
          return { connection: missing, tool: null, hidden: 'server_not_found', profile };
        }
        const tool = await ctx.catalog.get(shared.access.share.owner, shared.connection.id, input.tool);
        const hidden = !tool
          ? 'tool_not_found'
          : !tool.enabled
            ? 'tool_disabled'
            : tool.hold !== null
              ? 'tool_held'
              : !(await sharedDiscoverable(ctx, shared, tool))
                ? 'share_excluded'
                : tool.state === 'quarantined'
                  ? SCHEMA_DRIFT
                  : null;
        return { connection: shared.connection, tool, hidden, profile, shared };
      }
      const connection = await enabledServer(ctx, owner, input.server, profile);
      if (isToolResult(connection)) return { connection, tool: null, hidden: 'server_not_found', profile };
      const tool = await ctx.catalog.get(owner, connection.id, input.tool);
      // Only a tool the caller could discover can be called: the same filter as search and listing.
      const hidden = tool ? await hiddenReason(ctx, owner, profile, tool) : 'tool_not_found';
      return { connection, tool, hidden, profile };
    },
    { label: (found) => ({ outcome: found.hidden ?? 'found' }) },
  );
  const { connection, shared } = lookup;
  // Whose definitions, policies and catalog the call reads: the caller's own, or the share owner's.
  const definitionOwner = shared ? shared.access.share.owner : owner;
  // Whose approvals a held call waits in: the caller's own, or the caller's namespace in the
  // workspace, which only the workspace's approvers decide (ADR 0039).
  const approvalOwner = shared ? workspaceApprovalOwner(shared.access.workspace.id, owner) : owner;
  if (isToolResult(connection)) {
    await audit({ outcome: 'denied', target: input.server, detail: { reason: 'server_not_found' } });
    return connection;
  }
  const target = `${connection.id}/${input.tool}`;
  const { tool, hidden } = lookup;
  const database = connection.kind === 'database';
  const databaseWrite = database && isDatabaseWrite(input.tool);
  const tainted = via.holdsDatabaseValues === true;
  captureArguments = !database && !tainted;
  if (database) via.onDatabase?.();
  if (database && via.databaseRoom?.() === false) {
    await audit({ outcome: 'denied', target, detail: { connectionId: connection.id, reason: 'batch_query_budget' } });
    return toolError(
      'invalid_request',
      'Not run: a database read costs more than other calls, and this batch leaves no room for it',
      'Send fewer items in the batch with it, or call it alone with mcp_call_tool.',
    );
  }
  // Database values are never stored (ADR 0078, ADR 0090): a batch and a Code Mode run the caller
  // waits for keep nothing, while a workflow, function, background run or replay would have to.
  if (database && (input.background || !storesNothing(via))) {
    await audit({
      outcome: 'denied',
      target,
      detail: { connectionId: connection.id, reason: 'database_interactive_only' },
    });
    return toolError(
      'foreground_required',
      'Database calls run only while you wait: a workflow, function or background run would have to store their values',
      `Call it with mcp_call_tool (server "${input.server}", tool "${input.tool}"), or in a mcp_run_code run without idempotencyKey or a long timeoutMs.`,
    );
  }
  if (via.unattended && (shared || connection.id !== via.unattended.connectionId)) {
    await audit({ outcome: 'denied', target, detail: { connectionId: connection.id, reason: 'not_pinned_server' } });
    return toolError('server_not_found', 'The server of this tool is not the one the run was approved with');
  }
  if (!tool || hidden) {
    await audit({
      outcome: 'denied',
      target,
      detail: { connectionId: connection.id, reason: hidden ?? 'tool_not_found' },
    });
    // The caller could find this tool but for its definition, so it learns why it cannot go on with it.
    if (tool && hidden === SCHEMA_DRIFT) {
      const linked = connection.kind === 'rest' && !shared && ctx.config.consoleEnabled;
      return quarantinedTool(
        tool,
        linked ? enableOperationsUrl(ctx.config.resourceUrl, connection.id, [tool.name]) : undefined,
      );
    }
    return toolError('tool_not_found', `No tool "${input.tool}" on "${input.server}"`, 'Use mcp_search_tools.');
  }
  const runnable = databaseWrite || onlyReads(tool);
  if (database && (!runnable || !tool.description || tool.approvedFingerprint !== tool.fingerprint)) {
    await audit({
      outcome: 'denied',
      target,
      detail: { connectionId: connection.id, reason: 'database_not_reviewed' },
    });
    return toolError('policy_denied', 'Ask the owner to review the database operation');
  }
  // A saved statement takes its place now, so that everything below sees what will really run.
  let saveAs: string | undefined;
  let listSaved = false;
  if (database && (tool.name === 'db_query' || tool.name === 'db_execute')) {
    const asked = await statementRequest(ctx, definitionOwner, connection.id, tool.name, input.arguments);
    if ('problem' in asked) {
      await audit({ outcome: 'denied', target, detail: { connectionId: connection.id, reason: 'saved_query' } });
      return toolError('invalid_arguments', asked.problem);
    }
    if ('list' in asked) listSaved = true;
    else {
      input = { ...input, arguments: asked.args };
      saveAs = asked.saveAs;
    }
  }
  const detail: Record<string, string> = {
    ...(database ? { protocol: 'database' } : {}),
    connectionId: connection.id,
    tool: tool.name,
    fingerprint: tool.fingerprint,
    // What the call could do, so that a later reader can tell a change from a read (ADR 0062).
    effect: toolEffect(tool.annotations, tool.risk),
  };
  // The tracing contract (ADR 0033) of a REST call, issued once the operation is resolved, so every
  // history row of the call carries it, refusals included.
  const execution: ExecutionTrace | undefined =
    connection.kind === 'rest'
      ? {
          traceId: callTraceId ?? issueTraceId(),
          agentId: principal.clientId,
          sessionId: sessionOf(request),
          invocationId,
        }
      : undefined;
  if (execution && ctx.config.apiVaultEnabled) {
    history = {
      base: {
        owner: definitionOwner,
        ...(shared ? { workspaceId: shared.access.workspace.id, callerSubject: owner } : {}),
        connectionId: connection.id,
        operation: tool.name,
        fingerprint: tool.fingerprint,
        invocationId,
        traceId: execution.traceId,
        agentId: execution.agentId,
        sessionId: execution.sessionId,
        principal,
        ...(via.replayOf === undefined ? {} : { replayOf: via.replayOf }),
        spanId: ids.spanId ?? traceIds?.spanId ?? null,
        parentSpanId: ids.parentSpanId,
        ...(chain ? { chainKind: chain.kind, chainId: chain.id } : {}),
      },
    };
  }
  // A REST call recorded without telemetry or a chain still names its issued trace id on its audit
  // records, so an incident's evidence and the history lead to the same call (ADR 0046).
  if (execution && channel.traceId === undefined) channel.traceId = execution.traceId;
  if (input.fingerprint !== undefined && input.fingerprint !== tool.fingerprint) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'stale_reference' } });
    return toolError(
      'stale_reference',
      'The tool definition changed since you inspected it',
      via.alias === undefined
        ? 'Inspect it again with mcp_get_tool.'
        : 'List tools again, or inspect it with mcp_get_tool.',
    );
  }
  if (via.readOnly && !knownRead(tool, connection)) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'not_read_only' } });
    return notARead(tool.name);
  }
  if (via.unattended && !onlyReads(tool)) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'not_read_only' } });
    return toolError('policy_denied', 'Only a tool that reads can be called here');
  }
  // The rules are kept: a REST call's environment rules (ADR 0036) decide once its environment is known.
  let rules: PolicyRule[] = [];
  // A REST call also needs its route (ADR 0041): read in the same batch, so it costs no extra D1 call.
  let route: DeviceRoute | null = null;
  // Automatic mode (ADR 0050, and ADR 0052 for a service client) covers the caller's own calls only: a
  // member's call of a shared collection keeps its approvals.
  const ownCall = !shared;
  let choice: PermissionChoice | null = null;
  let automatic = false;
  // What this client already asked for and has not got the answer of (ADR 0053), read with the policy.
  let openCalls: OpenCallRow[] = [];
  let stopped = false;
  const openCallsRead = openCallsStatement(ctx.db, owner, principal.clientId, connection.id, tool.name, ctx.now());
  let decision: Decision = await tracePolicyDecision(trace, 'invoke', async () => {
    if (connection.kind === 'rest') {
      const [policies, standing, open, routed] = await ctx.db.batch([
        policyStatement(ctx.db, definitionOwner, 'invoke', connection.id, tool.name),
        choiceAndStopStatement(ctx.db, definitionOwner, principal),
        openCallsRead,
        routeStatement(ctx.db, definitionOwner, connection.id),
      ]);
      rules = batchRows<PolicyRule>(policies);
      ({ choice, stopped } = standingOf(batchRows<ChoiceAndStop>(standing)[0]));
      openCalls = batchRows<OpenCallRow>(open);
      route = routeOf(batchRows<RouteRow>(routed)[0]);
    } else {
      const [policies, standing, open] = await ctx.db.batch([
        policyStatement(ctx.db, definitionOwner, 'invoke', connection.id, tool.name),
        choiceAndStopStatement(ctx.db, definitionOwner, principal),
        openCallsRead,
      ]);
      rules = batchRows<PolicyRule>(policies);
      ({ choice, stopped } = standingOf(batchRows<ChoiceAndStop>(standing)[0]));
      openCalls = batchRows<OpenCallRow>(open);
    }
    // What the owner allowed for the whole account is theirs alone too (ADR 0050): a member's write runs
    // without the workspace's approval only by an allow rule on the collection, environment or operation.
    if (shared) rules = rules.filter((rule) => rule.level !== 'user' || rule.effect !== 'allow');
    automatic =
      !via.unattended && ownCall && callsAutomatically(principal, choice, ctx.config.permissionPreset, ctx.now());
    return decide({ subject: definitionOwner, action: 'invoke', tool: policyRow(tool), automatic }, rules);
  });
  const asPerson = (ruled: Decision): Decision =>
    via.byPerson && ruled.effect === 'approval_required' ? { ...ruled, effect: 'allow' } : ruled;
  decision = asPerson(decision);
  // Before the rules' own answer, so an agent hears that everything stopped, not that one tool is denied.
  const refuseAsStopped = async () => {
    trace?.setOutcome('policy_denied');
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: STOPPED_BY_OWNER } });
    return stoppedResult();
  };
  if (stopped) return refuseAsStopped();
  if (decision.effect === 'deny') {
    trace?.setOutcome('policy_denied');
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: decision.reason } });
    return toolError('policy_denied', `The call is not allowed (${decision.reason})`);
  }
  if (listSaved) {
    const items = await listSavedQueries(ctx, definitionOwner, connection.id);
    await audit({ outcome: 'success', target, detail: { ...detail, reason: 'list_saved' } });
    const saved = { saved: items };
    return { content: [{ type: 'text', text: JSON.stringify(saved) }], structuredContent: saved };
  }
  if (via.unattended && route) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'device_route' } });
    return toolError('policy_denied', 'A run cannot use a device');
  }
  // A read is safe to repeat, so it needs no key. An upstream that takes one is given its own. A key
  // keeps the answer, so a database call and code that has read one never have one (ADR 0090).
  const idempotencyKey = database || tainted || tool.risk === 'read' ? undefined : input.idempotencyKey;
  const keyProperty = idempotencyKey === undefined ? undefined : upstreamKeyProperty(tool.inputSchema);
  const callerArguments = input.arguments;
  let upstreamKey = keyProperty !== undefined && !isBlankKey(input.arguments[keyProperty]);
  let check: ReturnType<typeof validateArguments> | undefined;
  if (idempotencyKey !== undefined && keyProperty !== undefined && !upstreamKey) {
    const given = await upstreamKeyOf(principal, connection.id, tool.name, idempotencyKey);
    const filled = { ...input.arguments, [keyProperty]: given };
    check = validateArguments(tool.inputSchema, filled);
    // An upstream that takes keys of another shape is given none, and the caller is told so.
    upstreamKey = check.ok;
    if (check.ok) input = { ...input, arguments: filled };
  }
  if (!check?.ok) check = validateArguments(tool.inputSchema, input.arguments);
  if (!check.ok) {
    if (check.code === 'invalid_arguments') {
      await audit({
        outcome: 'denied',
        target,
        detail: { ...detail, reason: check.code, keyword: check.keyword },
      });
      return toolError(
        'invalid_arguments',
        `Argument ${check.path === '' ? '(root)' : `"${check.path}"`} is invalid: ${check.message}`,
        'Inspect the input schema with mcp_get_tool and repeat the call with matching arguments.',
      );
    }
    await audit({
      outcome: 'denied',
      target,
      detail: { ...detail, reason: check.code, schemaReason: check.reason },
    });
    return toolError(
      'schema_unsupported',
      `The tool's input schema cannot be checked safely (${check.reason}): ${check.message}`,
      check.reason === 'too_complex'
        ? 'The gateway refuses calls it cannot validate within its work budget. Send smaller arguments ' +
            '(for example split a long list across calls), or ask the upstream server owner to simplify the schema.'
        : 'The gateway refuses calls it cannot validate. Ask the upstream server owner to simplify the schema.',
    );
  }
  const controls = controlsOf(input.rest);
  // The share's own checks (ADR 0039): the caller right, the agent, parameter and page limits.
  if (shared) {
    const refused = checkSharedCall(shared, principal, tool, input.arguments, controls);
    if (refused) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'share_limit' } });
      return refused;
    }
  }
  if (connection.kind !== 'rest' && (controls?.environment !== undefined || controls?.page !== undefined)) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'rest_controls_unsupported' } });
    return toolError(
      'invalid_arguments',
      'environment and page apply only to REST operations',
      'Repeat the call without them; projection works here.',
    );
  }
  // An MCP answer is filtered by the gateway (a REST one by its adapter), and only for a caller that
  // reads it: code, a function or a workflow gets it whole and selects for itself. A wrong expression
  // is refused before anything is asked or sent.
  const scripted = !!(via.codeRun || via.functionCall || via.workflowStep || via.unattended);
  if (connection.kind !== 'rest' && controls?.projection && scripted) {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'rest_controls_unsupported' } });
    return toolError(
      'invalid_arguments',
      'In code, a function or a workflow, projection applies only to REST operations',
      'Repeat the call without it and select the fields from the answer yourself.',
    );
  }
  let projection: CompiledProjection | undefined;
  if (connection.kind !== 'rest' && controls?.projection) {
    try {
      projection = compileProjection(controls.projection.syntax, controls.projection.expression);
    } catch (error) {
      if (!isProjectionError(error)) throw error;
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: error.code } });
      return toolError(
        error.code,
        `The projection is refused: ${error.message}`,
        'Fix it, or call without projection.',
      );
    }
  }
  if (connection.kind !== 'rest' && !scripted) {
    // A declared write's answer is never cut, since asking again would repeat the write.
    const cuttable = via.view === undefined && (detail.effect === 'read' || detail.effect === 'unknown');
    ids.deliver = { projection, ...(cuttable ? { cut: { repeatable: detail.effect === 'read' } } : {}) };
  }
  // The controls change where the call goes and what comes back, so they join the digest: an
  // approval or a cached result for one environment, page or filter never serves another.
  const bound = controls ? { arguments: input.arguments, controls } : input.arguments;
  let digest: string;
  /** What an approval binds: the arguments, and the key the call is made under. */
  let boundDigest: string;
  /** What the call history records: the arguments the caller gave, without a key the gateway added. */
  let historyDigest: string;
  let keyed: KeyedCall | undefined;
  try {
    digest = await argsDigest(bound);
    boundDigest = digest;
    historyDigest =
      input.arguments === callerArguments
        ? digest
        : await argsDigest(controls ? { arguments: callerArguments, controls } : callerArguments);
    if (idempotencyKey !== undefined) {
      keyed = {
        owner,
        clientId: principal.clientId,
        key: await keyDigest(idempotencyKey),
        connectionId: connection.id,
        tool: tool.name,
        argsDigest: digest,
        destination: connection.url,
        upstreamKey,
        invocationId,
      };
      // Another key is another call: an approval, or the answer of an approved call, never serves it.
      boundDigest = await keyedDigest(digest, idempotencyKey);
    }
  } catch {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'invalid_arguments' } });
    return toolError('invalid_arguments', 'Arguments must be plain JSON values');
  }
  type DispatchDenial = 'run_stopped' | 'grant_expired';
  const dispatchDenial = async (run: NonNullable<InvokeVia['unattended']>): Promise<DispatchDenial | undefined> => {
    if (!(await run.mayDispatch())) return 'run_stopped';
    if (run.grantExpiresAt !== undefined && ctx.now() >= run.grantExpiresAt) return 'grant_expired';
    return undefined;
  };
  const refuseDispatch = async (reason: DispatchDenial) => {
    await audit({ outcome: 'denied', target, detail: { ...detail, reason } });
    return toolError(
      'policy_denied',
      reason === 'grant_expired'
        ? 'The API Vault grant for this tool expired. Do not retry'
        : 'This run no longer accepts tool calls. Do not retry',
    );
  };
  // A REST connection's call (ADR 0033) goes through its execution adapter: the request is built and
  // checked against the stored definitions now, before any approval is requested or used up, so a
  // call that could never be sent costs no approval and reaches no approver. Nothing is sent here.
  let restCall: PreparedRestCall | undefined;
  if (history) history.base.argsDigest = historyDigest;
  const shareScope = shared
    ? {
        shareId: shared.access.share.id,
        workspaceId: shared.access.workspace.id,
        member: owner,
        maxResponseBytes: shared.access.share.limits.data?.maxResponseBytes,
      }
    : undefined;
  // Exactly one runtime per connection (ADR 0041): its device route when it has one, else the
  // cloud. A device-routed call is refused by the device adapter when the route is not served; it is
  // never sent by the cloud instead.
  let restAdapter: ExecutionAdapter<PreparedRestCall> | undefined;
  if (connection.kind === 'rest' && execution) {
    restAdapter = route ? deviceRestAdapter(ctx, route, { batchItem: via.batchItem }) : cloudRestAdapter(ctx);
    const adapter = restAdapter;
    const traceFields = {
      runtime: adapter.runtime,
      traceId: execution.traceId,
      agentId: execution.agentId,
      ...(execution.sessionId === null ? {} : { sessionId: execution.sessionId }),
    };
    Object.assign(detail, traceFields);
    // Resolving the REST environment can renew its OAuth grant.
    if (via.unattended) {
      const denial = await dispatchDenial(via.unattended);
      if (denial) return refuseDispatch(denial);
    }
    const prepared = await traceStep(trace, 'rest prepare', () =>
      adapter.prepare({
        owner: definitionOwner,
        principal,
        connection,
        tool,
        arguments: input.arguments,
        controls,
        share: shareScope,
        argsDigest: digest,
        noArtifacts: via.unattended !== undefined || tainted,
        allHeaders: via.byPerson,
      }),
    );
    if (!prepared.ok) {
      if (prepared.code === 'policy_denied') trace?.setOutcome('policy_denied');
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: prepared.code } });
      return toolError(prepared.code, prepared.message, prepared.hint);
    }
    restCall = prepared.call;
    detail.environment = restCall.environment.name;
    if (history) {
      history.base.environmentId = restCall.environment.id;
      history.base.environment = restCall.environment.name;
      history.base.route = restCall.device ? 'device' : 'cloud';
    }
    // The environment is known now: its `environment` policy rules join the lattice (ADR 0036), so
    // a Deny there refuses and an Ask there holds even a call the other levels would allow.
    decision = decide(
      {
        subject: definitionOwner,
        action: 'invoke',
        tool: policyRow(tool),
        environmentId: restCall.environment.id,
        automatic,
      },
      rules,
    );
    decision = asPerson(decision);
    if (decision.effect === 'deny') {
      trace?.setOutcome('policy_denied');
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: decision.reason } });
      return toolError('policy_denied', `The call is not allowed (${decision.reason})`);
    }
  }
  // Before an approval, a cached answer or anything is sent: the hosts a service client's owner named.
  if (!mayCallHost(principal, restCall ? restCall.request.url : connection.url)) {
    trace?.setOutcome('policy_denied');
    await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'host_not_allowed' } });
    const refusal = hostRefusal(ctx, principal);
    return toolError('policy_denied', refusal.message, refusal.hint);
  }
  // The operation in its environment for an API: a call lost there is never sent again elsewhere.
  if (keyed && restCall) keyed.destination = restCall.fingerprint;
  const tuple = {
    connectionId: connection.id,
    toolName: tool.name,
    // A REST call's approval binds the fingerprint of the operation in the environment it is sent
    // in (the catalog row's for the active one), so it never serves another environment.
    fingerprint: restCall?.fingerprint ?? tool.fingerprint,
    argsDigest: boundDigest,
  };
  // `resolved`: the id names one of the owner's approvals (sealed by the gateway, or found by the
  // consume), so the record may correlate it; a caller-sent id that matched nothing stays the target
  // only, and the observability lookup never follows it.
  const auditConsume = async (approvalId: string, reason: string | undefined, resolved: boolean) => {
    if (reason !== undefined) trace?.setOutcome('refused', 'default');
    const event = {
      outcome: reason === undefined ? ('success' as const) : ('denied' as const),
      target: approvalId,
      detail: {
        ...channel,
        ...detail,
        argsDigest: digest,
        ...(resolved ? { approvalId } : {}),
        ...(reason === undefined ? {} : { reason }),
      },
    };
    await ctx.audit.record(principal, { action: 'gateway.approval.consume', ...event });
    // A refused approval (declined, denied, used up or for another call) ends the call: its history row.
    if (history && reason !== undefined) await recordCallHistory(ctx, event, history);
  };
  // An in-band retry names its approval through the sealed requestState instead of approvalId. A repeat
  // that names none but is exactly a call a person approved comes back for that one (ADR 0053), so an
  // agent that lost the id neither asks again nor sends the call twice. A call made by code or a batch
  // only gets the answer of one already sent: it never uses an approval it was not handed.
  let approvalId = input.approvalId;
  const rawState = request.mcpReq.requestState();
  const same =
    ownCall && !via.unattended && via.workflowStep === undefined
      ? openCalls.filter((open) => open.args_digest === boundDigest && open.fingerprint === tuple.fingerprint)
      : [];
  if (
    approvalId === undefined &&
    ownCall &&
    !via.unattended &&
    via.view === undefined &&
    typeof rawState !== 'string'
  ) {
    if (!via.newCall) {
      approvalId = same.find(
        (open) =>
          open.status === 'consumed' ||
          (open.status === 'approved' && (chain === undefined || decision.effect === 'allow')),
      )?.id;
    }
    // Allowed since the client asked for it: this call replaces the request that still waits, so
    // approving that one later does not send it again. A decision made just now wins instead.
    const waiting = same.find((open) => open.status === 'pending')?.id;
    if (approvalId === undefined && waiting !== undefined && decision.effect === 'allow') {
      const withdrawn = await ctx.approvals.withdraw(owner, principal.clientId, [waiting]);
      if (withdrawn.length > 0) detail.withdrawnApproval = waiting;
      else {
        const decided = await ctx.approvals.get(owner, waiting);
        if (!via.newCall && (decided?.status === 'approved' || decided?.continuation)) approvalId = waiting;
      }
    }
  }
  const adopted = approvalId !== undefined && input.approvalId === undefined && typeof rawState !== 'string';
  const detachable = !database && via.detachable === true && !shared && !chain && via.view === undefined && !restCall;
  // The exact call under its key, so a repeat finds the one still running.
  const backgroundKey = `${connection.id}/${tool.name}/${boundDigest}`;
  // What an earlier call under this key came to, before anything is asked, used up or sent.
  const repeated = async (call: KeyedCall): Promise<CallToolResult | null> => {
    const earlier = await earlierCall(ctx, call, request.mcpReq.signal);
    if (earlier.state === 'free') return null;
    if (earlier.state === 'running' && detachable) {
      const running = await runningCall(ctx, principal, backgroundKey, request);
      if (running) return running.upstream ? upstreamAnswer(running.result) : running.result;
    }
    trace?.setOutcome(earlier.state === 'done' ? 'success' : 'refused', 'default');
    await ctx.audit.record(principal, {
      action: 'gateway.tool.repeat',
      outcome: earlier.state === 'done' ? 'success' : 'denied',
      target,
      detail: { ...channel, ...detail, argsDigest: digest, reason: `key_${earlier.state}` },
    });
    if (earlier.state === 'conflict') return KEY_CONFLICT();
    if (earlier.state === 'running') return KEY_RUNNING();
    if (earlier.state === 'unknown') return KEY_UNKNOWN();
    const { result } = earlier;
    const answer = {
      ...result,
      _meta: { ...result._meta, [SENT_AT_KEY]: new Date(earlier.sentAt).toISOString() },
    };
    return earlier.upstream ? upstreamAnswer(answer) : answer;
  };
  // The first call used the approval up a moment ago and is about to take its key.
  const startingNow = async (id: string): Promise<CallToolResult | null> => {
    const used = await ctx.approvals.get(approvalOwner, id);
    return used?.status === 'consumed' && ctx.now() - (used.consumedAt ?? 0) < STARTING_MS ? KEY_RUNNING() : null;
  };
  // A call the gateway runs for its approval, or that names one, is answered by that approval first.
  if (keyed && approvalId === undefined && typeof rawState !== 'string') {
    const answered = await repeated(keyed);
    if (answered) return answered;
  }
  if (typeof rawState === 'string') {
    // A shared call is never held in band, so it has no state to resume.
    const state = shared ? null : await openApprovalState(ctx, owner, rawState);
    const bound =
      state !== null &&
      state.exp > ctx.now() &&
      state.principal === (await callerDigest(principal)) &&
      state.connectionId === tuple.connectionId &&
      state.toolName === tuple.toolName &&
      state.argsDigest === boundDigest &&
      (input.approvalId === undefined || input.approvalId === state.approvalId);
    if (!state || !bound) {
      await auditConsume(state?.approvalId ?? target, 'invalid_state', false);
      return toolError(
        'approval_invalid',
        'The approval state is invalid, expired, or for a different call or caller',
        'Repeat the exact call without requestState to request a new approval.',
      );
    }
    // The approval binds the tool definition it was requested for; once that changed it can never
    // be consumed, so asking the person again would loop. One the gateway already sent is answered.
    if (state.fingerprint !== tuple.fingerprint && !(await ctx.approvals.get(owner, state.approvalId))?.continuation) {
      await auditConsume(state.approvalId, 'tool_changed', true);
      return toolError(
        'approval_invalid',
        'The tool changed after this approval was requested, so the approval cannot be used',
        'Repeat the exact call without requestState to request a new approval for the current tool.',
      );
    }
    if (approvalAnswer(request) === 'decline') {
      await auditConsume(state.approvalId, 'declined', true);
      return toolError(
        'approval_declined',
        `The approval request was declined or cancelled in the client, so approval ${state.approvalId} was not used`,
        `If nobody has decided it yet, a person can still decide it at ${approvalPageUrl(ctx, state.approvalId)}; ` +
          'after an approval, repeat the exact call with that approvalId.',
      );
    }
    approvalId = state.approvalId;
    // The person may still be on the page: wait a little for the decision before asking again.
    const waitedFor = approvalId;
    const status = await traceStep(
      trace,
      'approval wait',
      () => awaitDecision(ctx, owner, waitedFor, request.mcpReq.signal),
      { wait: true, label: (decided) => ({ outcome: String(decided) }) },
    );
    // A caller that cancelled while waiting is gone: no audit row and no fresh state for it.
    if (request.mcpReq.signal.aborted) {
      return toolError('cancelled', 'The request was cancelled while waiting for the decision');
    }
    if (status === 'pending') {
      trace?.setOutcome('approval_required');
      await audit({
        outcome: 'approval_required',
        target,
        detail: { ...detail, reason: 'awaiting_decision', approvalId, argsDigest: digest, inBand: true },
      });
      return approvalInputRequired(ctx, owner, state, true);
    }
    if (status === 'denied') {
      await auditConsume(approvalId, 'denied', true);
      return toolError(
        'approval_denied',
        'A person denied this call',
        'Do not repeat it unless the person asks you to; a new attempt requests a new approval.',
      );
    }
    // The person may have stopped every agent during the wait; the approval stays unused.
    if (await isStopped(ctx.db, principal)) return refuseAsStopped();
  }
  // Everything that could refuse the call was asked. What is left may take minutes, so it is done where
  // it outlives this request, checks included: nothing was used up here (ADR 0064).
  if (
    detachable &&
    ctx.callBackground &&
    mayDetach(principal) &&
    (input.background === true || mayTakeLong(tool, ctx.now())) &&
    (approvalId === undefined
      ? decision.effect === 'allow'
      : (await ctx.approvals.get(approvalOwner, approvalId))?.status === 'approved')
  ) {
    const read = tool.risk === 'read' && approvalId === undefined;
    const readKey = tool.risk === 'read' ? input.idempotencyKey : undefined;
    const callKey = keyed
      ? backgroundKey
      : readKey && `${connection.id}/${tool.name}/${await keyedDigest(digest, readKey)}`;
    const answer = await callInBackground(
      ctx,
      principal,
      { ...input, arguments: callerArguments, approvalId },
      request,
      {
        connectionId: connection.id,
        read,
        // An agent that lost its connection before it had the callId finds its call by repeating it under
        // its key. Without one it is another call: a read may be repeated to see what changed since.
        ...(callKey === undefined ? {} : { key: callKey }),
        invocationId,
        alias: via.alias,
        cut: ids.deliver?.cut,
      },
    );
    if (answer) {
      trace?.setOutcome(answer.result.isError ? 'error' : 'success');
      return answer.upstream ? upstreamAnswer(answer.result) : answer.result;
    }
  }
  const timeoutMs = via.detached ? BACKGROUND_CALL_TIMEOUT_MS : REQUEST_CALL_TIMEOUT_MS;
  // A shared call about to be sent consumes the share's counted limits (ADR 0039) now, before any
  // approval is used up: a refused call sends nothing and costs nothing, and the counters are given
  // back if the call is refused later, before sending.
  let releaseLimits: (() => Promise<void>) | undefined;
  if (shared && (approvalId !== undefined || decision.effect === 'allow')) {
    const limited = await consumeShareLimits(ctx, shared, principal, tool.name);
    if (!limited.ok) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'share_limit' } });
      return limited.result;
    }
    releaseLimits = limited.release;
  }
  // Any call that is not a `read` may change what the connection's reads return (ADR 0032). Before
  // it goes upstream its cached entries go and the write counts as in flight, so no read planned
  // until it ends stores an older result; after it, whatever its outcome, they go again. The first
  // purge runs before an approval is used up, so a refusal here never costs the caller one.
  const writesCache =
    ctx.config.gatewayResponseCacheEnabled &&
    tool.risk !== 'read' &&
    (approvalId !== undefined || decision.effect === 'allow');
  if (writesCache) {
    try {
      await startCacheWrite(ctx, definitionOwner, connection.id, timeoutMs);
    } catch (error) {
      await releaseLimits?.();
      logFailure('gateway.cache', 'cache_purge_failed', error, { invocationId, connectionId: connection.id });
      await audit({ outcome: 'error', target, detail: { ...detail, code: 'cache_unavailable' } });
      return toolError(
        'unavailable',
        'The gateway could not invalidate cached reads of this connection, so the call was not sent',
        approvalId === undefined
          ? 'Repeat the call shortly; nothing was sent upstream.'
          : 'Repeat the call shortly with the same approvalId; nothing was sent upstream and the approval was not used.',
        { retryable: true },
      );
    }
  }
  if (approvalId !== undefined) {
    const consumedId = approvalId;
    const consumer = { ...tuple, requesterClientId: principal.clientId };
    // The workspace's current approval lifetime applies to approvals granted before it was lowered.
    if (shared) await capWorkspaceApproval(ctx, approvalOwner, consumedId, shared.access.workspace.maxApprovalTtlMs);
    const consumed = await traceStep(
      trace,
      'approval consume',
      () => ctx.approvals.consumeApproval(consumedId, approvalOwner, consumer, via.continued === true),
      { label: (result) => ({ outcome: result.ok ? 'consumed' : result.reason }) },
    );
    // The gateway already sent this call when the person approved it: its answer is what the repeat is
    // for (ADR 0053). Nothing is sent, so nothing else of this call applies.
    if (!consumed.ok && consumed.reason === 'not_approved' && !shared) {
      const kept = via.continued
        ? null
        : await keptAnswer(ctx, owner, consumedId, consumer, {
            wait: !chain,
            adopted,
            signal: request.mcpReq.signal,
          });
      if (kept || via.continued) {
        if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
        if (!kept) return toolError('approval_invalid', 'The agent already used this approval');
        trace?.setOutcome(kept.ready ? 'success' : 'approval_required');
        await ctx.audit.record(principal, {
          action: 'gateway.approval.collect',
          outcome: kept.ready ? 'success' : 'approval_required',
          target: consumedId,
          detail: { ...channel, ...detail, argsDigest: digest, approvalId: consumedId },
        });
        return kept.upstream ? upstreamAnswer(kept.result) : kept.result;
      }
    }
    // The agent sent the approved call itself, under its key: the first answer is what the repeat is for.
    if (!consumed.ok && consumed.reason === 'not_approved' && keyed && !via.continued) {
      const answered = (await repeated(keyed)) ?? (await startingNow(consumedId));
      if (answered) {
        await releaseLimits?.();
        if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
        return answered;
      }
    }
    // The approval was found, not named, and something else used it first: this is a call of its own.
    if (!consumed.ok && adopted) {
      if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
      return governedInvoke(ctx, principal, input, request, { ...via, newCall: true, limitConsumed: true }, trace, ids);
    }
    await auditConsume(
      approvalId,
      consumed.ok ? undefined : consumed.reason,
      consumed.ok || consumed.reason !== 'not_found',
    );
    if (!consumed.ok) {
      await releaseLimits?.();
      if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
      return toolError(
        'approval_invalid',
        `The approval cannot be used (${consumed.reason})`,
        'Repeat the exact approved call, or call without approvalId to request a new approval. ' +
          'An approval is used up when the call starts, even if the upstream then fails.',
      );
    }
  } else if (decision.effect === 'approval_required') {
    // A service principal's tenant is its own client ID, which no person signs in as, so nobody
    // could decide its approval. Refuse at once instead of leaving a request no one can answer.
    if (via.unattended) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'approval_unavailable' } });
      return toolError(
        'approval_unavailable',
        `This call needs human approval (${decision.reason}), which nobody can give while a run works`,
      );
    }
    if (principal.kind === 'service') {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'approval_unavailable' } });
      return toolError(
        'approval_unavailable',
        `This call needs human approval (${decision.reason}), which a service principal cannot obtain`,
        approvalUnavailableHint(ctx, principal, decision.reason),
      );
    }
    // Holding the call would store its arguments, which may be database values. A database call's
    // own approval keeps only their digest.
    if (tainted && (!database || databaseWrite)) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'approval_unavailable' } });
      return toolError(
        'approval_unavailable',
        `This call needs human approval (${decision.reason}), and it is not held: this run read a database, so its arguments may hold database values`,
        `Make this one call with mcp_call_tool (server "${input.server}", tool "${input.tool}"); it then asks for approval.`,
      );
    }
    // A repeat of a call that already waits adds no request.
    const full = same.some((open) => open.status === 'pending')
      ? null
      : await pendingApprovalsFull(ctx.db, approvalOwner, principal.clientId, ctx.now());
    if (full) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'limit_reached' } });
      return toolError(
        'limit_reached',
        full,
        'Ask a human to decide or let pending approvals expire, then repeat the call.',
      );
    }
    // The connection's own stored credential values are hidden from the page too, as from recorded
    // audit payloads; when the credential cannot be read the page shows only the digest.
    let argsSealed: string | undefined;
    let callSealed: string | undefined;
    // A person approving a write must see what it writes, so its arguments are sealed for the page
    // (never the call itself: the caller repeats it). A read's approval keeps only their digest.
    if (!database || databaseWrite)
      try {
        // A REST call hides the credential it would send (the environment's own, when it has one).
        const credential = restCall ? restCall.credential : await ctx.connections.peekCredential(owner, connection.id);
        const secrets = credential ? credentialSecrets(credential) : [];
        argsSealed = await sealApprovalArguments(ctx, approvalOwner, bound, boundDigest, secrets);
        // The gateway sends the call itself once approved (ADR 0053), but only one the person can read
        // on the page, and never one an upstream's view asked for.
        if (argsSealed !== undefined && !shared && via.view === undefined && !database) {
          // Without a key the gateway added: the call is given the same one again when it runs.
          callSealed = await sealHeldCall(ctx, principal, { ...input, arguments: callerArguments });
        }
      } catch {
        argsSealed = undefined;
        callSealed = undefined;
      }
    if (databaseWrite && argsSealed === undefined) {
      await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'approval_unavailable' } });
      return toolError(
        'approval_unavailable',
        'This write needs human approval, and its values are too large to show to the approver',
        'Write fewer or shorter values.',
      );
    }
    const sealedArgs = argsSealed;
    const sealedCall = callSealed;
    // Another call took the key since it was looked up: say so before a person is asked.
    if (keyed && !(await holdKey(ctx.db, keyed, ctx.now()))) {
      const answered = await repeated(keyed);
      if (answered) return answered;
    }
    const { id: requested, runsWhenApproved } = await traceStep(trace, 'approval request', () =>
      ctx.approvals.request({
        ...tuple,
        owner: approvalOwner,
        requesterClientId: principal.clientId,
        ...(sealedArgs === undefined ? {} : { argsSealed: sealedArgs }),
        ...(sealedCall === undefined ? {} : { callSealed: sealedCall }),
        ...(via.workflowStep === undefined ? {} : { callScope: via.workflowStep }),
        // A workspace sets its own lifetime (ADR 0039).
        ...(shared ? {} : { ttlMs: HELD_CALL_TTL_MS }),
      }),
    );
    if (shared) await capWorkspaceApproval(ctx, approvalOwner, requested, shared.access.workspace.maxApprovalTtlMs);
    trace?.setOutcome('approval_required');
    // A held shared call is decided by a workspace approver, never on the caller's approval page.
    const inBand = !shared && clientSupportsUrlElicitation(request);
    await audit({
      outcome: 'approval_required',
      target,
      detail: {
        ...detail,
        reason: decision.reason,
        approvalId: requested,
        argsDigest: digest,
        ...(inBand ? { inBand: true } : {}),
      },
    });
    // The notice before an older account switches to the automatic preset: only with a call the risk
    // default held, and only on an answer the caller itself reads, not one nested in a chain or given
    // to an upstream view.
    const notice =
      ownCall && !chain && via.view === undefined && decision.reason.startsWith('risk_')
        ? await switchNotice(ctx, principal, choice)
        : null;
    if (inBand) {
      const stored = await ctx.approvals.get(owner, requested);
      return approvalInputRequired(
        ctx,
        owner,
        {
          v: 1,
          approvalId: requested,
          ...tuple,
          principal: await callerDigest(principal),
          // It outlives the request: after the decision it is what the kept answer is asked for with.
          exp: (stored?.expiresAt ?? ctx.now()) + APPROVED_USE_MS + KEPT_RESULT_MS,
        },
        false,
        notice,
      );
    }
    if (shared) {
      return jsonResult({
        status: 'approval_required',
        approvalId: requested,
        reason: decision.reason,
        workspace: shared.access.workspace.slug,
        server: shared.name,
        tool: tool.name,
        message:
          `An approver of workspace "${shared.access.workspace.slug}" other than you must approve this exact call; ` +
          'then repeat it with mcp_call_tool using this server, tool, the same arguments and approvalId.',
      });
    }
    return jsonResult({
      status: 'approval_required',
      approvalId: requested,
      approvalUrl: approvalPageUrl(ctx, requested),
      reason: decision.reason,
      ...(notice === null ? {} : { notice }),
      ...(via.alias === undefined
        ? {
            message: runsWhenApproved
              ? 'A human must approve this exact call at approvalUrl. The gateway then runs it once by itself; ' +
                'repeat it with approvalId to get the answer. The request stays open for 24 hours.'
              : 'A human must approve this exact call at approvalUrl; then repeat it with approvalId.',
          }
        : {
            // A host cannot add approvalId to a direct tool's own arguments, so the retry goes
            // through mcp_call_tool, which consumes the same approval for the same exact call.
            server: connection.name,
            tool: tool.name,
            message:
              (runsWhenApproved
                ? 'A human must approve this exact call at approvalUrl. The gateway then runs it once by itself; to ' +
                  'get the answer, '
                : 'A human must approve this exact call at approvalUrl; then ') +
              'repeat it with mcp_call_tool using this server, tool, the same arguments and approvalId.',
          }),
    });
  }
  // The opt-in response cache (ADR 0032): only an `allow`ed call with validated arguments, no
  // approval and no view handle may be answered from it or stored, and only under a reviewed rule.
  let cachePlan: CachePlan | null = null;
  if (
    !database &&
    !tainted &&
    ctx.config.gatewayResponseCacheEnabled &&
    !via.unattended &&
    !via.byPerson &&
    !shared &&
    decision.effect === 'allow' &&
    approvalId === undefined &&
    typeof rawState !== 'string' &&
    via.view === undefined
  ) {
    cachePlan = await planCache(ctx, {
      principal,
      profile: lookup.profile,
      connection,
      tool,
      argsDigest: digest,
      fresh: input.fresh === true,
    });
    const hit = cachePlan ? await readCache(ctx, cachePlan) : null;
    if (hit) {
      trace?.setOutcome('success');
      // A hit is audited as its own action, never as an upstream invoke: ids, fingerprint, digest.
      await ctx.audit.record(principal, {
        action: 'gateway.tool.cache_hit',
        outcome: 'success',
        target,
        payload: { arguments: input.arguments },
        detail: {
          ...channel,
          ...detail,
          reason: decision.reason,
          argsDigest: digest,
          ageSeconds: hit.ageSeconds,
          expiresAt: hit.expiresAt,
        },
      });
      return upstreamAnswer(hit.result);
    }
  }
  // An approval was used up (and maybe waited for, up to the in-band wait): a manager's edit, a
  // destination change or a credential rotation may have committed since `prepare`. Immediately
  // before sending, the operation, environment and credential are read again and the request is
  // rebuilt from them; unless they still give the fingerprint the approval and the policy decision
  // were bound to, and the same credential, nothing is sent.
  if (restCall && approvalId !== undefined) {
    const checked = restCall;
    const fresh = await traceStep(trace, 'rest recheck', () =>
      (restAdapter ?? cloudRestAdapter(ctx)).prepare({
        owner: definitionOwner,
        principal,
        connection,
        tool,
        arguments: input.arguments,
        controls,
        share: shareScope,
        argsDigest: digest,
        noArtifacts: via.unattended !== undefined || tainted,
      }),
    );
    const changed = !fresh.ok
      ? fresh.code
      : fresh.call.fingerprint !== tuple.fingerprint || fresh.call.environment.id !== checked.environment.id
        ? 'definition_changed'
        : !sameCredential(fresh.call.credential, checked.credential)
          ? 'credential_changed'
          : undefined;
    if (changed !== undefined || !fresh.ok) {
      await releaseLimits?.();
      if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
      await audit({
        outcome: 'denied',
        target,
        detail: { ...detail, reason: 'stale_reference', change: changed ?? 'unknown', approvalId, argsDigest: digest },
      });
      return toolError(
        'approval_invalid',
        'The operation, its environment or its credential changed after this call was approved, so nothing was sent and the approval is used up',
        'Inspect the tool again with mcp_get_tool, then repeat the call without approvalId to request a new approval.',
      );
    }
    restCall = fresh.call;
  }
  // The request as the payload history keeps it: arguments and controls named apart, so a replay
  // never reads an argument as a control (ADR 0036).
  const replayable = {
    arguments: callerArguments,
    ...(controls ? { controls } : {}),
    ...(input.arguments === callerArguments ? {} : { upstreamKey: true }),
  };
  // Resolving policy, the environment and the request can itself outlast a Swarm grant.
  if (via.unattended?.grantExpiresAt !== undefined && ctx.now() >= via.unattended.grantExpiresAt) {
    await releaseLimits?.();
    return refuseDispatch('grant_expired');
  }
  // The key is taken last, so a call refused before it leaves the key free.
  const claimedAt = ctx.now();
  if (keyed) {
    let claimed: boolean | undefined;
    try {
      claimed = await claimKey(ctx.db, keyed, claimedAt);
    } catch (error) {
      logFailure('gateway.tool', 'call_key_not_claimed', error, { invocationId, connectionId: connection.id });
    }
    if (!claimed) {
      await releaseLimits?.();
      if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
      if (claimed === false) return (await repeated(keyed)) ?? KEY_RUNNING();
      trace?.setOutcome('error');
      await audit({ outcome: 'error', target, detail: { ...detail, code: 'call_key_unavailable' } });
      return toolError(
        'unavailable',
        'The gateway could not record the idempotencyKey of this call, so the call was not sent',
        approvalId === undefined
          ? 'Repeat the call shortly with the same idempotencyKey; nothing was sent upstream.'
          : 'Nothing was sent upstream, but the approval is used up: repeat the call without approvalId to request a new one.',
        { retryable: approvalId === undefined },
      );
    }
  }
  let ending: Ending = 'unknown';
  const startedAt = Date.now();
  /** The entry of the database log this call opened, until its outcome is written. */
  let logId: string | undefined;
  let sentAt = 0;
  // Set once the upstream answered the `tools/call` request itself (a redirect is not an answer):
  // from then on it may have run the tool, whatever ends the call (a refused resume included). A
  // call that broke in transit is covered by `isOutcomeUnknown` instead.
  let callAnswered = false;
  const budget = requestBudget(CALL_MAX_REQUESTS, {
    maxRedirects: CALL_MAX_REDIRECTS,
    reseal: true,
    ...(via.detached ? { maxResumes: BACKGROUND_CALL_MAX_RESUMES, sharedResumes: via.sharedResumes } : {}),
    onAnswer: (init) => {
      if (isToolCallRequest(init?.body)) callAnswered = true;
    },
  });
  const era = eraTracking(budget);
  let upstream: UpstreamTarget | undefined;
  // The credential the call sent, whichever adapter sent it: scrubbed from cached results and
  // recorded when the upstream rejects it.
  let used: UpstreamCredential | undefined;
  let listChanged = false;
  const metrics: SendMetrics = { bytes: 0, pages: 0 };
  const span = startUpstreamSpan(trace, {
    operation: 'call_tool',
    connectionId: connection.id,
    toolName: tool.name,
    ...(connection.kind === 'rest' ? { protocol: 'rest' as const } : {}),
  });
  // A stop can commit during policy checks, an MCP handshake or REST authorization. Check each
  // outbound request of a reserved Swarm call, including later pages, before charging the HTTP budget.
  let dispatchDenied: DispatchDenial | undefined;
  const checkDispatch = async (run: NonNullable<InvokeVia['unattended']>) => {
    const denial = await dispatchDenial(run);
    dispatchDenied ??= denial;
    if (dispatchDenied) throw new Error(dispatchDenied);
  };
  const duringRun = (send: UpstreamTarget['fetch']): UpstreamTarget['fetch'] => {
    const run = via.unattended;
    if (!run) return send;
    return async (url, init) => {
      await checkDispatch(run);
      return send(url, init);
    };
  };
  try {
    const progressToken = database ? undefined : request.mcpReq._meta?.progressToken;
    let result: CallToolResult;
    if (restCall) {
      used = restCall.credential;
      // The tracing contract (ADR 0033): the span carries the runtime only; the agent and session
      // ids stay in the owner's audit detail, never in exported telemetry.
      span.span?.setAttribute('gateway.execution.runtime', restCall.device ? 'device' : 'cloud');
      result = await (restAdapter ?? cloudRestAdapter(ctx)).send(restCall, {
        signal: request.mcpReq.signal,
        instrument: (inner, role) => duringRun(span.instrumentFetch(budget.wrap(inner), role)),
        trace: execution as ExecutionTrace,
        metrics,
      });
    } else {
      // Reading an MCP credential can itself renew an OAuth grant.
      if (via.unattended) await checkDispatch(via.unattended);
      upstream = await targetFor(ctx, connection, budget, principal, { trace, parent: span.span }, timeoutMs);
      const grant = upstream.credential;
      used = grant;
      const send = duringRun(span.instrumentFetch(upstream.fetch));
      let sent = false;
      const guardedSend: UpstreamTarget['fetch'] = async (url, init) => {
        if (!isToolCallRequest(init?.body)) return send(url, init);
        if (sent) throw new Error('A database operation cannot be replayed');
        sent = true;
        const revision = await traceStep(trace, 'database authorize', () =>
          databaseDispatch(ctx, principal, tool, approvalId !== undefined, grant, { ...channel, ...detail }, automatic),
        );
        const headers = new Headers(init?.headers);
        headers.set('X-AgentKit-Database-Revision', revision);
        const logged = await recordDatabaseCall(ctx, {
          owner: definitionOwner,
          connectionId: connection.id,
          tool: tool.name,
          client: principal.clientId,
          args: input.arguments,
        });
        sentAt = ctx.now();
        logId = logged;
        return traceStep(trace, 'database execute', () => send(url, { ...init, headers }));
      };
      result = await callTool(
        { ...upstream, fetch: database ? guardedSend : send },
        { name: tool.name, arguments: input.arguments },
        {
          signal: request.mcpReq.signal,
          timeoutMs,
          maxResultBytes: ctx.config.upstreamMaxResultBytes,
          // The allowance never refills, so a refused resume would leave the call waiting out its deadline.
          resumeFailureIsFinal: (error) => budget.caused(error),
          ...era.options,
          // Also an unsure one: a call ended early fails closed (a read can be retried), while a call
          // left waiting holds the agent for the whole deadline. Only a refused resume that certainly
          // reconnects the standalone stream, which the call never reads, lets the call go on.
          resumeFailureScope: 'possible-own',
          onToolListChanged: () => {
            listChanged = true;
          },
          ...(progressToken === undefined
            ? {}
            : {
                onProgress: (progress) => {
                  // Best effort: a caller that can no longer receive notifications still gets the result.
                  request.mcpReq
                    .notify({ method: 'notifications/progress', params: { progressToken, ...progress } })
                    .catch(() => undefined);
                },
              }),
        },
      );
    }
    via.unattended?.secrets.push(...sentSecrets(used, restCall?.secrets));
    // Read from the answer as the runner gave it, before a projection narrows it.
    const databaseFacts = database ? databaseOutcome(result) : {};
    if (logId !== undefined) {
      const { rowsReturned, rowsChanged, code } = databaseFacts;
      // The database has answered: a failure to record it must not turn a done write into an
      // error that the agent would send again.
      await finishDatabaseCall(ctx, definitionOwner, logId, {
        outcome: result.isError ? String(code ?? 'error') : 'success',
        rows: (rowsChanged ?? rowsReturned) as number | undefined,
        durationMs: Math.max(0, ctx.now() - sentAt),
      }).catch(() => undefined);
      logId = undefined;
      if (saveAs !== undefined && !result.isError) {
        const kept = await saveQuery(ctx, definitionOwner, connection.id, {
          name: saveAs,
          tool: tool.name,
          args: input.arguments,
        }).catch(() => false);
        const note = kept
          ? `Saved as "${saveAs}".`
          : 'Not saved: the name belongs to the other statement tool, or this connection has too many saved queries.';
        result = { ...result, content: [...result.content, { type: 'text', text: note }] };
      }
    }
    if (database) {
      result = {
        ...result,
        _meta: { ...result._meta, invocationId, ...(callTraceId ? { traceId: callTraceId } : {}) },
      };
    }
    // Settled before the bookkeeping below, which may fail. An error the caller may try again under
    // the same key is not kept: the upstream refused the request, or it takes the key itself.
    const status = restCall ? resultStatus(result) : undefined;
    const refusedByUpstream = status !== undefined && status >= 400 && status < 500;
    ending =
      result.isError && (upstreamKey || refusedByUpstream || isUnsent(result))
        ? 'not_applied'
        : { kept: ctx.config.gatewayResponseCacheEnabled ? withoutCacheMeta(result) : result, upstream: true };
    span.end(result.isError ? 'tool_error' : 'success');
    trace?.setOutcome(result.isError ? 'tool_error' : 'success');
    // The upstream accepted the credential (a tool-level error is still an authenticated
    // answer), so a connection marked rejected earlier works again, if it still holds it.
    if (restCall) {
      // A member's own credential says nothing about the owner's connection health (ADR 0039).
      // A device answer says nothing about a credential the gateway holds (ADR 0041).
      if (restCall.credentialSource !== 'member' && !restCall.device) {
        await restoreRestHealth(ctx, connection, restCall);
      }
    } else if (connection.status === 'auth_required' && used) {
      await ctx.connections.restoreConnected(owner, connection.id, used);
    }
    const durationMs = Date.now() - startedAt;
    const slow = !restCall && durationMs >= SLOW_CALL_MS;
    await noteUse(ctx, definitionOwner, connection.id, tool.name, { listChanged, slow }, invocationId);
    const cached = cachePlan
      ? await storeCache(ctx, cachePlan, result, durationMs, used ? credentialSecrets(used) : [])
      : null;
    if (history && restCall) {
      history.base.bytes = metrics.bytes;
      history.base.pages = metrics.pages;
      const status = resultStatus(result);
      if (status !== undefined) history.status = status;
      // A member's call keeps no payload in the owner's history: its arguments are the member's.
      if (!shared && !via.unattended && !tainted)
        history.payload = { request: replayable, response: resultPayload(result) };
      history.secrets = restCall.secrets;
    }
    await audit({
      outcome: result.isError ? 'error' : 'success',
      target,
      detail: {
        ...detail,
        reason: decision.reason,
        durationMs,
        upstreamRequests: budget.used(),
        upstreamError: !!result.isError,
        ...databaseFacts,
        ...(cached ? { cache: cached.outcome } : {}),
      },
    });
    // While the cache is on, only the gateway may say a result came from its cache.
    return upstreamAnswer(
      cached?.result ?? (ctx.config.gatewayResponseCacheEnabled ? withoutCacheMeta(result) : result),
    );
  } catch (error) {
    via.unattended?.secrets.push(...sentSecrets(used, restCall?.secrets));
    if (logId !== undefined) {
      await finishDatabaseCall(ctx, definitionOwner, logId, {
        outcome: 'no_answer',
        durationMs: Math.max(0, ctx.now() - sentAt),
      }).catch(() => undefined);
      logId = undefined;
    }
    if (dispatchDenied) {
      span.end('policy_denied');
      return refuseDispatch(dispatchDenied);
    }
    // A refused request was never sent, so the upstream did not fail and nothing is recorded on it.
    const refused = budget.caused(error);
    const budgetFailure = callAnswered ? CALL_BUDGET_EXCEEDED_AFTER_ANSWER : CALL_BUDGET_EXCEEDED;
    const failure = refused ? budgetFailure : describeFailure(error);
    span.end(failure.code);
    // A REST call in a non-active environment records its refusal on that environment only (the
    // adapter did): the connection's status speaks for its active environment.
    const environmentScoped =
      restCall !== undefined && (!restCall.environment.active || restCall.credentialSource === 'member');
    if (failure.code === 'auth_required' && !environmentScoped) await recordFailure(ctx, connection, failure, used);
    // The next call of a tool that ran out of time gets the time it needs.
    const slow = !restCall && Date.now() - startedAt >= SLOW_CALL_MS;
    if (slow) await noteSlow(ctx, definitionOwner, connection.id, tool.name, invocationId);
    if (listChanged) await noteUse(ctx, definitionOwner, connection.id, null, { listChanged }, invocationId);
    // Once the upstream answered the call, a refusal of a later request (the client resuming a
    // broken response stream) leaves the outcome as open as a broken connection does. A call
    // refused while it was still being redirected never reached a handler, so nothing ran.
    const unknown = refused ? callAnswered : isOutcomeUnknown(error);
    // The key is free again only when the upstream certainly did nothing; an error of the gateway's own
    // says nothing of that, and bookkeeping that failed after the answer arrived does not undo it.
    // A JSON-RPC error answer may come from a tool that failed halfway, so it stays the key's answer.
    const answeredError = error instanceof UpstreamError && error.code === 'tool_error' && !upstreamKey;
    if (ending === 'unknown' && answeredError) {
      ending = { kept: toolError(failure.code, failure.message, KEPT_ERROR_HINT), upstream: false };
    } else if (ending === 'unknown' && !unknown && (refused || error instanceof UpstreamError)) {
      ending = 'not_applied';
    }
    trace?.setOutcome(unknown ? 'outcome_unknown' : 'error');
    // A shared call that certainly left nothing upstream is not charged to the share's limits
    // (ADR 0039): the SSRF guard refused the destination at send time, the grant's renewal was busy,
    // or the request budget refused the request, all before any page was read.
    if (
      releaseLimits &&
      !unknown &&
      metrics.pages === 0 &&
      (refused || isRenewalBusy(failure) || failure.code === 'blocked_destination')
    ) {
      await releaseLimits();
    }
    if (history && restCall) {
      history.base.bytes = metrics.bytes;
      history.base.pages = metrics.pages;
      const status = (error as { status?: unknown }).status;
      if (typeof status === 'number') history.status = status;
      if (!shared && !via.unattended && !tainted) {
        history.payload = { request: replayable, response: { error: { code: failure.code } } };
      }
      history.secrets = restCall.secrets;
    }
    await audit({
      outcome: 'error',
      target,
      detail: {
        ...detail,
        code: failure.code,
        durationMs: Date.now() - startedAt,
        upstreamRequests: budget.used(),
        ...(unknown ? { outcomeUnknown: true } : {}),
      },
    });
    if (isRenewalBusy(failure)) {
      return toolError(failure.code, failure.message, 'Repeat the call in a few seconds; nothing was sent upstream.', {
        retryable: true,
        retryAfterSeconds: RENEWAL_BUSY_RETRY_AFTER_S,
      });
    }
    if (unknown) {
      return unknownOutcome(
        failure,
        tool.risk === 'read',
        keyed,
        detachable && slow && ctx.callBackground !== undefined,
      );
    }
    return keyed && answeredError
      ? toolError(failure.code, failure.message, KEPT_ERROR_HINT)
      : toolError(failure.code, failure.message);
  } finally {
    if (keyed) await settleKey(ctx, keyed, claimedAt, ending);
    await era.store(ctx, connection);
    if (writesCache) await endCacheWrite(ctx, definitionOwner, connection.id);
  }
}

/**
 * Shorten a workspace approval to the workspace's current approval lifetime, counted from its
 * request (ADR 0039). One conditional update; a lifetime raised later never extends an approval.
 */
async function capWorkspaceApproval(
  ctx: GatewayContext,
  approvalOwner: string,
  approvalId: string,
  ttlMs: number | null,
): Promise<void> {
  if (ttlMs === null) return;
  await ctx.db
    .prepare(
      'UPDATE approvals SET expires_at = created_at + ? WHERE id = ? AND owner = ? AND expires_at > created_at + ?',
    )
    .bind(ttlMs, approvalId, approvalOwner, ttlMs)
    .run();
}

const sentSecrets = (credential: UpstreamCredential | undefined, rest: readonly string[] | undefined) => [
  ...(credential ? credentialSecrets(credential) : []),
  ...(rest ?? []),
];

/** Whether two credentials are the same: type and every header name and value. */
function sameCredential(a: UpstreamCredential, b: UpstreamCredential): boolean {
  const flat = (credential: UpstreamCredential) =>
    JSON.stringify([credential.type, Object.entries(credential.headers ?? {}).sort(([x], [y]) => (x < y ? -1 : 1))]);
  return flat(a) === flat(b);
}

/** The MCP session id the client sent with the call, if any; null for a stateless call. */
function sessionOf(request: ServerContext): string | null {
  const id = (request as { sessionId?: unknown }).sessionId;
  return typeof id === 'string' && /^[\x21-\x7e]{1,128}$/.test(id) ? id : null;
}

/** The failure of a call the upstream answered before the budget refused a later request. */
const CALL_BUDGET_EXCEEDED_AFTER_ANSWER = {
  code: CALL_BUDGET_EXCEEDED.code,
  message: `The upstream needed more HTTP requests than one call allows (${CALL_MAX_REQUESTS} requests, each following at most ${CALL_MAX_REDIRECTS} redirects) after it answered the tool call, so its result was not received`,
};

/** Whether a request body is a JSON-RPC `tools/call` request (alone or in a batch). */
function isToolCallRequest(body: BodyInit | null | undefined): boolean {
  if (typeof body !== 'string' || !body.includes('tools/call')) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    return messages.some(
      (message) => typeof message === 'object' && message !== null && Reflect.get(message, 'method') === 'tools/call',
    );
  } catch {
    return false;
  }
}

/**
 * The answer to a call the upstream may have run although no result came back. The gateway never
 * repeats a tool call itself. Only a call to a `read` tool, or one whose upstream was given an
 * idempotency key, is marked retryable: repeating another write could apply it twice, so the caller is
 * told to check its effect first (and an approved call needs
 * a new approval, since approvals are single use).
 */
function unknownOutcome(
  failure: { code: string; message: string },
  isRead: boolean,
  keyed: KeyedCall | undefined,
  /** Whether the tool's next call goes to the background, because this one ran out of time. */
  longerNext: boolean,
): CallToolResult {
  const safeToRepeat = isRead || keyed?.upstreamKey === true;
  const hint = isRead
    ? 'The upstream may or may not have run this read-only tool; repeating the call is safe.'
    : keyed
      ? `The upstream may have run this call. ${keyed.upstreamKey ? UPSTREAM_KEY_HINT : NO_UPSTREAM_KEY_HINT}`
      : 'The upstream may have run this call. Check whether its effect happened before repeating it.';
  return toolError(
    failure.code,
    failure.message,
    longerNext ? `${hint} Its next call may take up to ${BACKGROUND_CALL_TIMEOUT_MS / 60_000} minutes.` : hint,
    { outcome: 'unknown', retryable: safeToRepeat },
  );
}

/**
 * Bookkeeping after the upstream answered: count the use (`toolName`) of the tool,
 * and mark the catalog stale when the upstream said its tool list changed. Best effort: a failed
 * write is logged as a `log/v1` line with the invocation id and never changes the call's result.
 */
async function noteUse(
  ctx: GatewayContext,
  owner: string,
  connectionId: string,
  toolName: string | null,
  { listChanged, slow = false }: { listChanged: boolean; slow?: boolean },
  invocationId: string,
): Promise<void> {
  try {
    if (toolName !== null) await ctx.catalog.recordUse(owner, connectionId, toolName, slow);
    if (listChanged) await markCatalogStale(ctx.db, owner, connectionId, ctx.now());
  } catch (error) {
    logFailure('gateway.tool', 'call_bookkeeping_failed', error, { invocationId, connectionId });
  }
}

/** Remember that the tool ran out of time. Best effort, like {@link noteUse}. */
async function noteSlow(ctx: GatewayContext, owner: string, connectionId: string, tool: string, invocationId: string) {
  try {
    await ctx.catalog.recordSlow(owner, connectionId, tool);
  } catch (error) {
    logFailure('gateway.tool', 'call_bookkeeping_failed', error, { invocationId, connectionId });
  }
}

/** The caller's stored permission choice and whether their owner's stop holds, from their one shared row. */
function standingOf(row: ChoiceAndStop | undefined): { choice: PermissionChoice | null; stopped: boolean } {
  const mode = row?.mode ?? null;
  return {
    choice: mode === null ? null : { mode, automatic_at: row?.automatic_at ?? null },
    stopped: (row?.stopped_at ?? null) !== null,
  };
}
