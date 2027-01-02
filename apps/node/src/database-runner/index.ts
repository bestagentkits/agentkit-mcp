import { createHash, timingSafeEqual } from 'node:crypto';
import { type CallToolResult, createMcpHandler, McpServer, readRequestBody } from '@modelcontextprotocol/server';
import { readDatabase, statementOnDatabase, writeDatabase } from '../databases/driver.js';
import { DatabaseError, type DatabaseResult, MAX_BYTES, RAW_TIMEOUT, TIMEOUT } from '../databases/plan.js';
import { catalogFor, type RunnerTool } from './catalog.js';
import { parseConfig, type RunnerConfig } from './config.js';

const messages = {
  schema_changed: 'Ask the owner to verify the schema and refresh the approved tool.',
  query_timeout: 'The database timed out and nothing was changed. Narrow the request before retrying.',
  cancelled: 'Cancelled. Nothing was changed.',
  invalid_query: 'Use the approved parameters and fields shown by the tool.',
  invalid_source: 'Ask the owner to verify the registered source.',
  result_too_large: 'Request fewer fields or a smaller limit.',
  query_failed: 'The database request failed and nothing was changed. Ask the owner to check the connection.',
  too_many_rows: 'More rows match than limit allows, so nothing changed. Add filters, or raise limit (at most 200).',
  write_refused: 'The database refused the write. Nothing changed.',
  statement_failed: 'The database rejected the statement.',
  write_uncertain:
    'The write may or may not have been applied. Read the rows before deciding whether to send it again.',
  source_busy: 'The runner is busy. Wait before retrying.',
  not_found: 'No such tool is available.',
};

/** Fixed words for why a database refused a write, never its own text. */
const refused: Record<string, string> = {
  unique: 'a unique value already exists',
  required: 'a required column has no value',
  foreign_key: 'it breaks a link between tables',
  check: 'a value breaks a rule of the table',
  permission: 'the database login may not write here',
  value: 'a value has the wrong format or is too long (dates as YYYY-MM-DD HH:MM:SS)',
  locked: 'the rows are locked by another write; try again',
  read_only: 'this database is read-only',
  not_a_table: 'only tables can be written, not views',
};

function fail(code: keyof typeof messages, reason?: string, detail?: string): CallToolResult {
  const why =
    code === 'write_refused' && reason && Object.hasOwn(refused, reason)
      ? ` Reason: ${refused[reason]}.`
      : code === 'statement_failed' && detail
        ? ` ${detail}`
        : '';
  const error = { code, message: messages[code] + why, retryable: code === 'source_busy' };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }], structuredContent: { error } };
}

function answer(result: Record<string, unknown>): CallToolResult {
  const response = { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
  // Include both representations. Never return half a row or an implicit artifact.
  return Buffer.byteLength(JSON.stringify(response)) <= MAX_BYTES ? response : fail('result_too_large');
}

const elapsed = (start: number) => Math.min(60_000, Math.max(0, Math.round(performance.now() - start)));

/** Drivers project and validate values at the source. Keep only complete rows that fit
 * both the structured MCP result and its escaped JSON text fallback. Leave room for
 * metadata and the envelope. answer() independently checks the final byte length. */
function fitRows(result: DatabaseResult): DatabaseResult {
  let available = MAX_BYTES - 1024;
  for (const [index, row] of result.rows.entries()) {
    const json = JSON.stringify(row);
    // Two surrounding quotes in the escaped representation cover the two commas.
    available -= Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json));
    if (available < 0) {
      if (index === 0) throw new DatabaseError('result_too_large');
      return { rows: result.rows.slice(0, index), truncated: true };
    }
  }
  return result;
}

