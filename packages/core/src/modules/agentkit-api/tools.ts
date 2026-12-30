import * as z from 'zod/v4';
import { SCOPES, type Scope } from '../../auth/scopes.js';
import type { AuditDetail, DelegatedSession, DelegationFailure } from '../first-party-api/delegation.js';
import { pageQuery, READ } from '../first-party-api/tool-kit.js';

/**
 * The five tools over the AgentKit website's agent operations API (`<site>/api/v1/agent`). The API
 * owns the catalogue, every rule and every figure; a tool only forwards one request and tells the
 * agent what to do with the answer.
 */

/** A read-type tool needs one of these; the delegated token carries the ones the caller holds. */
export const READ_SCOPES = [SCOPES.siteRead, SCOPES.siteAdminRead] as const;
/** The write tool needs one of these; the delegated token carries the ones the caller holds. */
export const WRITE_SCOPES = [SCOPES.siteWrite, SCOPES.siteAdminWrite] as const;

/** Writes can delete and replace, so hosts treat the write tool as destructive. */
const CHANGE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

/** An operation id, for example `get.admin.users.by-userId`: never a path segment such as `..`. */
const operationId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/)
  .describe('Operation id from agentkit_api_search, for example "get.orders".');
const path = z
  .record(z.string(), z.unknown())
  .optional()
  .describe('Path parameter values by name, as agentkit_api_describe lists them.');
const query = z
  .record(z.string(), z.unknown())
  .optional()
  .describe('Query parameters by name, as agentkit_api_describe lists them.');
const admin = z
  .boolean()
  .optional()
  .describe('Set true for an operation with access "admin", so the person is asked to approve the admin scope.');

/** What a running tool knows about its own call. */
export interface AgentApiCall {
  /** The caller's scopes. */
  held: readonly string[];
  note(detail: AuditDetail): void;
  /** Add fields the error reply carries if the call fails from here on. Never audited. */
  attach(fields: Record<string, unknown>): void;
}

export interface AgentApiTool {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodObject;
  access: 'read' | 'write';
  /** Whether an admin operation asks for the admin scope with a step-up challenge. */
  stepsUp?: true;
  /** A refusal decided before any token exchange or API call. */
  refuse?(input: Record<string, unknown>): DelegationFailure | undefined;
  run(session: DelegatedSession, input: Record<string, unknown>, call: AgentApiCall): Promise<unknown>;
}

export const scopesFor = (access: AgentApiTool['access']): readonly [Scope, Scope] =>
  access === 'write' ? WRITE_SCOPES : READ_SCOPES;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const operationPath = (id: unknown) => `/operations/${encodeURIComponent(String(id))}`;

const NEXT_APPROVAL =
  'Nothing ran. Give the person approvalUrl: they sign in and run it on the website before expiresAt. Do not call agentkit_api_write again for it (that prepares a second one) and do not poll: when they say it is done, check once with agentkit_api_action.';
const NEXT_CONFIRM =
  'Nothing ran yet. Show the person the preview. Only if they approve it, call agentkit_api_write again with confirm.arguments; the token works once and expires at expiresAt.';
const NEXT_PENDING = 'Still waiting for the person. Do not poll: check again when they say they are done.';
const ADMIN_NOTE =
  'Operations with access "admin" need an admin scope, granted only to admin accounts: pass admin: true to agentkit_api_read or agentkit_api_write so the person is asked to approve it.';

const search: AgentApiTool = {
  name: 'agentkit_api_search',
  title: 'Search the AgentKit website API',
  description: `Find an AgentKit website (agentkit.best) API operation by words, tag or effect. Start here: it returns the operation ids the other agentkit_api tools take.

Each result names its method, path, access (public, user or admin), effect and tier. Tiers: direct runs at once; confirm returns a preview to show the person first; approval is only prepared, and the person runs it on the website; tool means use the typed tool it names instead; excluded operations are listed only with includeUnavailable and cannot be run. Admin operations are listed only to an account with the admin role.`,
  inputSchema: z.object({
    q: z.string().trim().max(200).optional().describe('Words to search for, for example "refund" or "blog post".'),
    tag: z.string().trim().max(64).optional().describe('Domain tag, as results report it.'),
    effect: z.enum(['read', 'write', 'destructive', 'money', 'credential']).optional().describe('What a call does.'),
    access: z.enum(['public', 'user', 'admin']).optional().describe('Who may use the operation on the website.'),
    includeUnavailable: z.boolean().optional().describe('Also list operations agents cannot run, with the reason.'),
    limit: z.number().int().min(1).max(50).optional().describe('Page size, 1-50 (default 20).'),
    cursor: z.string().max(512).optional().describe('nextCursor of the previous page.'),
  }),
  access: 'read',
  run: async (session, { includeUnavailable, ...input }, call) => {
    const { body } = await session.call({
      method: 'GET',
      path: '/operations',
      query: { ...pageQuery(input), includeUnavailable: includeUnavailable === true ? 'true' : undefined },
    });
    if (!isObject(body) || !Array.isArray(body.operations)) return body;
    const holdsAdmin = [SCOPES.siteAdminRead, SCOPES.siteAdminWrite].some((scope) => call.held.includes(scope));
    const listsAdmin = body.operations.some((entry) => isObject(entry) && entry.access === 'admin');
    return !holdsAdmin && listsAdmin ? { ...body, adminNote: ADMIN_NOTE } : body;
  },
};

