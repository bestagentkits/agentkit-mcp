import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { scrubCredentialText } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { isSensitiveParamName } from '../../net/redact-url.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { CONNECTION_NAME, type UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { profileAllowsConnection } from './profile-store.js';
import { consumeToolCall } from './rate-limit.js';
import { SETUP_PATH } from './run-setup.js';

/**
 * `mcp_add_server`: an agent proposes a new MCP server, database or SSH host, and the owner confirms
 * it on the console page the answer links to. The tool stores nothing, connects to nothing and takes
 * no credential; the link carries only what the form may be filled with (ADR 0088).
 */

/** The console pages that add each kind; `url`, `name` and `engine` are offered as query parameters. */
export const ADD_SERVER_PATH = '/console/connections/new';
export const ADD_DATABASE_PATH = '/console/databases/new';
export const ADD_SSH_PATH = '/console/ssh';
const DATABASE_ENGINES = ['postgres', 'supabase', 'mysql', 'mongodb', 'd1', 'sqlite'] as const;
const MAX_URL_CHARS = 2048;
/** A name a person would say: letters, digits, spaces, "_", "." and "-". */
const PLAIN_NAME = /^[\p{L}\p{M}\p{N} _.-]+$/u;

export const AddServerInput = z
  .object({
    type: z.enum(['server', 'database', 'ssh']).optional().describe('Default: server, or database with engine'),
    url: z.string().max(MAX_URL_CHARS).optional().describe('MCP server URL (server only), without any key in it'),
    name: z.string().max(64).optional().describe('Short name for it'),
    engine: z.enum(DATABASE_ENGINES).optional().describe('For a database'),
  })
  .strict();

type AddInput = z.infer<typeof AddServerInput>;

const origin = (ctx: GatewayContext): string => new URL(ctx.config.resourceUrl).origin;

function pageUrl(ctx: GatewayContext, path: string, query: Record<string, string | undefined>): string {
  const url = new URL(path, origin(ctx));
  for (const [key, value] of Object.entries(query)) if (value) url.searchParams.set(key, value);
  return url.href;
}

function refused(code: string, message: string, remediation: string, field: string): CallToolResult {
  return toolError(code, message, remediation, { retryable: false, field });
}

/** A connection name made from free text; empty when nothing usable is left. */
function slug(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replaceAll('đ', 'd')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32)
    .replace(/[-_]+$/, '');
}

/** The first label of a host that says something about it: `mcp.linear.app` names `linear`. */
function hostName(url: URL): string {
  if (/^[\d.]+$|^\[/.test(url.hostname)) return 'server';
  const labels = url.hostname.split('.').filter((label) => !['mcp', 'api', 'www'].includes(label));
  return slug(labels[0] ?? '') || 'server';
}

function freeName(base: string, connections: readonly UpstreamConnection[]): string {
  const taken = new Set(connections.map((connection) => connection.name));
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 31 - String(n).length)}-${n}`;
  return name;
}

/** The name asked for, as a connection name; a refusal when it is not a plain name. Never echoed. */
function requestedName(name: string | undefined): string | undefined | CallToolResult {
  if (name === undefined || name.trim() === '') return undefined;
  const made = PLAIN_NAME.test(name) && scrubCredentialText(name, []) === name ? slug(name) : '';
  return CONNECTION_NAME.test(made)
    ? made
    : refused(
        'invalid_name',
        'name must be a short plain name, not an address, connection string or key',
        'Repeat with a name such as "shop" (letters, digits, spaces, "-", "_"), or without name.',
        'name',
      );
}

const comparable = (url: string): string => (URL.parse(url)?.href ?? url).replace(/\/+$/, '');

function connected(ctx: GatewayContext, connection: UpstreamConnection): CallToolResult {
  const ready = connection.enabled && connection.status === 'connected';
  return jsonResult({
    status: 'already_connected',
    name: connection.name,
    state: connection.enabled ? connection.status : 'disabled',
    ...(ready ? {} : { setupUrl: `${origin(ctx)}${SETUP_PATH}/${connection.name}` }),
    next: ready
      ? 'Nothing to add: find its tools with mcp_search_tools.'
      : 'Give the user setupUrl to finish it, then check with mcp_diagnose.',
  });
}

function confirm(type: string, name: string | undefined, setupUrl: string, check: string): CallToolResult {
  return jsonResult({
    status: 'confirm_in_console',
    type,
    ...(name ? { name } : {}),
    setupUrl,
    next: `Nothing is added yet. Give the user setupUrl to open signed in to the console: they confirm and type any key or password there, never in this chat. Then check with ${check}.`,
  });
}

async function addServer(ctx: GatewayContext, input: AddInput, visible: UpstreamConnection[]) {
  const form = pageUrl(ctx, ADD_SERVER_PATH, {});
  const bad = (message: string) =>
    refused('invalid_url', message, `Use the server's plain https URL, or let the user add it at ${form}.`, 'url');
  if (input.url === undefined) return bad('url is required to add a server');
  const url = URL.parse(input.url.trim());
  if (!url) return bad('url is not a valid URL');
  if (url.username || url.password) return bad('url must not contain a user name or password');
  if (url.hash) return bad('url must not contain a "#" part');
  // Query values are checked one by one: scrubbing a whole URL re-encodes a harmless query.
  const bare = new URL(url);
  bare.search = '';
  const texts = [bare.href, ...url.searchParams.values()];
  const secret = texts.some((text) => scrubCredentialText(text, []) !== text);
  if (secret || [...url.searchParams.keys()].some(isSensitiveParamName)) {
    return bad('url looks like it carries a key or token; the key is entered in the console, not sent by you');
  }
  try {
    await assertPublicDestination(url, ctx.destinationPolicy);
  } catch (error) {
    if (!(error instanceof SafeFetchError)) throw error;
    return refused(error.code, error.message, 'Use a public https URL of an MCP server.', 'url');
  }
  const name = requestedName(input.name);
  if (typeof name === 'object') return name;
  const existing = visible.find(
    (connection) => connection.kind === 'mcp' && comparable(connection.url) === comparable(url.href),
  );
  if (existing) return connected(ctx, existing);
  const free = freeName(name ?? hostName(url), visible);
  return confirm(
    'server',
    free,
    pageUrl(ctx, ADD_SERVER_PATH, { url: url.href, name: free }),
    'mcp_list_servers, then mcp_diagnose',
  );
}

