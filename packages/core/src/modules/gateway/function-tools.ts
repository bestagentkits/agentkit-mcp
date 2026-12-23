import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { FUNCTION_LIMITS, FunctionCreateBody, FunctionVersionBody } from '../../functions/model.js';
import { createFunctionStore, type VersionPin } from '../../functions/store.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { dispatchManagement, managementResult } from './api-vault-manage-tools.js';
import { openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { CONTINUATION_TTL_MS, MAX_CONTINUATION_CHARS } from './function-continuation.js';
import { type CallReport, functionRuntimeOf, runFunction } from './function-runner.js';
import { DryStubBody } from './function-schemas.js';
import {
  functionsNeedNoReview,
  functionView,
  rollbackTo,
  saveVersion,
  versionView,
  withdrawOnly,
} from './function-service.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { refuseStopped } from './owner-stop.js';
import { auditRateLimited, consumeToolCall, rateLimitMessage, releaseToolCall } from './rate-limit.js';

/**
 * The MCP surface of reusable functions (ADR 0043), registered only with `GATEWAY_FUNCTIONS_ENABLED`:
 *
 * - `mcp_list_functions` and `mcp_describe_function` (`mcp:discover`): names, typed interfaces
 *   (input and output schemas and a TypeScript signature), the tools each may call, and the source;
 * - `mcp_call_function` (`mcp:invoke`): run the latest approved version, a pinned major or an exact
 *   version, each nested call through the governed call path;
 * - `mcp_propose_function` (`mcp:invoke`): an agent saves a new function or version. In Automatic
 *   mode with Code Mode on it can run at once (ADR 0055); otherwise it is stored `proposed`, cannot run, and waits for a
 *   person to approve it from another client;
 * - `mcp_rollback_function` (`mcp:invoke`): in Automatic mode, go back to an earlier approved version;
 * - `api_functions` (`mcp:manage`): the management routes in process (list, read, versions, diff,
 *   save, restore, rollback, delete, test), behind the management gate, so a token that can also
 *   invoke is refused every change exactly as over HTTP. No MCP tool approves a version.
 */

const CONTINUATION_TTL_MINUTES = CONTINUATION_TTL_MS / 60_000;

const Pin = {
  version: z.number().int().min(1).optional().describe('Run exactly this approved version'),
  major: z.number().int().min(1).optional().describe('Run the latest approved version of this major'),
};

const CallInput = z
  .object({
    name: z.string().min(1).max(64).describe('Function name from mcp_list_functions'),
    ...Pin,
    input: z.record(z.string(), z.unknown()).default({}).describe('Input matching the function input schema'),
    approvals: z
      .array(z.string().max(64))
      .max(FUNCTION_LIMITS.maxCallApprovals)
      .optional()
      .describe('Approval ids from an earlier approval_required answer, once a person approved them'),
    continuation: z
      .string()
      .max(MAX_CONTINUATION_CHARS)
      .optional()
      .describe(
        'The continuation of that approval_required answer: calls that already completed are answered from it instead of being sent again',
      ),
  })
  .strict();

const DescribeInput = z.object({ name: z.string().min(1).max(64), ...Pin }).strict();

const ListInput = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

const ProposeInput = FunctionCreateBody.safeExtend({
  breaking: FunctionVersionBody.shape.breaking,
  dryRun: z.boolean().optional().describe('Check everything and answer what would be proposed, writing nothing'),
}).strict();

const RollbackInput = z
  .object({
    name: z.string().min(1).max(64),
    version: z.number().int().min(1).optional().describe('Approved version to go back to; the previous one by default'),
    dryRun: z.boolean().optional().describe('Answer which versions would be withdrawn, changing nothing'),
  })
  .strict();

const ManageInput = z
  .object({
    action: z.enum([
      'list',
      'get',
      'versions',
      'version',
      'diff',
      'create',
      'save',
      'restore',
      'rollback',
      'delete',
      'test',
    ]),
    function: z.string().min(1).max(64).optional().describe('Function id or name (all but list and create)'),
    version: z.number().int().min(1).optional().describe('Version (version, restore, rollback, test)'),
    from: z.number().int().min(1).optional().describe('Earlier version (diff)'),
    to: z.number().int().min(1).optional().describe('Later version (diff)'),
    definition: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'create: {name, description, language, source, inputSchema, outputSchema, tools, ...}; save: the same without name, plus breaking',
      ),
    input: z.record(z.string(), z.unknown()).optional().describe('Test input (test)'),
    stubs: z.array(DryStubBody).max(FUNCTION_LIMITS.maxToolCalls).optional().describe('Test answers (test)'),
    breaking: z.boolean().optional().describe('Start a new major when a restore is not compatible (restore)'),
    dryRun: z.boolean().optional().describe('Check everything and answer the effects of the change, writing nothing'),
    fields: z.array(z.string().max(64)).max(32).optional().describe('Answer only these top-level fields of each item'),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

const MANAGE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/** The version a call or a description picks: exact, latest of a major, or the latest approved. */
function pinOf(input: { version?: number | undefined; major?: number | undefined }): VersionPin {
  if (input.version !== undefined) return { version: input.version };
  if (input.major !== undefined) return { major: input.major };
  return {};
}

const notFound = () =>
  toolError('function_not_found', 'No function with that name', 'List your functions with mcp_list_functions.', {
    retryable: false,
  });

const noVersion = (pinned: boolean) =>
  toolError(
    'version_not_found',
    pinned ? 'No approved version matches that pin' : 'The function has no approved version yet',
    pinned
      ? 'Describe the function with mcp_describe_function and pin an approved version or major.'
      : 'A person approves the waiting version, or in Automatic mode save one that runs at once with mcp_propose_function.',
    { retryable: false },
  );

/** A failed call's tool error: the envelope, with the function, version and nested calls in `details`. */
function failure(
  code: string,
  message: string,
  remediation: string | undefined,
  details: Record<string, unknown>,
): CallToolResult {
  const body = {
    // Only a busy sandbox is worth repeating as is: nothing ran.
    error: { code, message, retryable: code === 'runtime_busy', ...(remediation ? { remediation } : {}), details },
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

export function registerFunctionTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!principal) return;
  const owner = principal.subject;

  if (hasScope(principal, SCOPES.mcpDiscover)) {
    server.registerTool(
      'mcp_list_functions',
      {
        title: 'List reusable functions',
        description:
          'List your reusable functions: name, the current (latest approved) version, its typed interface and TypeScript signature. ' +
          'Call one with mcp_call_function; read its source and declared tools with mcp_describe_function.',
        inputSchema: ListInput,
        annotations: DISCOVERY_ANNOTATIONS,
      },
      (input) =>
        guarded(async () => {
          const ctx = await load();
          const page = { limit: input.limit ?? 50, offset: input.offset ?? 0 };
          const listed = await createFunctionStore(ctx.db, ctx.now).list(owner, page);
          const next = page.offset + listed.items.length;
          return jsonResult({
            items: listed.items.map(({ fn, current }) => {
              const view = functionView(fn, current);
              return {
                name: view.name,
                latestVersion: view.latestVersion,
                callable: current !== null,
                current: view.current,
              };
            }),
            total: listed.total,
            nextOffset: next < listed.total ? next : null,
          });
        }),
    );

    server.registerTool(
      'mcp_describe_function',
      {
        title: 'Describe a reusable function',
        description:
          'One approved version of a function (the latest by default, or a pinned version or major): its input and output schemas, TypeScript signature, the tools it may call, its limits and source.',
        inputSchema: DescribeInput,
        annotations: DISCOVERY_ANNOTATIONS,
      },
      (input) =>
        guarded(async () => {
          const ctx = await load();
          const found = await createFunctionStore(ctx.db, ctx.now).callable(owner, input.name, pinOf(input));
          if (!found) return notFound();
          if (!found.version) return noVersion(input.version !== undefined || input.major !== undefined);
          return jsonResult({ name: found.fn.name, ...versionView(found.fn.name, found.version, true) });
        }),
    );
  }

  if (hasScope(principal, SCOPES.mcpInvoke)) {
    server.registerTool(
      'mcp_call_function',
      {
        title: 'Call a reusable function',
        description:
          'Run one of your functions: {name, input}, optionally pinned with version or major (by default the latest approved version). ' +
          'Its output matches the function output schema. Each tool call it makes is a governed call with the same policy, approvals and audit as calling the tool yourself. ' +
          'If status is "approval_required", ask a human to approve each approvalUrl, then call again with the same input, approvals: [ids] and its continuation; the calls that completed before the hold are then not sent again.',
        inputSchema: CallInput,
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      (input, request) => guarded(async () => callFunction(await load(), principal, request, input)),
    );

    server.registerTool(
      'mcp_propose_function',
      {
        title: 'Save a reusable function',
        description:
          'Save code as a reusable function (a new function, or a new version when the name exists): {name, description, language, source, inputSchema, outputSchema, tools}. ' +
          'The source declares async function main(input, tools) and calls only the declared tools with await tools.call(server, tool, args). ' +
          'In Automatic mode it can be called at once; otherwise it runs only after a person approves it (the answer says which). Set dryRun: true to check it first. A change that is not compatible with the current version needs breaking: true (a new major).',
        inputSchema: ProposeInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (input) => guarded(async () => propose(await load(), principal, input)),
    );

    server.registerTool(
      'mcp_rollback_function',
      {
        title: 'Roll back a reusable function',
        description:
          'Undo the latest version of a function: the previous approved version (or the one you name) runs again and every later one is withdrawn; a function with one version stops being callable. Works in Automatic mode; otherwise a person rolls back.',
        inputSchema: RollbackInput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      (input) => guarded(async () => rollback(await load(), principal, input)),
    );
  }

  if (hasScope(principal, SCOPES.mcpManage)) {
    server.registerTool(
      'api_functions',
      {
        title: 'Manage reusable functions',
        description:
          'List, read, diff, save (a new version), restore, roll back, delete or test your reusable functions; the same operations as /api/v1/functions. ' +
          'In Automatic mode a saved version can be called at once; otherwise it waits for a person to approve it from another client, and no tool approves. test runs the source with stubbed tool answers and sends nothing. ' +
          'Set dryRun: true to see the effects of a change without making it.',
        inputSchema: ManageInput,
        annotations: MANAGE,
      },
      (input) =>
        guarded(async () => {
          const ctx = await load();
          const request = await manageRequest(ctx, owner, input);
          if ('content' in request) return request;
          return managementResult(await dispatchManagement(ctx, principal, request));
        }),
    );
  }
}

async function callFunction(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  input: z.infer<typeof CallInput>,
): Promise<CallToolResult> {
  const callId = crypto.randomUUID();
  // The call itself counts against the per-owner call limit, like a tool call; each nested call too.
  const limited = await consumeToolCall(ctx, principal, { signal: request.mcpReq.signal, invocationId: callId });
  if (limited) return limited;
  const stopped = await refuseStopped(ctx, principal, { action: 'gateway.function.call', detail: { callId } });
  if (stopped) return stopped;
  const owner = principal.subject;
  const pinned = input.version !== undefined || input.major !== undefined;
  const found = await createFunctionStore(ctx.db, ctx.now).callable(owner, input.name, pinOf(input));
  const audit = async (
    outcome: 'success' | 'denied' | 'error' | 'approval_required',
    detail: Record<string, string | number | boolean | null>,
  ) =>
    ctx.audit.record(principal, {
      action: 'gateway.function.call',
      outcome,
      ...(found ? { target: found.fn.id } : {}),
      detail: { callId, ...detail },
    });
  if (!found) {
    await audit('denied', { reason: 'function_not_found' });
    return notFound();
  }
  const { fn, version } = found;
  if (!version) {
    await audit('denied', { reason: 'version_not_found', name: fn.name });
    return noVersion(pinned);
  }
  const started = Date.now();
  // Every nested call shares one trace id and nests under the function call's span (ADR 0046).
  const chain = openChain(request, 'function_call', callId);
  let outcome: Awaited<ReturnType<typeof runFunction>>;
  try {
    outcome = await runFunction(
      ctx,
      principal,
      chain.request,
      { functionId: fn.id, version: version.version, definition: version },
      input.input,
      {
        callId,
        ...(input.approvals ? { approvals: input.approvals } : {}),
        ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
      },
    );
  } catch (error) {
    chain.end('error', 'error');
    throw error;
  }
  chain.end(outcome.status === 'failed' ? 'error' : 'ok', outcome.status);
  if (outcome.status === 'failed' && outcome.code === 'runtime_busy') {
    // Nothing ran: the charge is given back, and the refusal is recorded as one.
    await releaseToolCall(ctx, principal);
    await audit('denied', { reason: 'runtime_busy', name: fn.name, version: version.version });
    return failure(outcome.code, outcome.message, outcome.remediation, {
      function: fn.name,
      version: version.version,
      major: version.major,
      calls: [],
    });
  }
  const facts = {
    name: fn.name,
    version: version.version,
    major: version.major,
    digest: version.digest,
    runtime: functionRuntimeOf(ctx).id,
    calls: outcome.calls.length,
    invocations: outcome.calls
      .map((call: CallReport) => call.invocationId)
      .filter((id): id is string => id !== undefined)
      .join(','),
    durationMs: Date.now() - started,
    traceId: chain.chain.traceId,
  };
  const pin = { function: fn.name, version: version.version, major: version.major };
  if (outcome.status === 'completed') {
    await audit('success', facts);
    return jsonResult({ status: 'completed', ...pin, output: outcome.output, calls: outcome.calls });
  }
  if (outcome.status === 'approval_required') {
    await audit('approval_required', {
      ...facts,
      approvals: outcome.approvals.map((held) => held.approvalId).join(','),
    });
    const resend =
      outcome.continuation === undefined
        ? ''
        : outcome.continuationComplete === false
          ? ' Some completed calls were too large to keep in the continuation; those and later ones are sent again, so check that repeating them is safe.'
          : '';
    return jsonResult({
      status: 'approval_required',
      ...pin,
      approvals: outcome.approvals,
      calls: outcome.calls,
      ...(outcome.continuation === undefined ? {} : { continuation: outcome.continuation }),
      message:
        'A human must approve each held call at its approvalUrl; then call this function again with the same input, approvals: [approvalId, ...] and this continuation. ' +
        (outcome.approvals.some((held) => held.running)
          ? 'One marked running is approved already: call again in a few seconds for its answer. '
          : '') +
        `The calls that completed before the hold are answered from the continuation instead of being sent again, for ${CONTINUATION_TTL_MINUTES} minutes.${resend}`,
    });
  }
  const denied = ['invalid_arguments', 'token_expired', 'grant_revoked', 'function_revoked'].includes(outcome.code);
  await audit(denied ? 'denied' : 'error', { ...facts, code: outcome.code });
  return failure(outcome.code, outcome.message, outcome.remediation, { ...pin, calls: outcome.calls });
}

/** A change by an agent is charged to the owner's management limit, like one over REST. */
async function chargeChange(
  ctx: GatewayContext,
  principal: Principal,
  action: string,
  name: string,
): Promise<CallToolResult | null> {
  const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'api_mutation');
  if (limited.ok) return null;
  await auditRateLimited(ctx.audit, principal, action, limited, name);
  return toolError('rate_limited', rateLimitMessage(limited), undefined, { retryAfter: limited.retryAfter });
}

/** What a service client is told where its functions need a review: its tenant has no person to give one. */
const SERVICE_REVIEW =
  'Its functions run only when its owner sets it to Automatic, no account-wide rule asks for approval and the deployment has Code Mode on.';

/**
 * Undo as an agent, only where its own versions need no review: elsewhere a person approved each
 * version, so only a person withdraws one.
 */
async function rollback(
  ctx: GatewayContext,
  principal: Principal,
  input: z.infer<typeof RollbackInput>,
): Promise<CallToolResult> {
  const action = 'gateway.function.rollback';
  const store = createFunctionStore(ctx.db, ctx.now);
  const fn = await store.get(principal.subject, input.name);
  if (fn?.name !== input.name) return notFound();
  if (!(await functionsNeedNoReview(ctx, principal))) {
    await ctx.audit.record(principal, { action, outcome: 'denied', target: fn.id, detail: { reason: 'review_mode' } });
    return toolError(
      'review_mode',
      'Functions are reviewed here, so a person rolls them back',
      principal.kind === 'service'
        ? SERVICE_REVIEW
        : `Ask the user to roll back from another client with POST /api/v1/functions/${fn.id}/rollback.`,
      { retryable: false },
    );
  }
  const limited = await chargeChange(ctx, principal, action, fn.name);
  if (limited) return limited;
  const dryRun = input.dryRun === true;
  const current = await store.latestApproved(principal.subject, fn.id);
  const version = input.version ?? (await store.previousApproved(principal.subject, fn.id));
  if (!current) return noVersion(false);
  const result =
    version === null
      ? await withdrawOnly(ctx, principal, fn, current.version, dryRun)
      : await rollbackTo(ctx, principal, fn, version, dryRun);
  if (!result.ok) {
    return toolError(
      result.code,
      result.message,
      'Leave out version to undo the latest one, or read what runs now with mcp_describe_function.',
      { retryable: result.code === 'conflict' },
    );
  }
  return jsonResult({
    status: result.dryRun ? 'dry_run' : 'rolled_back',
    function: fn.name,
    current: result.current,
    withdrawn: result.withdrawn,
    ...(result.current === null
      ? { message: 'It had no earlier version, so it cannot be called until you save another one.' }
      : {}),
  });
}

async function propose(
  ctx: GatewayContext,
  principal: Principal,
  input: z.infer<typeof ProposeInput>,
): Promise<CallToolResult> {
  const action = 'gateway.function.propose';
  // Nobody could approve a service principal's proposal: its tenant has no person.
  if (principal.kind === 'service' && !(await functionsNeedNoReview(ctx, principal))) {
    await ctx.audit.record(principal, { action, outcome: 'denied', detail: { reason: 'principal_not_allowed' } });
    return toolError(
      'principal_not_allowed',
      'A service principal cannot propose functions; nobody could approve them',
      SERVICE_REVIEW,
      { retryable: false },
    );
  }
  const limited = await chargeChange(ctx, principal, action, input.name);
  if (limited) return limited;
  const { name, dryRun, ...definition } = input;
  const fn = await createFunctionStore(ctx.db, ctx.now).get(principal.subject, name);
  const existing = fn?.name === name ? fn : null;
  const result = await saveVersion(ctx, principal, {
    fn: existing,
    name,
    body: definition,
    origin: 'agent',
    action,
    dryRun: dryRun === true,
  });
  if (!result.ok) {
    const details = result.details ?? {};
    const body = {
      error: {
        code: result.code,
        message: result.message,
        retryable: false,
        ...(result.code === 'breaking_change'
          ? {
              remediation:
                'Propose it again with breaking: true to start a new major version, or keep the interface compatible.',
            }
          : result.code === 'limit_reached'
            ? {
                remediation:
                  'Save it under a new name, or ask the user to delete functions or decide the waiting proposals from another client.',
              }
            : {}),
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
    };
    return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
  }
  if (result.dryRun) {
    const { ok: _ok, ...answer } = result;
    return jsonResult(answer);
  }
  const active = result.version.status === 'approved';
  return jsonResult({
    status: active ? 'active' : 'proposed',
    function: result.fn.name,
    functionId: result.fn.id,
    version: result.version.version,
    major: result.version.major,
    digest: result.version.digest,
    compatibility: result.compatibility,
    message: active
      ? 'Saved. mcp_call_function runs it from now on; mcp_rollback_function undoes it.'
      : 'Saved as a proposal. It cannot run until a person reviews it and approves it from another client ' +
        `(the console, or POST /api/v1/functions/${result.fn.id}/versions/${result.version.version}/approve with this digest). ` +
        'Until then mcp_call_function keeps running the current approved version.',
  });
}

/** The management request an `api_functions` action makes, or the refusal of a malformed one. */
async function manageRequest(
  ctx: GatewayContext,
  owner: string,
  input: z.infer<typeof ManageInput>,
): Promise<Parameters<typeof dispatchManagement>[2] | CallToolResult> {
  const dryRun = input.dryRun ? true : undefined;
  const fields = input.fields?.length ? input.fields.join(',') : undefined;
  const missing = (field: string) =>
    toolError(
      'invalid_request',
      `${field} is required for action "${input.action}"`,
      `Repeat the call with ${field}.`,
      {
        retryable: false,
      },
    );
  if (input.action === 'list') {
    return { method: 'GET', path: '/functions', query: { fields, limit: input.limit, offset: input.offset } };
  }
  if (input.action === 'create') {
    if (!input.definition) return missing('definition');
    return { method: 'POST', path: '/functions', query: { dryRun }, body: input.definition };
  }
  if (input.function === undefined) return missing('function');
  const fn = await createFunctionStore(ctx.db, ctx.now).get(owner, input.function);
  const base = `/functions/${encodeURIComponent(fn?.id ?? input.function)}`;
  switch (input.action) {
    case 'get':
      return { method: 'GET', path: base, query: { fields } };
    case 'versions':
      return { method: 'GET', path: `${base}/versions`, query: { fields, limit: input.limit, offset: input.offset } };
    case 'version':
      if (input.version === undefined) return missing('version');
      return { method: 'GET', path: `${base}/versions/${input.version}` };
    case 'diff':
      if (input.from === undefined || input.to === undefined) return missing('from and to');
      return { method: 'GET', path: `${base}/diff`, query: { from: input.from, to: input.to } };
    case 'save':
      if (!input.definition) return missing('definition');
      return { method: 'POST', path: `${base}/versions`, query: { dryRun }, body: input.definition };
    case 'restore':
      if (input.version === undefined) return missing('version');
      return {
        method: 'POST',
        path: `${base}/versions/${input.version}/restore`,
        query: { dryRun },
        body: input.breaking === undefined ? {} : { breaking: input.breaking },
      };
    case 'rollback':
      if (input.version === undefined) return missing('version');
      return { method: 'POST', path: `${base}/rollback`, query: { dryRun }, body: { version: input.version } };
    case 'delete':
      return { method: 'DELETE', path: base, query: { dryRun } };
    default:
      if (input.version === undefined) return missing('version');
      return {
        method: 'POST',
        path: `${base}/versions/${input.version}/test`,
        body: { input: input.input ?? {}, stubs: input.stubs ?? [] },
      };
  }
}