/** One static target. A new handler replaces the old one when the operator rotates its configuration. */
function executor(config: RunnerConfig) {
  let active = 0;
  return async (tool: RunnerTool, args: unknown, signal: AbortSignal): Promise<CallToolResult> => {
    const started = performance.now();
    let action: ReturnType<RunnerTool['prepare']>;
    try {
      action = tool.prepare(args);
    } catch {
      return fail('invalid_query');
    }
    if ('metadata' in action) return answer(action.metadata);
    if (active >= 2) return fail('source_busy');
    if (signal.aborted) return fail('cancelled');
    active++;
    const raw = tool.tool.name === 'db_query' || tool.tool.name === 'db_execute';
    const deadline = AbortSignal.timeout(raw ? RAW_TIMEOUT : TIMEOUT);
    try {
      const combined = AbortSignal.any([signal, deadline]);
      const ready = 'live' in action ? await action.live(combined) : action;
      if ('metadata' in ready) return answer(ready.metadata);
      const prepareMs = elapsed(started);
      const executing = performance.now();
      if ('write' in ready || 'statement' in ready) {
        const change =
          'write' in ready
            ? await writeDatabase(config.source, ready.write, combined)
            : await statementOnDatabase(config.source, ready.statement, combined);
        // A finished write is reported as finished, even when it ended at the deadline.
        const { truncated = false, ...done } = change as { truncated?: boolean; rows?: unknown[] };
        return answer({
          ...done,
          meta: {
            returned: done.rows?.length ?? 0,
            version: ready.version,
            truncated,
            prepareMs,
            executionMs: elapsed(executing),
            filteringMs: 0,
            queueMs: 0,
          },
        });
      }
      const result = await readDatabase(config.source, ready.plan, combined);
      const executionMs = elapsed(executing);
      if (deadline.aborted) return fail('query_timeout');
      if (signal.aborted) return fail('cancelled');
      const filtering = performance.now();
      const { rows, truncated } = fitRows(result);
      return answer({
        rows,
        meta: {
          returned: rows.length,
          truncated,
          version: ready.version,
          // Reads have no stable sort key. Narrow a truncated query instead of resuming it.
          nextCursor: null,
          prepareMs,
          executionMs,
          filteringMs: elapsed(filtering),
          queueMs: 0, // Admission rejects immediately when all slots are busy.
        },
      });
    } catch (error) {
      const known = error instanceof DatabaseError && Object.hasOwn(messages, error.code);
      if (known && ['write_uncertain', 'write_refused', 'too_many_rows', 'statement_failed'].includes(error.code))
        return fail(error.code, error.reason, error.detail);
      if (deadline.aborted) return fail('query_timeout');
      return fail(known ? error.code : 'query_failed');
    } finally {
      active--;
    }
  };
}

function buildServer(catalog: Map<string, RunnerTool>, execute: ReturnType<typeof executor>, request: Request) {
  const server = new McpServer(
    { name: 'agentkit-database-runner', version: '1.0.0' },
    {
      capabilities: { tools: { listChanged: false } },
      cacheHints: {
        'server/discover': { ttlMs: 0, cacheScope: 'private' },
        'tools/list': { ttlMs: 0, cacheScope: 'private' },
      },
    },
  );
  server.server.setRequestHandler('tools/list', async () => ({ tools: [...catalog.values()].map((t) => t.tool) }));
  server.server.setRequestHandler('tools/call', async ({ params }, context) => {
    const tool = catalog.get(params.name);
    if (!tool) return fail('not_found');
    if (request.headers.get('x-agentkit-database-revision') !== tool.revision) return fail('schema_changed');
    return execute(tool, params.arguments ?? {}, AbortSignal.any([request.signal, context.mcpReq.signal]));
  });
  return server;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Private, server-to-server Streamable HTTP. The caller must be the configured gateway.
 * Only the locally provisioned credential selects a tenant. No forwarded client identity
 * or caller-controlled query parameter can choose a different route.
 */
export function createDatabaseRunner(input: unknown): (request: Request) => Promise<Response> {
  return serveRunner(parseConfig(input));
}

/** Internal entrypoint for validated, owner-bound configurations. */
export function serveRunner(config: RunnerConfig): (request: Request) => Promise<Response> {
  const grants = config.grants.map((grant) => ({ key: digest(grant.bearer), catalog: catalogFor(config, grant) }));
  const execute = executor(config);
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== '/mcp' || url.search) return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    if (request.headers.has('origin') || request.headers.get('x-agentkit-database') !== '1')
      return new Response(null, { status: 403 });
    const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!bearer) return new Response(null, { status: 401 });
    const key = digest(bearer);
    let catalog: Map<string, RunnerTool> | undefined;
    for (const grant of grants) if (timingSafeEqual(key, grant.key)) catalog = grant.catalog;
    if (!catalog) return new Response(null, { status: 401 });
    // One call per request keeps gateway auditing, approval and dispatch in lockstep.
    let body: unknown;
    try {
      const read = await readRequestBody(request, 64 * 1024);
      if (read.tooLarge) return new Response(null, { status: 413 });
      body = JSON.parse(read.text);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return new Response(null, { status: 400 });
    const authorized = catalog;
    const handler = createMcpHandler(() => buildServer(authorized, execute, request), {
      legacy: 'stateless',
      maxSubscriptions: 0,
    });
    try {
      const response = await handler.fetch(request, { parsedBody: body });
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', 'private, no-store');
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return new Response(null, { status: 500 });
    }
  };
}
