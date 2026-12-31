import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { invokeTool } from './invoke-tool.js';
import { notFound, ownedConnection } from './rest-connections.js';
import { type ApiContext, type ApiEnv, apiError, readBody } from './rest-helpers.js';
import { approverOf } from './rest-tools.js';

export const OperationSend = z
  .object({
    /** The operation's arguments by name, as a tool call takes them. */
    arguments: z.record(z.string(), z.unknown()).default({}),
    /** An environment by name; the active one when absent. */
    environment: z.string().min(1).max(64).optional(),
  })
  .strict();

/** The answer of the governed call, as one object whether it ran or was refused. */
function answerOf(result: CallToolResult): Record<string, unknown> {
  if (result.structuredContent) return result.structuredContent as Record<string, unknown>;
  const [first] = result.content;
  const text = first?.type === 'text' ? first.text : '';
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { body: text };
  }
}

/**
 * Send one operation from the console and show the whole answer (ADR 0085). Only the owner signed in
 * to the gateway's own console may: it is the same governed call an agent makes, except that a rule
 * asking for approval is answered by the person pressing Send.
 */
export function registerSendRoute(api: Hono<ApiEnv>): void {
  api.post('/connections/:id/operations/:name/send', async (c: ApiContext) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, OperationSend);
    if (body instanceof Response) return body;
    const approver = approverOf(c);
    if (!approver.consoleClientId || approver.clientId !== approver.consoleClientId) {
      return apiError(c, 403, 'person_only', "Sending is for the owner signed in to this gateway's console");
    }
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    if (connection.kind !== 'rest') {
      return apiError(c, 400, 'invalid_request', 'Sending is for REST collections only');
    }
    // The fields of a request the governed path reads; a console send has no MCP session.
    const request = { mcpReq: { signal: c.req.raw.signal, requestState: () => undefined } } as unknown as ServerContext;
    const started = gateway.now();
    const result = await invokeTool(
      gateway,
      principal,
      {
        server: connection.name,
        tool: c.req.param('name') ?? '',
        arguments: body.arguments,
        ...(body.environment ? { rest: { environment: body.environment } } : {}),
      },
      request,
      { byPerson: true },
    );
    return c.json({ ok: result.isError !== true, durationMs: gateway.now() - started, result: answerOf(result) });
  });
}
