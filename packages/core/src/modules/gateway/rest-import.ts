import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import { CONNECTION_NAME, ConnectionStoreError } from '../../upstream/connection-model.js';
import {
  type CredentialDescription,
  CredentialError,
  describeCredential,
  parseCredential,
  type UpstreamCredential,
} from '../../upstream/credential.js';
import { redactUpstreamUrl, UpstreamUrlError } from '../../upstream/upstream-url.js';
import type { GatewayContext } from './context.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { type ApiEnv, apiError, parseBody } from './rest-helpers.js';

/**
 * Import of an MCP client configuration (`{"mcpServers": {...}}`, or VS Code's `{"servers": {...}}`)
 * with an explicit preview and apply. Only remote Streamable HTTP entries can become connections;
 * stdio entries are refused with a reason because the gateway never runs commands. Header values are
 * sealed by the credential vault like any other credential and are never echoed: the preview names
 * headers only. The plan is recomputed on apply, so a client-side preview is never trusted.
 */
export const MAX_IMPORT_ENTRIES = 50;
const MAX_SOURCE_NAME = 100;

const ImportBody = z
  .object({
    // Kept opaque here so schema errors never echo header values.
    config: z.unknown(),
    /** Apply only these entries (by their key in the config). */
    only: z.array(z.string().max(256)).max(MAX_IMPORT_ENTRIES).optional(),
  })
  .strict();

export interface ImportItem {
  /** The entry's key in the submitted config, shortened and stripped of control characters. */
  source: string;
  /** Connection name it maps to. */
  name: string | null;
  action: 'create' | 'skip' | 'refuse';
  reason?: string;
  message?: string;
  /** Stored form of the URL, with credential-like query values redacted. */
  url?: string;
  credential?: CredentialDescription;
  warnings: string[];
  /** Set by apply for a created connection. */
  id?: string;
}

interface Planned {
  item: ImportItem;
  /** Present only for `create`: what apply hands to the connection store. */
  create?: { name: string; url: string; credential: UpstreamCredential };
}

const STREAMABLE = new Set(['http', 'streamable-http', 'streamable_http', 'streamablehttp']);
/** `${VAR}`, `${env:VAR}`, `${input:id}` and similar placeholders a local client would substitute. */
const PLACEHOLDER = /\$\{[^}]*\}|\{\{[^}]*\}\}/;

class ConfigError extends Error {}

function displaySource(key: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
  const clean = key.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return clean.length > MAX_SOURCE_NAME ? `${clean.slice(0, MAX_SOURCE_NAME)}...` : clean;
}

/** Map a config key to a connection name: lower case, `[a-z0-9_-]`, starting with a letter, 32 max. */
export function connectionNameFor(key: string): string | null {
  let name = key
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (name && !/^[a-z]/.test(name)) name = `mcp-${name}`;
  name = name.slice(0, 32).replace(/[-_]+$/, '');
  return CONNECTION_NAME.test(name) ? name : null;
}

function serverEntries(config: unknown): [string, unknown][] {
  let value = config;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new ConfigError('config is not valid JSON');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError('config must be an object with an "mcpServers" (or "servers") object');
  }
  const record = value as Record<string, unknown>;
  const servers = record.mcpServers ?? record.servers;
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    throw new ConfigError('config must be an object with an "mcpServers" (or "servers") object');
  }
  const entries = Object.entries(servers);
  if (entries.length > MAX_IMPORT_ENTRIES)
    throw new ConfigError(`config lists more than ${MAX_IMPORT_ENTRIES} servers`);
  return entries;
}

const refuse = (item: ImportItem, reason: string, message: string): Planned => ({
  item: { ...item, action: 'refuse', reason, message },
});

/** Plan one entry without the cross-entry checks (names, limits). */
async function planEntry(gateway: GatewayContext, key: string, raw: unknown): Promise<Planned> {
  const item: ImportItem = { source: displaySource(key), name: connectionNameFor(key), action: 'create', warnings: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return refuse(item, 'invalid_entry', 'The entry is not an object');
  }
  const entry = raw as Record<string, unknown>;
  const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : undefined;
  if (entry.command !== undefined || type === 'stdio') {
    return refuse(
      item,
      'stdio_unsupported',
      'Local stdio servers start a command on your machine; the gateway never runs commands, so keep this entry in your local client',
    );
  }
  if (type === 'sse') {
    return refuse(
      item,
      'sse_unsupported',
      "The legacy SSE transport is not supported; use the server's Streamable HTTP endpoint",
    );
  }
  if (type !== undefined && !STREAMABLE.has(type)) {
    return refuse(item, 'unsupported_transport', 'Only remote Streamable HTTP servers can be imported');
  }
  const rawUrl = entry.url ?? entry.serverUrl ?? entry.httpUrl;
  if (typeof rawUrl !== 'string') return refuse(item, 'missing_url', 'The entry has no "url"');
  if (PLACEHOLDER.test(rawUrl)) {
    return refuse(
      item,
      'unresolved_variable',
      'The URL uses a variable only your local client can fill in; replace it with the real value',
    );
  }
  let url: string;
  let redactedParams: string[];
  try {
    ({ url, redactedParams } = redactUpstreamUrl(rawUrl));
  } catch (error) {
    if (error instanceof UpstreamUrlError) return refuse(item, 'invalid_url', error.message);
    throw error;
  }
  item.url = url;
  if (redactedParams.length > 0) {
    item.warnings.push(
      `Query parameters ${redactedParams.join(', ')} carry credentials and are not imported; send the secret as a header credential instead`,
    );
  }
  try {
    await assertPublicDestination(rawUrl, gateway.destinationPolicy);
  } catch (error) {
    if (error instanceof SafeFetchError) return refuse(item, error.code, error.message);
    throw error;
  }
  let credential: UpstreamCredential = { type: 'none' };
  if (entry.headers !== undefined) {
    const headers = entry.headers;
    if (
      typeof headers === 'object' &&
      headers !== null &&
      Object.values(headers).some((value) => typeof value === 'string' && PLACEHOLDER.test(value))
    ) {
      return refuse(
        item,
        'unresolved_variable',
        'A header value uses a variable only your local client can fill in; replace it with the real value or add the credential after import',
      );
    }
    try {
      credential = parseCredential(
        Object.keys(headers ?? {}).length > 0 ? { type: 'headers', headers } : { type: 'none' },
      );
    } catch (error) {
      if (error instanceof CredentialError) return refuse(item, error.code, error.message);
      throw error;
    }
  }
  item.credential = describeCredential(credential);
  if (entry.env !== undefined) item.warnings.push('"env" applies to local servers only and is ignored');
  if (entry.oauth !== undefined || entry.auth !== undefined) {
    item.warnings.push(
      'OAuth settings are not imported; after import, authorize with POST /api/v1/connections/{id}/oauth/start',
    );
  }
  if (!item.name) return refuse(item, 'invalid_name', 'The entry name cannot be turned into a connection name');
  return { item, create: { name: item.name, url: rawUrl, credential } };
}

