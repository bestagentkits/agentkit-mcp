import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { hasScope, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { toolEffect } from '../../policy/risk.js';
import type { ScopeChallenge, ScopeChallengeContext } from '../module.js';
import type { ApiRequest } from './api-client.js';
import {
  type AuditDetail,
  type DelegatedSession,
  type DelegationFailure,
  describeDelegationFailure,
  type FirstPartyApiContext,
  withDelegation,
} from './delegation.js';

/**
 * Shared shape of the `account_*` and `contributor_*` tools. Each tool maps to one API operation and
 * declares the scopes it needs; it is listed only to a caller holding all of them, and the delegated
 * API token carries exactly those scopes plus any optional scope the caller holds that reveals more
 * of the same answer (`account:financial:read`). Three kinds:
 *
 * - reads: one GET;
 * - changes: one mutation with an `Idempotency-Key` the caller may supply (`idempotencyKey`) or the
 *   gateway generates per call; the key used is returned in the result and in any error, so a retry
 *   after an unclear failure repeats the same logical request;
 * - confirmed changes: the API's two-step destructive flow. Without `confirmationToken` the API
 *   changes nothing and returns a preview; the tool adds the exact arguments of the confirming call
 *   (with the token and a fresh idempotency key). The second call commits.
 */

/** The API's `Idempotency-Key` alphabet and length. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export const idempotencyKeySchema = z
  .string()
  .regex(IDEMPOTENCY_KEY)
  .optional()
  .describe(
    'Optional Idempotency-Key (8-128 of A-Z a-z 0-9 . _ : -). Omit it for a new change; the gateway generates one and returns it as idempotency.key, in the result and in an error. After an unclear failure (timeout, transport error, 5xx), retry the same request with that key, never a new one.',
  );

const confirmationTokenSchema = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe(
    'Omit on the first call to get a preview that changes nothing. Pass the token from the preview only after the person approved its impact.',
  );

export const uuidSchema = (description: string) => z.string().uuid().describe(description);

export const pageSchema = {
  limit: z.number().int().min(1).max(100).optional().describe('Page size, 1-100 (default 20).'),
  offset: z.number().int().min(0).max(100_000).optional().describe('Rows to skip, 0-100000 (default 0).'),
};

export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
/** A confirmed change: destructive, and repeating the confirmed call has no further effect. */
export const DESTRUCTIVE = { ...WRITE, destructiveHint: true, idempotentHint: true } as const;

type Annotations = typeof READ | typeof WRITE | typeof DESTRUCTIVE | Record<string, boolean>;

/** What a running tool knows about its own call. */
export interface ToolCall {
  name: string;
  /** Set a non-sensitive audit fact for this call (for example `phase`). */
  note(detail: AuditDetail): void;
  /**
   * Add fields the error reply carries if the call fails from here on, for example the idempotency
   * key a change was sent with, so the caller can retry it as the same request. Never audited.
   */
  attach(fields: Record<string, unknown>): void;
}

/** One argument the gateway refuses before calling the API, in the API's `issues` shape. */
export interface InputIssue {
  path: string;
  message: string;
}

export interface ToolSpec<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  annotations: Annotations;
  /** Every scope the operation needs; the tool is listed only with all of them. */
  scopes: readonly [Scope, ...Scope[]];
  /** Scopes added to the exchange when the caller holds them, because they reveal more of the answer. */
  optionalScopes?: readonly Scope[];
  /** A cross-field rule the schema cannot state, checked before any exchange or API call. */
  validate?(input: z.infer<S>): InputIssue | undefined;
  run(session: DelegatedSession, input: z.infer<S>, call: ToolCall): Promise<unknown>;
}

export const tool = <S extends z.ZodObject>(spec: ToolSpec<S>): ToolSpec => spec as unknown as ToolSpec;

/** The page and filter query of a list call, without empty values. */
export function pageQuery(input: Record<string, unknown>): Record<string, string | number | undefined> {
  const query: Record<string, string | number | undefined> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' || typeof value === 'number') query[key] = value;
  }
  return query;
}