function addOther(
  ctx: GatewayContext,
  type: 'database' | 'ssh',
  input: AddInput,
  visible: UpstreamConnection[],
): CallToolResult {
  if (input.url !== undefined) {
    return refused(
      'invalid_request',
      `Send no url or connection string for ${type === 'ssh' ? 'an SSH host' : 'a database'}`,
      'Repeat with only type, name and (for a database) engine; the user types the rest in the console.',
      'url',
    );
  }
  const name = requestedName(input.name);
  if (typeof name === 'object') return name;
  if (type === 'database') {
    const existing = visible.find((connection) => connection.kind === 'database' && connection.name === name);
    if (existing) return connected(ctx, existing);
    return confirm(
      type,
      name,
      pageUrl(ctx, ADD_DATABASE_PATH, { engine: input.engine, name }),
      'mcp_list_servers, then mcp_diagnose',
    );
  }
  const { enabledModules, authMode, consoleOAuthClientId } = ctx.config;
  if (!enabledModules.includes('ssh') || authMode !== 'required' || !consoleOAuthClientId) {
    return toolError(
      'unavailable',
      'SSH is not turned on for this gateway',
      'Ask the operator of this gateway to enable the ssh module.',
      { retryable: false },
    );
  }
  return confirm(
    type,
    name,
    pageUrl(ctx, ADD_SSH_PATH, { name }),
    'ssh_list_targets, once the user added the host and allowed this app to use it',
  );
}

/** Register `mcp_add_server` for a person's agent on a gateway that serves the console. */
export function registerAddServerTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  server.registerTool(
    'mcp_add_server',
    {
      title: 'Add a server, database or SSH host',
      description:
        'When the user wants to connect an MCP server (url), a database (engine) or SSH (type ssh): answers a console ' +
        'link where they confirm. Send no password, key or connection string.\n\n' +
        'Nothing is stored or connected by this call. status already_connected: it is there. status ' +
        'confirm_in_console: give the user setupUrl, then check as next says. They type any secret on that page.',
      inputSchema: AddServerInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, request) =>
      guarded(async () => {
        const ctx = await load();
        // Each call may look a host name up.
        const limited = await consumeToolCall(ctx, principal, {
          action: 'gateway.connection.propose',
          signal: request.mcpReq.signal,
        });
        if (limited) return limited;
        const [connections, profile] = await Promise.all([
          ctx.connections.list(principal.subject),
          ctx.profiles.effective(principal.subject),
        ]);
        const visible = connections.filter((connection) => profileAllowsConnection(profile, connection.id));
        const type = input.type ?? (input.engine ? 'database' : 'server');
        return type === 'server' ? addServer(ctx, input, visible) : addOther(ctx, type, input, visible);
      }),
  );
}