/** The full plan: per-entry checks, then name collisions and the per-owner connection limit. */
async function plan(gateway: GatewayContext, owner: string, config: unknown, only?: readonly string[]) {
  const entries = serverEntries(config).filter(([key]) => !only || only.includes(key));
  const existing = new Set((await gateway.connections.list(owner)).map((connection) => connection.name));
  let room = MAX_CONNECTIONS_PER_OWNER - (await countConnections(gateway.db, owner));
  const seen = new Set<string>();
  const planned: Planned[] = [];
  for (const [key, raw] of entries) {
    let next = await planEntry(gateway, key, raw);
    const name = next.create?.name;
    if (name && existing.has(name)) {
      next = {
        item: {
          ...next.item,
          action: 'skip',
          reason: 'name_taken',
          message: `A connection named "${name}" already exists`,
        },
      };
    } else if (name && seen.has(name)) {
      next = refuse(next.item, 'duplicate_name', `Another entry in this config also maps to "${name}"`);
    } else if (name && room <= 0) {
      next = refuse(next.item, 'limit_reached', `You can have at most ${MAX_CONNECTIONS_PER_OWNER} connections`);
    }
    if (next.create) {
      seen.add(next.create.name);
      room -= 1;
    }
    planned.push(next);
  }
  return planned;
}

function summary(items: readonly ImportItem[]) {
  const count = (action: ImportItem['action']) => items.filter((item) => item.action === action).length;
  return { create: count('create'), skip: count('skip'), refuse: count('refuse') };
}

export function registerImportRoutes(api: Hono<ApiEnv>): void {
  api.post('/connections/import/preview', async (c) => {
    const body = await parseBody(c, ImportBody);
    if (!body.ok) return apiError(c, body.status, body.error, body.message);
    try {
      const items = (await plan(c.var.gateway, c.var.principal.subject, body.data.config, body.data.only)).map(
        (entry) => entry.item,
      );
      return c.json({ items, summary: summary(items) });
    } catch (error) {
      if (error instanceof ConfigError) return apiError(c, 400, 'invalid_config', error.message);
      throw error;
    }
  });

  api.post('/connections/import/apply', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.connection.import';
    const body = await parseBody(c, ImportBody);
    if (!body.ok) {
      await gateway.audit.record(principal, { action, outcome: 'denied', detail: { reason: body.error } });
      return apiError(c, body.status, body.error, body.message);
    }
    let planned: Planned[];
    try {
      planned = await plan(gateway, principal.subject, body.data.config, body.data.only);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      await gateway.audit.record(principal, { action, outcome: 'denied', detail: { reason: 'invalid_config' } });
      return apiError(c, 400, 'invalid_config', error.message);
    }
    const items: ImportItem[] = [];
    for (const { item, create } of planned) {
      if (!create) {
        items.push(item);
        continue;
      }
      try {
        const created = await gateway.connections.add(principal.subject, create);
        await gateway.audit.record(principal, {
          action: 'gateway.connection.add',
          outcome: 'success',
          target: created.id,
          detail: { source: 'import', authType: create.credential.type },
        });
        items.push({ ...item, id: created.id, url: created.url });
      } catch (error) {
        if (!(error instanceof ConnectionStoreError)) throw error;
        // Lost a race with a concurrent add, or the store refused it: report, never echo values.
        items.push({
          ...item,
          action: error.code === 'name_taken' ? 'skip' : 'refuse',
          reason: error.code,
          message: error.message,
        });
      }
    }
    const totals = summary(items);
    await gateway.audit.record(principal, { action, outcome: 'success', detail: totals });
    return c.json({
      items,
      summary: totals,
      next: 'New connections are pending; check each with POST /api/v1/connections/{id}/test',
    });
  });
}
