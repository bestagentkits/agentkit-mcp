import type { ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { SCOPES } from '../../auth/scopes.js';
import { traceOf } from '../../telemetry/tracer.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { createRateLimiter } from '../gateway/rate-limit.js';
import type { GatewayModule } from '../module.js';
import { explain, type SshErrorCode } from './errors.js';
import { fileRoute } from './files.js';
import { allowed, descriptions, inputs, invoke, tools } from './jobs.js';
import { expire } from './maintenance.js';
import { controls, manage } from './manage.js';
import { asError, check, context, limited } from './model.js';
import { operations, runner } from './runner.js';

/** The HTTP refusal. `message` also carries the next step, for clients that show only that. */
function refusal(code: SshErrorCode) {
  const { message, remediation } = explain(code);
  return { code, message: `${message} ${remediation}`, remediation };
}

export const sshModule: GatewayModule = {
  id: 'ssh',
  area: 'SSH hosts',
  description: 'Inspect registered servers, transfer scoped files and verify approved jobs through paired runners.',
  scopes: [
    SCOPES.sshDiscover,
    SCOPES.sshRun,
    SCOPES.sshRead,
    SCOPES.sshWrite,
    SCOPES.sshExport,
    SCOPES.sshManage,
    SCOPES.sshApprove,
  ],
  available(s) {
    if (!s.db || !s.config.dataEncryptionKeys || !s.audit.evidence)
      return { ok: false, reason: 'requires a database, audit evidence and encryption keys' };
    if (
      !s.config.enabledModules.includes('gateway') ||
      s.config.authMode !== 'required' ||
      !s.config.consoleOAuthClientId
    )
      return { ok: false, reason: 'requires gateway, required authentication and a console client' };
    return { ok: true };
  },
  registerTools(server, s, p) {
    if (p?.kind !== 'user' || p.scopes.includes(SCOPES.sshManage) || p.scopes.includes(SCOPES.sshApprove)) return;
    const ctx = context(s);
    for (const tool of tools) {
      if (!allowed(tool, p, !!ctx.storage)) continue;
      const readOnly = [
        'ssh_list_targets',
        'ssh_get_target',
        'ssh_get_job',
        'ssh_list_files',
        'ssh_read_file',
      ].includes(tool);
      server.registerTool(
        tool,
        {
          description: descriptions[tool],
          inputSchema: inputs[tool],
          outputSchema: z.looseObject({ status: z.string().optional(), jobId: z.string().optional() }),
          annotations: {
            readOnlyHint: readOnly,
            destructiveHint: !readOnly,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        async (input: unknown, request: ServerContext) => {
          const trace = traceOf(request.http?.authInfo);
          const traceId = trace?.root.context()?.traceId ?? crypto.randomUUID().replaceAll('-', '');
          const span = trace?.startSpan('ssh.authorize', 'internal');
          try {
            check(
              typeof p.grantId === 'string' && p.grantId.length > 0 && p.clientId !== p.subject,
              'authorization_grant_required',
            );
            if (!['ssh_list_targets', 'ssh_get_target', 'ssh_get_job', 'ssh_cancel_job'].includes(tool)) {
              const limit = await createRateLimiter(ctx.db, { now: Date.now }).checkAndConsume(p.subject, 'tool_call');
              if (!limit.ok) {
                span?.end('error');
                return toolError('rate_limited', 'Too many SSH jobs.', 'Wait before requesting another job.', {
                  retryable: true,
                  retryAfter: limit.retryAfter,
                });
              }
            }
            const answer = await invoke(ctx, p, tool, input, traceId, request.mcpReq.signal);
            span?.end('ok');
            return jsonResult(answer);
          } catch (e) {
            span?.end('error');
            const err = asError(e);
            await s.audit.record(p, {
              action: 'ssh.tool.call',
              outcome: err.status === 503 ? 'error' : 'denied',
              detail: { tool, code: err.code, traceId },
            });
            const { message, remediation, retryable } = explain(err.code);
            return toolError(err.code, message, remediation, { retryable });
          }
        },
      );
    }
  },
  registerRoutes(app, s) {
    const ctx = context(s);
    const prefix = '/api/v1/ssh';
    app.use(`${prefix}/*`, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      try {
        await next();
      } catch (e) {
        const err = asError(e);
        return c.json(refusal(err.code), err.status);
      }
    });
    for (const op of operations)
      app.post(`${prefix}/runner/${op}`, async (c) => {
        try {
          return c.json(await runner(ctx, op, c.req.raw));
        } catch (e) {
          const err = asError(e);
          return c.json(refusal(err.code), err.status);
        }
      });
    async function serve(req: Request, op: string, artifactId?: string) {
      const p = await s.authenticate(req);
      if (p instanceof Response) return p;
      try {
        check(
          p.kind === 'user' && typeof p.grantId === 'string' && p.grantId.length > 0 && p.clientId !== p.subject,
          'authorization_grant_required',
        );
        if (!['overview', 'revoke', 'runners'].includes(op)) {
          const limit = await createRateLimiter(ctx.db, { now: Date.now }).checkAndConsume(
            p.subject,
            op === 'files' ? 'artifact_transfer' : 'api_mutation',
          );
          if (!limit.ok)
            return Response.json(
              { code: 'rate_limited', message: 'Too many requests. Wait, then try again.' },
              { status: 429, headers: { 'Retry-After': String(limit.retryAfter) } },
            );
        }
        if (op === 'files') return await fileRoute(ctx, p, req, artifactId);
        await expire(ctx.db, p.subject, ctx.issuer);
        const body = req.method === 'GET' ? {} : JSON.parse(new TextDecoder().decode(await limited(req, 16384)));
        return Response.json(await manage(ctx, p, op, body), { headers: { 'Cache-Control': 'no-store' } });
      } catch (e) {
        const err = asError(e);
        await s.audit.record(p, {
          action: `ssh.${op}`,
          outcome: err.status === 503 ? 'error' : 'denied',
          detail: { code: err.code },
        });
        return Response.json(refusal(err.code), { status: err.status });
      }
    }
    app.get(prefix, (c) => serve(c.req.raw, 'overview'));
    for (const op of Object.keys(controls)) app.post(`${prefix}/${op}`, (c) => serve(c.req.raw, op));
    app.post(`${prefix}/files`, (c) => serve(c.req.raw, 'files'));
    app.get(`${prefix}/files/:artifactId`, (c) => serve(c.req.raw, 'files', c.req.param('artifactId')));
  },
};