const describe: AgentApiTool = {
  name: 'agentkit_api_describe',
  title: 'Describe a website API operation',
  description: `Get one operation's input schema (path, query, body), required scope and tier. Call it before agentkit_api_read or agentkit_api_write.`,
  inputSchema: z.object({ operationId }),
  access: 'read',
  run: async (session, input, call) => {
    call.note({ operationId: String(input.operationId) });
    return (await session.call({ method: 'GET', path: operationPath(input.operationId) })).body;
  },
};

const read: AgentApiTool = {
  name: 'agentkit_api_read',
  title: 'Read from the AgentKit website',
  description: `Run an AgentKit website API operation that only reads (effect "read", including previews and validations that take a body) and return its answer. Get the id and inputs from agentkit_api_search and agentkit_api_describe.

A large answer is cut and marked truncated: true; narrow the query or page through it.`,
  inputSchema: z.object({
    operationId,
    path,
    query,
    body: z.unknown().optional().describe('JSON body of a read that takes one, such as a preview.'),
    admin,
  }),
  access: 'read',
  stepsUp: true,
  run: async (session, input, call) => {
    call.note({ operationId: String(input.operationId) });
    const { body } = await session.call({
      method: 'POST',
      path: operationPath(input.operationId),
      // A read token holds no write scope, so the website refuses anything that changes state.
      body: { path: input.path, query: input.query, body: input.body },
    });
    return isObject(body) && body.status === 'approval_required' ? { ...body, next: NEXT_APPROVAL } : body;
  },
};

const write: AgentApiTool = {
  name: 'agentkit_api_write',
  title: 'Change something on the AgentKit website',
  description: `Run an AgentKit website API operation that changes something. A destructive one returns a preview to show the person before you confirm; a money or privilege change returns an approval link the person opens (never retry it).

Answers have status completed (it ran), confirmation_required (nothing ran: show the preview, then call again with confirm.arguments only if the person approves) or approval_required (nothing ran: give the person approvalUrl and check later with agentkit_api_action). Get the id and inputs from agentkit_api_search and agentkit_api_describe; if the result names a typed tool, use that tool instead.`,
  inputSchema: z.object({
    operationId,
    path,
    query,
    body: z.unknown().optional().describe('JSON request body, as agentkit_api_describe shows it (not a string).'),
    confirmationToken: z
      .string()
      .min(1)
      .max(2048)
      .optional()
      .describe('Only from confirm.arguments, after the person approved the preview.'),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{8,128}$/)
      .optional()
      .describe('Omit for a new change. Repeat the key of an error to retry that same change.'),
    admin,
  }),
  access: 'write',
  stepsUp: true,
  run: async (session, input, call) => {
    const { confirmationToken, idempotencyKey, ...target } = input;
    const key = typeof idempotencyKey === 'string' ? idempotencyKey : crypto.randomUUID();
    call.attach({ idempotency: { key } });
    call.note({ operationId: String(target.operationId), phase: confirmationToken ? 'commit' : 'request' });
    const response = await session.call({
      method: 'POST',
      path: operationPath(target.operationId),
      body: { path: target.path, query: target.query, body: target.body, confirmationToken },
      idempotencyKey: key,
    });
    const answer = response.body;
    if (!isObject(answer)) return answer;
    if (answer.status === 'confirmation_required' && typeof answer.confirmationToken === 'string') {
      const args = { ...target, confirmationToken: answer.confirmationToken, idempotencyKey: key };
      return { ...answer, confirm: { tool: 'agentkit_api_write', arguments: args }, next: NEXT_CONFIRM };
    }
    if (answer.status === 'approval_required') return { ...answer, next: NEXT_APPROVAL };
    return { ...answer, idempotency: { key, replayed: response.replayed } };
  },
};

const action: AgentApiTool = {
  name: 'agentkit_api_action',
  title: 'Check a change awaiting approval',
  description: `Check a change that waits for the person to approve it on the website, by the actionId agentkit_api_write returned. Do not poll in a loop.`,
  inputSchema: z.object({
    actionId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
      .describe('actionId of an approval_required answer.'),
  }),
  access: 'read',
  run: async (session, input) => {
    const { body } = await session.call({
      method: 'GET',
      path: `/actions/${encodeURIComponent(String(input.actionId))}`,
    });
    const pending = isObject(body) && isObject(body.action) && body.action.status === 'pending';
    return pending ? { ...(body as Record<string, unknown>), next: NEXT_PENDING } : body;
  },
};

export const AGENTKIT_API_TOOLS: readonly AgentApiTool[] = [search, describe, read, write, action];

export const annotationsOf = (spec: AgentApiTool) => (spec.access === 'write' ? CHANGE : READ);
