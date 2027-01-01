import { IdSchema } from '@agentkit-mcp/swarm';
import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type * as z from 'zod/v4';
import { contentDisposition } from '../../artifacts/artifact-service.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import { POLLED_ATTRIBUTE } from '../../observability/trace-store.js';
import { ChannelBody } from '../../swarm/channels.js';
import { CloudflareBody, changeCloudflare, cloudflareSettings } from '../../swarm/cloudflare.js';
import { fail, notFound, type SwarmResult, statusOf } from '../../swarm/failure.js';
import { changeProvider, ProviderBody, providerSettings } from '../../swarm/providers.js';
import { inputsFor } from '../../swarm/terms.js';
import { GITHUB_WEBHOOK_PATH, receiveGitHubWebhook, TriggersUnavailable } from '../../swarm/triggers/route.js';
import { TriggerInput } from '../../swarm/triggers/service.js';
import { isPersonOnConsole } from '../../swarm/viewer.js';
import { traceOf } from '../../telemetry/tracer.js';
import { withStructuredError } from '../../tools/error-envelope.js';
import { auditRateLimited, type RateLimitBucket, rateLimitMessage } from '../gateway/rate-limit.js';
import { apiError, auditUnavailable, readBody } from '../gateway/rest-helpers.js';
import { parseQuery } from '../gateway/rest-subscription-reply.js';
import type { ModuleServices } from '../module.js';
import type { SwarmContext } from './index.js';
import {
  ApprovalId,
  ClientId,
  CommandBody,
  DecisionBody,
  EmptyBody,
  EventsQuery,
  GitHubConnectBody,
  GitHubSignInBody,
  ListQuery,
  LowerLimitsBody,
  MessagesQuery,
  OutputQuery,
  PreviewBody,
  ResolveLimitRepositoryBody,
  RunId,
  SetLimitsBody,
  TranscriptQuery,
} from './schemas.js';

export const SWARM_API_PATH = '/api/v1/swarm';

/** Work that may outlive the answer where the runtime allows it. It must not reject. */
function keepAlive(c: Context, work: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // Node: the process outlives the request.
  }
}

interface SwarmEnv {
  Variables: { principal: Principal; swarm: SwarmContext };
}

function reply<T extends object>(c: Context, result: SwarmResult<T>, status: ContentfulStatusCode = 200): Response {
  // Justified cast: every view is plain JSON; `object` only lacks an index signature.
  if (result.ok) return c.json(result.value as Record<string, unknown>, status);
  const { code, message, retryable, remediation, scope, problems, correctedCall } = result.error;
  if (scope) c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${scope}"`);
  return c.json(
    {
      error: code,
      message,
      retryable,
      ...(remediation ? { remediation } : {}),
      ...(problems ? { problems } : {}),
      ...(correctedCall ? { correctedCall } : {}),
    },
    // Justified cast: the status table holds HTTP error codes only.
    statusOf(code) as ContentfulStatusCode,
  );
}

/** Whether a token is one of the console or the account page rather than of an agent. */
const isPerson = (principal: Principal) =>
  hasScope(principal, SCOPES.swarmManage) ||
  (hasScope(principal, SCOPES.mcpManage) &&
    !hasScope(principal, SCOPES.swarmRun) &&
    !hasScope(principal, SCOPES.mcpInvoke));

const NO_APP = 'SWARM_GITHUB_TRIGGERS_ENABLED is on but this deployment has no GitHub App (SWARM_GITHUB binding)';

/**
 * The Swarm API under `/api/v1/swarm`: the twin of the MCP tools, plus what only a person may do
 * (approvals, higher limits, stopping an app or everything). Every route needs a bearer token; the service decides what
 * that token may do and see.
 */
