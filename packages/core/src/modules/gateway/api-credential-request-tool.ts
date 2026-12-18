import {
  type CallToolResult,
  inputRequired,
  inputResponse,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { CREDENTIAL_REQUEST_TYPES, MAX_CREDENTIAL_REQUEST_REASON } from '../../apivault/credential-requests.js';
import { AuditWriteError } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import {
  type CredentialRequestRefusal,
  type CredentialRequestView,
  createCredentialRequest,
  readCredentialRequest,
} from './api-credential-requests.js';
import { clientSupportsUrlElicitation } from './approval-continuation.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { auditRateLimited, rateLimitedToolResult } from './rate-limit.js';

/**
 * `api_credential_request` (ADR 0048): an agent asks the owner for a collection environment's
 * credential without ever handling it. `request` records a single-use request and answers the
 * console page where the owner types the secret (sealed on the gateway) or, for a collection routed
 * to a device, picks an AK Vault reference; a 2026-07-28 client that declares URL elicitation gets
 * the page in-band as an `input_required` result with a sealed `requestState`, and its retry with
 * that state answers the request's status (asking again while it waits). `status` follows a request
 * by id. No input of this tool takes a secret, and no answer carries one.
 */

/** The `inputRequests` key of the credential elicitation. */
export const CREDENTIAL_INPUT_KEY = 'credential';
const STATE_PURPOSE = 'gateway.api_credential_request_state';
const STATE_BINDING = 'api-credential-request';
const MAX_STATE_CHARS = 4096;

interface RequestState {
  v: 1;
  requestId: string;
  /** Unix ms: the request's expiry. */
  exp: number;
}

export const ApiCredentialRequestInput = z
  .object({
    action: z
      .enum(['request', 'status'])
      .describe('`request`: ask the owner for a credential; `status`: follow a request by requestId'),
    collection: z.string().min(1).max(64).optional().describe('Collection (REST connection) id or name; for request'),
    environment: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Environment id or name; the active environment when omitted'),
    credentialType: z
      .enum(CREDENTIAL_REQUEST_TYPES)
      .optional()
      .describe('The credential type the API expects, when you know it; the owner may choose another'),
    header: z.string().max(64).optional().describe('The header an `api_key` travels in, such as X-API-Key'),
    reason: z
      .string()
      .max(1000)
      .optional()
      .describe(
        `Why you need it, in one sentence the owner reads (cut to ${MAX_CREDENTIAL_REQUEST_REASON} characters). Never put a secret here.`,
      ),
    requestId: z.string().max(64).optional().describe('The request to follow; for status'),
  })
  .strict();

const ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function refused(failure: CredentialRequestRefusal): CallToolResult {
  const remediation: Record<string, string> = {
    not_found: 'List the collections with mcp_list_servers or api_collections and use a name or id it returns.',
    environment_not_found: 'List the environments of the collection and name one of them.',
    too_many_requests_open: 'Follow the open requests with action status, or wait until they expire (30 minutes).',
    principal_not_allowed: 'Ask the person to set the credential in the console.',
  };
  return toolError(failure.error, failure.message, remediation[failure.error], {
    retryable: false,
    status: failure.status,
  });
}

/** The answer an agent reads: the request, and what to do next in plain words. */
function answer(request: CredentialRequestView, created: boolean): CallToolResult {
  const next =
    request.status === 'pending'
      ? `Give the user this link and ask them to open it signed in to the console: ${request.url}. They type the credential there (or pick an AK Vault reference); you never see it. Then call api_credential_request with action status and this requestId.`
      : request.status === 'fulfilled'
        ? request.fulfillment === 'vault_reference'
          ? "The device route was set again with the user's AK Vault secret: every operation of this collection waits for the user's approval again; then call them."
          : 'The credential is set. Operations of this collection may wait for the user to approve them again; then call them.'
        : request.status === 'declined'
          ? 'The user declined. Do not ask again for the same reason without telling them why.'
          : 'The request expired. Ask again only if the user still wants to continue.';
  return jsonResult({ request, ...(created ? { created: true } : {}), next });
}

async function sealState(ctx: GatewayContext, owner: string, state: RequestState): Promise<string> {
  const sealed = await ctx.vault.sealData(state, { owner, connectionId: STATE_BINDING }, STATE_PURPOSE);
  return btoa(JSON.stringify(sealed));
}

async function openState(ctx: GatewayContext, owner: string, token: string): Promise<RequestState | null> {
  if (token.length > MAX_STATE_CHARS) return null;
  try {
    const envelope = JSON.parse(atob(token)) as EncryptedCredential;
    const opened = (await ctx.vault.openData(
      envelope,
      { owner, connectionId: STATE_BINDING },
      STATE_PURPOSE,
    )) as Partial<RequestState> | null;
    if (opened?.v !== 1 || typeof opened.requestId !== 'string' || typeof opened.exp !== 'number') return null;
    return opened as RequestState;
  } catch {
    return null;
  }
}

/** The `input_required` result that sends the person to the request's page. */
async function credentialRequired(
  ctx: GatewayContext,
  owner: string,
  request: CredentialRequestView,
  waiting: boolean,
): Promise<CallToolResult> {
  const outcome = inputRequired({
    inputRequests: {
      [CREDENTIAL_INPUT_KEY]: inputRequired.elicitUrl({
        url: request.url ?? '',
        message: waiting
          ? 'The credential request is still open. Set the credential (or decline) on the page, then continue.'
          : `An agent asks for the credential of ${request.collection.name} (${request.environment.name}). Set it on the page; the agent never sees it.`,
      }),
    },
    requestState: await sealState(ctx, owner, {
      v: 1,
      requestId: request.id,
      exp: Date.parse(request.expiresAt),
    }),
  });
  // Justified cast: an `input_required` result is not a `CallToolResult`; the SDK passes a
  // `resultType` other than "complete" through on tools/call.
  return outcome as unknown as CallToolResult;
}

async function flow(
  ctx: GatewayContext,
  principal: Principal,
  input: z.infer<typeof ApiCredentialRequestInput>,
  request: ServerContext,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const raw = request.mcpReq.requestState();
  if (typeof raw === 'string') {
    const state = await openState(ctx, owner, raw);
    if (!state || (input.requestId !== undefined && input.requestId !== state.requestId)) {
      return toolError(
        'invalid_request',
        'The requestState is invalid, or for another request',
        'Repeat the call without requestState, or follow the request with action status and requestId.',
        { field: 'requestState' },
      );
    }
    const read = await readCredentialRequest(ctx, owner, state.requestId);
    if (!read.ok) return refused(read);
    const declined = inputResponse(request.mcpReq.inputResponses, CREDENTIAL_INPUT_KEY);
    const asked = declined.kind === 'elicit' && declined.action !== 'accept';
    if (read.request.status === 'pending' && !asked && state.exp > ctx.now()) {
      return credentialRequired(ctx, owner, read.request, true);
    }
    return answer(read.request, false);
  }
  if (input.action === 'status') {
    if (input.requestId === undefined) {
      return toolError(
        'invalid_request',
        'requestId is required for action "status"',
        'Repeat the call with requestId.',
        {
          field: 'requestId',
        },
      );
    }
    const read = await readCredentialRequest(ctx, owner, input.requestId);
    return read.ok ? answer(read.request, false) : refused(read);
  }
  if (input.collection === undefined) {
    return toolError(
      'invalid_request',
      'collection is required for action "request"',
      'Repeat the call with collection.',
      {
        field: 'collection',
      },
    );
  }
  const created = await createCredentialRequest(ctx, principal, {
    collection: input.collection,
    ...(input.environment !== undefined ? { environment: input.environment } : {}),
    ...(input.credentialType !== undefined ? { credentialType: input.credentialType } : {}),
    ...(input.header !== undefined ? { header: input.header } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });
  if (!created.ok) return refused(created);
  if (clientSupportsUrlElicitation(request)) return credentialRequired(ctx, owner, created.request, false);
  return answer(created.request, true);
}

/** Register `api_credential_request` for a caller whose instance has API Vault on. */
export function registerApiCredentialRequestTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  server.registerTool(
    'api_credential_request',
    {
      title: 'Ask the user for an API credential',
      description:
        'When a collection environment has no credential (a call answers auth_required, or the environment shows ' +
        'hasCredential false), ask the user for it without handling it: action request answers a link to a page on ' +
        'this gateway where the user types the secret, which is sealed and injected into calls server-side, or picks ' +
        'an AK Vault reference for a collection routed to their device. A client with URL elicitation is sent there ' +
        'in-band. Never ask the user to paste a secret into the chat, and never put one in any argument. Follow with ' +
        'action status and requestId. Requests expire after 30 minutes.',
      inputSchema: ApiCredentialRequestInput,
      annotations: ANNOTATIONS,
    },
    (input, request) =>
      guarded(async () => {
        try {
          const ctx = await load();
          const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
          if (!limited.ok) {
            await auditRateLimited(ctx.audit, principal, 'gateway.api_vault.credential_request', limited);
            return rateLimitedToolResult(limited);
          }
          return await flow(ctx, principal, input, request);
        } catch (error) {
          if (error instanceof AuditWriteError) {
            return toolError(
              'audit_unavailable',
              error.applied
                ? 'The request was recorded, but its audit record could not be stored; do not repeat it'
                : 'The request and its audit record could not be committed together, so nothing was recorded',
              error.applied ? 'Follow the request with action status later.' : 'Try again later.',
            );
          }
          throw error;
        }
      }),
  );
}