/** A read: one GET whose JSON answer is the result. */
export function readTool<S extends z.ZodObject>(spec: {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  scopes: readonly [Scope, ...Scope[]];
  optionalScopes?: readonly Scope[];
  request(input: z.infer<S>): Omit<ApiRequest, 'method'>;
}): ToolSpec {
  return tool({
    ...spec,
    annotations: READ,
    run: async (session, input) => (await session.call({ method: 'GET', ...spec.request(input) })).body,
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The result of a change: the API answer, plus the idempotency key used and whether it was a replay. */
function changeResult(body: unknown, key: string, replayed: boolean): Record<string, unknown> {
  const idempotency = { key, replayed };
  return isObject(body) ? { ...body, idempotency } : { result: body, idempotency };
}

/**
 * A change: one mutation carrying an `Idempotency-Key`, either the caller's or a new one. `request`
 * receives the input without `idempotencyKey`.
 */
export function changeTool<S extends z.ZodObject>(spec: {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  scopes: readonly [Scope, ...Scope[]];
  idempotent?: boolean;
  validate?(input: z.infer<S>): InputIssue | undefined;
  request(input: z.infer<S>): Omit<ApiRequest, 'idempotencyKey'>;
}): ToolSpec {
  return tool({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: spec.inputSchema.extend({ idempotencyKey: idempotencyKeySchema }),
    scopes: spec.scopes,
    annotations: spec.idempotent ? { ...WRITE, idempotentHint: true } : WRITE,
    ...(spec.validate ? { validate: spec.validate } : {}),
    run: async (session, { idempotencyKey, ...input }, call) => {
      const key = typeof idempotencyKey === 'string' ? idempotencyKey : crypto.randomUUID();
      call.attach({ idempotency: { key } });
      const response = await session.call({ ...spec.request(input as z.infer<S>), idempotencyKey: key });
      return changeResult(response.body, key, response.replayed);
    },
  });
}

/**
 * A confirmed (destructive) change: POST `path(input)` with `{}` for a preview, or with
 * `{ confirmationToken }` and an `Idempotency-Key` to commit. `ids` are the input fields that name
 * the target; the preview echoes them in the confirming call's arguments.
 */
export function confirmedTool<S extends z.ZodObject>(spec: {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  scopes: readonly [Scope, ...Scope[]];
  path(input: z.infer<S>): string;
}): ToolSpec {
  return tool({
    name: spec.name,
    title: spec.title,
    description: `${spec.description} Two calls: the first, without confirmationToken, changes nothing and returns the impact, a confirmationToken valid for five minutes and \`confirm\`, the exact arguments of the confirming call. Show the impact to the person; only if they approve, call again with confirm.arguments.`,
    inputSchema: spec.inputSchema.extend({
      confirmationToken: confirmationTokenSchema,
      idempotencyKey: idempotencyKeySchema,
    }),
    scopes: spec.scopes,
    annotations: DESTRUCTIVE,
    run: async (session, { confirmationToken, idempotencyKey, ...target }, call) => {
      const path = spec.path(target as z.infer<S>);
      const key = typeof idempotencyKey === 'string' ? idempotencyKey : crypto.randomUUID();
      if (typeof confirmationToken !== 'string') {
        call.note({ phase: 'preview' });
        const { body } = await session.call({ method: 'POST', path, body: {} });
        if (!isObject(body) || body.status !== 'confirmation_required' || typeof body.confirmationToken !== 'string') {
          return body;
        }
        return {
          ...body,
          confirm: {
            tool: call.name,
            arguments: { ...target, confirmationToken: body.confirmationToken, idempotencyKey: key },
          },
        };
      }
      call.note({ phase: 'commit' });
      call.attach({ idempotency: { key } });
      const response = await session.call({ method: 'POST', path, body: { confirmationToken }, idempotencyKey: key });
      return changeResult(response.body, key, response.replayed);
    },
  });
}

/**
 * Largest serialized result also sent as structured content. A larger answer (an API response can
 * reach 1 MiB) is sent once, as text only: these tools declare no output schema, so the text is the
 * complete result and clients read it; structured content is a convenience for small objects.
 */
export const MAX_STRUCTURED_RESULT_CHARS = 64 * 1024;

/** A successful result: the JSON as text, and as structured content when it is a small object. */
function okResult(value: unknown): CallToolResult {
  const text = JSON.stringify(value ?? null);
  const structured = isObject(value) && text.length <= MAX_STRUCTURED_RESULT_CHARS ? { structuredContent: value } : {};
  return { content: [{ type: 'text', text }], ...structured };
}

/**
 * The gateway's typed error envelope, with the API status, code and details when there are some, and
 * the fields the tool attached (the idempotency key or quote request id it sent).
 */
function failureResult(failure: DelegationFailure, attached: Record<string, unknown> = {}): CallToolResult {
  const body = {
    error: {
      ...failure.extra,
      ...attached,
      code: failure.code,
      message: failure.message,
      remediation: failure.remediation,
    },
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

/**
 * The attached fields an error carries. A key the API refused as already used for another request
 * (`idempotency_conflict`) is left out: retrying with it can only fail again, and the remediation
 * says to use a new key.
 */
function withoutConflictingKey(failure: DelegationFailure, attached: Record<string, unknown>): Record<string, unknown> {
  if (failure.extra.apiCode !== 'idempotency_conflict') return attached;
  const { idempotency: _refused, ...rest } = attached;
  return rest;
}

const missingScopes = (spec: ToolSpec, held: readonly string[]) => spec.scopes.filter((scope) => !held.includes(scope));

/**
 * Register the tools a principal holds every scope for. A tool the token lacks a scope for is not
 * listed; calling it anyway answers the HTTP scope challenge before dispatch (see
 * {@link toolScopeChallenge}), and the handler checks again.
 */
export function registerFirstPartyTools(
  server: McpServer,
  principal: Principal,
  tools: readonly ToolSpec[],
  load: () => FirstPartyApiContext,
): void {
  for (const spec of tools) {
    if (missingScopes(spec, principal.scopes).length > 0) continue;
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
      },
      async (input: Record<string, unknown>, request: ServerContext): Promise<CallToolResult> => {
        const missing = missingScopes(spec, principal.scopes);
        if (missing.length > 0) {
          const scope = missing.join(' ');
          return failureResult({
            code: 'insufficient_scope',
            message: `This operation requires the ${scope} scope`,
            remediation: `Sign in again and approve the ${scope} scope.`,
            extra: { scope },
          });
        }
        const issue = spec.validate?.(input);
        if (issue) {
          return failureResult({
            code: 'invalid_arguments',
            message: `Invalid ${issue.path}: ${issue.message}`,
            remediation: 'Fix the arguments named in the message and repeat the call.',
            extra: { details: { issues: [issue] } },
          });
        }
        const ctx = load();
        const scopes = [...spec.scopes, ...(spec.optionalScopes ?? []).filter((scope) => hasScope(principal, scope))];
        const detail: AuditDetail = { effect: toolEffect(spec.annotations) };
        const attached: Record<string, unknown> = {};
        const call: ToolCall = {
          name: spec.name,
          note: (more) => Object.assign(detail, more),
          attach: (fields) => Object.assign(attached, fields),
        };
        try {
          const value = await withDelegation(
            ctx,
            principal,
            request,
            { target: spec.name, detail },
            scopes,
            (session) => spec.run(session, input, call),
          );
          return okResult(value);
        } catch (error) {
          const described = describeDelegationFailure(error, ctx.target.label);
          // The API does not always say which scope it wanted; the tool knows what it needs.
          const failure =
            described.code === 'insufficient_scope' && !described.extra.scope
              ? {
                  ...described,
                  remediation: `Sign in again and approve ${scopes.join(' ')}.`,
                  extra: { ...described.extra, scope: scopes.join(' ') },
                }
              : described;
          return failureResult(failure, withoutConflictingKey(failure, attached));
        }
      },
    );
  }
}

/**
 * The HTTP scope challenge for a `tools/call` of one of `tools` whose token lacks a scope it needs,
 * naming every scope the operation needs. None for anonymous callers or other requests.
 */
export function toolScopeChallenge(
  tools: readonly ToolSpec[],
): (context: ScopeChallengeContext) => ScopeChallenge | undefined {
  const byName = new Map(tools.map((spec) => [spec.name, spec]));
  return ({ authInfo, request }) => {
    if (!authInfo || request.method !== 'tools/call') return undefined;
    const name = request.params?.name;
    const spec = typeof name === 'string' ? byName.get(name) : undefined;
    if (!spec || missingScopes(spec, authInfo.scopes).length === 0) return undefined;
    const [first, ...rest] = spec.scopes;
    return { scopes: [first, ...rest], errorDescription: `This operation requires the ${spec.scopes.join(' ')} scope` };
  };
}