export function registerSwarmRoutes(app: Hono, services: ModuleServices, load: () => Promise<SwarmContext>): void {
  const api = new Hono<SwarmEnv>();
  const github = services.config.swarmGitHubEnabled;
  const inputs = inputsFor(
    github,
    services.config.swarmSkillsEnabled,
    services.config.swarmToolsEnabled,
    services.config.swarmToolsExtended,
  );

  // Signed losses of access can stop work even when no delivery may start any.
  const webhookSecret = services.config.swarmGitHubWebhookSecret;
  if (github && webhookSecret) {
    app.post(GITHUB_WEBHOOK_PATH, (c) =>
      receiveGitHubWebhook(c, webhookSecret, {
        async revoke(loss, body) {
          return (await load()).service.loseGitHubAccess(loss, body);
        },
        async deliver(delivery, body) {
          if (!services.config.swarmGitHubTriggersEnabled) return { outcome: 'ignored', reason: 'trigger_off' };
          const { triggers, comments } = await load();
          if (!triggers) throw new TriggersUnavailable(NO_APP);
          const outcome = await triggers.deliver(delivery, body);
          // The answer to GitHub does not wait for the comment; the scheduled pass repeats what is lost.
          if (comments && outcome.outcome !== 'ignored') keepAlive(c, comments.postDue(1));
          return outcome;
        },
      }),
    );
  }

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) {
      const headers = new Headers(auth.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(auth.body, { status: auth.status, statusText: auth.statusText, headers });
    }
    c.set('principal', auth);
    c.set('swarm', await load());
    await c.var.swarm.triggers?.seen(auth);
    await next();
    c.res = await withStructuredError(c.res);
  });

  /**
   * The body of a change, charged to the owner's limits. An agent draws on its tool call limit, so
   * it can never use up what the person needs to decide or to stop it.
   */
  async function change<T extends z.ZodType>(c: Context<SwarmEnv>, schema: T): Promise<z.infer<T> | Response> {
    const body = await readBody(c, schema);
    return body instanceof Response ? body : ((await overLimit(c)) ?? body);
  }

  /** The refusal when the caller is at their limit; otherwise the call is counted. */
  async function overLimit(
    c: Context<SwarmEnv>,
    bucket: RateLimitBucket = isPerson(c.var.principal) ? 'api_mutation' : 'tool_call',
  ): Promise<Response | undefined> {
    const { principal, swarm } = c.var;
    const limited = await swarm.rateLimiter.checkAndConsume(rateLimitKey(principal), bucket);
    if (limited.ok) return undefined;
    await auditRateLimited(services.audit, principal, 'swarm.api', limited, new URL(c.req.url).pathname);
    c.header('Retry-After', String(limited.retryAfter));
    return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
  }

  api.on(['GET', 'POST'], '/cloudflare', async (c) => {
    const { principal } = c.var;
    const { config, db, audit } = services;
    if (!isPersonOnConsole(principal, config.consoleOAuthClientId) || !hasScope(principal, SCOPES.swarmManage))
      return apiError(c, 403, 'insufficient_scope', 'Sign in on the console with swarm:manage.');
    if (!db || !config.dataEncryptionKeys)
      return apiError(c, 503, 'provider_unavailable', 'Credential storage is unavailable.');
    if (c.req.method === 'POST') {
      const body = await change(c, CloudflareBody);
      if (body instanceof Response) return body;
      const problem = await changeCloudflare(db, config, audit, principal, body);
      if (problem) {
        const { message, runtimes } = problem;
        const error = runtimes ? 'invalid_request' : 'provider_unavailable';
        return c.json({ error, message, details: { applied: false, runtimes } }, runtimes ? 400 : 502);
      }
    }
    try {
      return c.json(await cloudflareSettings(db, config, principal.subject));
    } catch {
      return apiError(c, 503, 'provider_unavailable', 'Could not read this Cloudflare connection.');
    }
  });

  api.on(['GET', 'POST'], '/providers', async (c) => {
    const { principal } = c.var;
    const { config, db, audit } = services;
    if (!isPersonOnConsole(principal, config.consoleOAuthClientId) || !hasScope(principal, SCOPES.swarmManage)) {
      return apiError(c, 403, 'insufficient_scope', 'Sign in on the console with swarm:manage.');
    }
    if (!db) return apiError(c, 503, 'provider_unavailable', 'The credential store is unavailable.');
    if (c.req.method === 'POST') {
      const body = await change(c, ProviderBody);
      if (body instanceof Response) return body;
      const result = await changeProvider(db, config, audit, principal, body);
      if (result && 'status' in result) return apiError(c, result.status, 'provider_unavailable', result.message);
      if (result) return c.json({ ...(await providerSettings(db, config, principal.subject)), ...result });
    }
    return c.json(await providerSettings(db, config, principal.subject));
  });

  // Triggers are for the person on the console; the service refuses every other token.
  if (services.config.swarmGitHubTriggersEnabled) {
    const triggersOf = (c: Context<SwarmEnv>) => c.var.swarm.triggers;
    const unavailable = () => fail('coding_unavailable', NO_APP);
    api.post('/triggers', async (c) => {
      const body = await change(c, TriggerInput);
      if (body instanceof Response) return body;
      const triggers = triggersOf(c);
      return reply(c, triggers ? await triggers.create(c.var.principal, body) : unavailable());
    });
    api.get('/triggers', async (c) => {
      const query = parseQuery(c, ListQuery);
      if (query instanceof Response) return query;
      const triggers = triggersOf(c);
      return reply(c, triggers ? await triggers.list(c.var.principal, query) : unavailable());
    });
    for (const action of ['pause', 'resume', 'revoke'] as const) {
      api.post(`/triggers/:triggerId/${action}`, async (c) => {
        // Pausing and revoking only take authority away, so no limit holds them up.
        const body = await (action === 'resume' ? change(c, EmptyBody) : readBody(c, EmptyBody));
        if (body instanceof Response) return body;
        const triggers = triggersOf(c);
        const id = c.req.param('triggerId') ?? '';
        return reply(c, triggers ? await triggers.change(c.var.principal, id, action) : unavailable());
      });
    }
  }

  api.post('/channels', async (c) => {
    const body = await readBody(c, ChannelBody);
    if (body instanceof Response) return body;
    // A simple read polls the Console. A bounded wait consumes several reads on the caller's behalf.
    if (body.action !== 'read') {
      const limited = await overLimit(c);
      if (limited) return limited;
    }
    return reply(c, await c.var.swarm.service.channel(c.var.principal, body));
  });

  api.post('/quotes', async (c) => {
    const body = await readBody(c, inputs.preview);
    if (body instanceof Response) return body;
    // Looking up a repository costs requests to GitHub, so it is counted.
    const limited = github && body.repository ? await overLimit(c) : undefined;
    if (limited) return limited;
    return reply(c, await c.var.swarm.service.preview(c.var.principal, body));
  });

  api.post('/runs', async (c) => {
    const body = await change(c, inputs.start);
    if (body instanceof Response) return body;
    const started = await c.var.swarm.service.start(c.var.principal, body, 'rest');
    return reply(c, started, started.ok && started.value.status === 'approval_required' ? 202 : 200);
  });

  api.get('/runs', async (c) => {
    const query = parseQuery(c, ListQuery);
    if (query instanceof Response) return query;
    return reply(c, await c.var.swarm.service.list(c.var.principal, query));
  });

  api.get('/runs/:runId', async (c) => {
    const id = RunId.safeParse(c.req.param('runId'));
    return reply(c, id.success ? await c.var.swarm.service.status(c.var.principal, id.data) : notFound());
  });

  api.get('/runs/:runId/events', async (c) => {
    const query = parseQuery(c, EventsQuery);
    if (query instanceof Response) return query;
    const id = RunId.safeParse(c.req.param('runId'));
    return reply(c, id.success ? await c.var.swarm.service.events(c.var.principal, id.data, query) : notFound());
  });

  // Never an MCP tool: only the person on the console watches what the commands of an agent print.
  if (services.config.swarmLiveOutputEnabled) {
    api.get('/runs/:runId/assignments/:assignmentId/output', async (c) => {
      traceOf(c.req.raw)?.root.setAttribute(POLLED_ATTRIBUTE, true);
      const query = parseQuery(c, OutputQuery);
      if (query instanceof Response) return query;
      const id = RunId.safeParse(c.req.param('runId'));
      if (!id.success) return reply(c, notFound());
      const assignment = IdSchema.safeParse(c.req.param('assignmentId'));
      if (!assignment.success) return reply(c, notFound('assignment'));
      const { epoch, after } = query;
      const cursor = epoch === undefined || after === undefined ? null : { epoch, after };
      return reply(c, await c.var.swarm.service.output(c.var.principal, id.data, assignment.data, cursor));
    });
  }

  // Never an MCP tool: only the person on the console reads what the agents said and did.
  if (services.config.swarmTranscriptEnabled) {
    api.get('/runs/:runId/transcript', async (c) => {
      traceOf(c.req.raw)?.root.setAttribute(POLLED_ATTRIBUTE, true);
      const query = parseQuery(c, TranscriptQuery);
      if (query instanceof Response) return query;
      const id = RunId.safeParse(c.req.param('runId'));
      if (!id.success) return reply(c, notFound());
      return reply(c, await c.var.swarm.service.transcript(c.var.principal, id.data, query.after));
    });
  }

  // Never an MCP tool: the address it answers with is for the browser of the person alone.
  if (services.config.swarmPreviewDomain) {
    api.post('/runs/:runId/preview', async (c) => {
      const body = await change(c, PreviewBody);
      if (body instanceof Response) return body;
      const id = RunId.safeParse(c.req.param('runId'));
      if (!id.success) return reply(c, notFound());
      const { action, assignmentId } = body;
      c.header('Cache-Control', 'no-store');
      return reply(c, await c.var.swarm.service.runPreview(c.var.principal, id.data, assignmentId, action));
    });
  }

  // Only the person on the console reads internal task messages. Channel messages are separate.
  api.get('/runs/:runId/assignments/:assignmentId/messages', async (c) => {
    c.header('Cache-Control', 'no-store');
    const query = parseQuery(c, MessagesQuery);
    if (query instanceof Response) return query;
    const id = RunId.safeParse(c.req.param('runId'));
    if (!id.success) return reply(c, notFound());
    const assignment = IdSchema.safeParse(c.req.param('assignmentId'));
    if (!assignment.success) return reply(c, notFound('assignment'));
    const { service } = c.var.swarm;
    return reply(c, await service.messages(c.var.principal, id.data, assignment.data, query.after));
  });

  api.get('/runs/:runId/result', async (c) => {
    const id = RunId.safeParse(c.req.param('runId'));
    return reply(c, id.success ? await c.var.swarm.service.result(c.var.principal, id.data) : notFound());
  });

  // What an agent or a client wrote: always an attachment without a type, so no browser ever shows it.
  api.get('/runs/:runId/files/:artifactId', async (c) => {
    const limited = await overLimit(c, 'artifact_transfer');
    if (limited) return limited;
    const id = RunId.safeParse(c.req.param('runId'));
    const { service } = c.var.swarm;
    const file = id.success ? await service.file(c.var.principal, id.data, c.req.param('artifactId')) : notFound();
    if (!file.ok) return reply(c, file);
    const { name, bytes } = file.value;
    // Justified cast: the bytes come from storage, never from shared memory.
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': contentDisposition(name),
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    });
  });

  api.post('/runs/:runId/commands', async (c) => {
    const body = await change(c, CommandBody);
    if (body instanceof Response) return body;
    const id = RunId.safeParse(c.req.param('runId'));
    if (!id.success) return reply(c, notFound());
    const { service } = c.var.swarm;
    return reply(
      c,
      body.action === 'raise_cap' || body.action === 'resolve_approval'
        ? await service.decide(c.var.principal, id.data, body)
        : await service.control(c.var.principal, id.data, body),
    );
  });

  api.get('/approvals', async (c) => {
    const query = parseQuery(c, ListQuery);
    if (query instanceof Response) return query;
    return reply(c, await c.var.swarm.service.approvals(c.var.principal, query));
  });

  api.post('/approvals/:approvalId/decision', async (c) => {
    const body = await change(c, DecisionBody);
    if (body instanceof Response) return body;
    const id = ApprovalId.safeParse(c.req.param('approvalId'));
    if (!id.success) return reply(c, notFound('approval'));
    return reply(c, await c.var.swarm.service.decideApproval(c.var.principal, id.data, body.decision));
  });

  api.get('/controls', async (c) => reply(c, await c.var.swarm.service.controls(c.var.principal)));

  // Never rate limited: stopping must work whatever was called before.
  api.post('/controls/stop', async (c) => {
    const body = await readBody(c, EmptyBody);
    if (body instanceof Response) return body;
    return reply(c, await c.var.swarm.service.stopAll(c.var.principal));
  });

  api.post('/controls/resume', async (c) => {
    const body = await change(c, EmptyBody);
    if (body instanceof Response) return body;
    return reply(c, await c.var.swarm.service.liftStop(c.var.principal));
  });

  api.get('/limits', async (c) => reply(c, await c.var.swarm.service.limits(c.var.principal)));

  api.post('/limits/resolve', async (c) => {
    const body = await readBody(c, ResolveLimitRepositoryBody);
    if (body instanceof Response) return body;
    const reader = await c.var.swarm.service.limitsRepositoryReader(c.var.principal);
    if (!reader.ok) return reply(c, reader);
    const limited = await overLimit(c, 'swarm_repository_lookup');
    if (limited) return limited;
    return reply(c, await reader.value(body.repository));
  });

  api.post('/limits/lower', async (c) => {
    const body = await change(c, LowerLimitsBody);
    if (body instanceof Response) return body;
    return reply(c, await c.var.swarm.service.lowerLimits(c.var.principal, body));
  });

  api.put('/limits', async (c) => {
    const body = await change(c, SetLimitsBody);
    if (body instanceof Response) return body;
    return reply(c, await c.var.swarm.service.setLimits(c.var.principal, body));
  });

  if (github) {
    api.get('/github', async (c) => reply(c, await c.var.swarm.service.github(c.var.principal)));

    api.get('/github/repositories', async (c) => {
      const cursor = c.req.query('cursor') ?? null;
      const reader = await c.var.swarm.service.githubRepositoriesReader(c.var.principal);
      if (!reader.ok) return reply(c, reader);
      if (cursor !== null && !/^\d{1,6}\.\d{1,6}$/.test(cursor))
        return reply(c, fail('invalid_request', 'Not a cursor'));
      const limited = await overLimit(c, 'swarm_repository_lookup');
      if (limited) return limited;
      return reply(c, await reader.value(cursor));
    });

    api.post('/github/connect', async (c) => {
      const body = await change(c, GitHubConnectBody);
      if (body instanceof Response) return body;
      return reply(c, await c.var.swarm.service.connectGitHub(c.var.principal, body));
    });

    api.post('/github/complete', async (c) => {
      const body = await change(c, GitHubSignInBody);
      if (body instanceof Response) return body;
      return reply(c, await c.var.swarm.service.completeGitHub(c.var.principal, body));
    });

    api.post('/github/disconnect', async (c) => {
      const body = await change(c, EmptyBody);
      if (body instanceof Response) return body;
      return reply(c, await c.var.swarm.service.disconnectGitHub(c.var.principal));
    });
  }

  api.post('/clients/:clientId/revoke', async (c) => {
    const body = await readBody(c, EmptyBody);
    if (body instanceof Response) return body;
    const id = ClientId.safeParse(c.req.param('clientId'));
    if (!id.success) return reply(c, fail('invalid_request', 'Not a client id'));
    return reply(c, await c.var.swarm.service.revokeClient(c.var.principal, id.data));
  });

  api.post('/clients/:clientId/allow', async (c) => {
    const body = await change(c, EmptyBody);
    if (body instanceof Response) return body;
    const id = ClientId.safeParse(c.req.param('clientId'));
    if (!id.success) return reply(c, fail('invalid_request', 'Not a client id'));
    return reply(c, await c.var.swarm.service.allowClient(c.var.principal, id.data));
  });

  api.all('*', (c) => apiError(c, 404, 'not_found', 'No such Swarm route'));

  api.onError((error, c) => {
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.swarm', 'request_failed', error);
    return apiError(c, 500, 'internal_error', 'The gateway could not complete this request');
  });

  app.route(SWARM_API_PATH, api);
}
