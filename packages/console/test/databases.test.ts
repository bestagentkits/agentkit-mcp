import type { ConnectionView, ToolDetail } from '@agentkit-mcp/core/console-api';
import { describe, expect, it, vi } from 'vitest';
import { equalityFilters, runDatabaseRead } from '../src/app/database-query.js';
import {
  ADVANCED,
  canRun,
  databaseLink,
  databaseSection,
  databaseSelection,
  isManaged,
  namedObjects,
  operationNameValid,
  projectedFields,
} from '../src/app/databases.js';
import { startingPreset } from '../src/app/pages/database-setup-model.js';
import { ADD_PATH, DATABASE_ADD_PATH, keepPrefill, takePrefill } from '../src/app/prefill.js';
import { parseRoute } from '../src/app/router.js';

const connection = {
  id: 'id1',
  name: 'orders',
  kind: 'database',
  url: 'https://managed-database.invalid/mcp',
  enabled: true,
} as ConnectionView;
const tool: ToolDetail = {
  title: null,
  description: null,
  annotations: null,
  view: null,
  viewLinkChanged: false,
  pendingUpdate: null,
  changeReasons: null,
  revision: 1,
  discoveredAt: 1,
  connectionId: 'id1',
  name: 'order_status',
  state: 'active',
  risk: 'read',
  enabled: true,
  hold: null,
  approvedFingerprint: 'v1',
  fingerprint: 'v1',
  inputSchema: {},
  outputSchema: { properties: { rows: { items: { properties: { status: { type: ['string', 'null'] } } } } } },
};

describe('Databases', () => {
  it('has a separate route for setup and shareable workspace links', () => {
    expect(parseRoute('/console/databases')).toEqual({ page: 'databases' });
    expect(parseRoute('/console/databases/new')).toEqual({ page: 'database_new' });
    expect(parseRoute('/console/databases/other')).toEqual({ page: 'not_found' });
    expect(Object.keys(ADVANCED)).toEqual(['schema', 'permissions', 'activity']);
    expect(databaseSection('toString')).toBe('connections');
    expect(databaseSection('activity')).toBe('activity');
    expect(databaseLink('id&1', 'playground', 'one&two')).toBe(
      '/console/databases?database=id%261&tab=playground&tool=one%26two',
    );
  });
  it('chooses only databases, and never switches an unavailable link to another source', () => {
    const list = [{ ...connection, kind: 'rest' as const, id: 'rest' }, connection];
    expect(databaseSelection(list, null)).toEqual(connection);
    expect(databaseSelection(list, 'rest')).toBeUndefined();
    expect(databaseSelection(list, 'deleted')).toBeUndefined();
    expect(isManaged(connection)).toBe(true);
    expect(isManaged({ ...connection, url: 'https://runner.example/mcp' })).toBe(false);
  });
  it('reads published schemas and excludes unsafe operation names', () => {
    expect(projectedFields(tool)).toEqual({ status: 'string / null' });
    expect(
      namedObjects([
        { ...tool, name: 'db_find', inputSchema: { properties: { object: { enum: ['orders', 'orders', true] } } } },
      ]),
    ).toEqual(['orders']);
    expect(operationNameValid('order_status')).toBe(true);
    for (const name of ['db_select', '__proto__', 'orders/list', 'constructor'])
      expect(operationNameValid(name)).toBe(false);
  });
  it('validates equality filters before dispatch', () => {
    expect(equalityFilters('')).toEqual({});
    expect(equalityFilters('{"n":4,"email":"a","ok":true}')).toEqual({ n: 4, email: 'a', ok: true });
    for (const value of [
      'not json',
      '[]',
      '{"a":null}',
      '{"a":[]}',
      '{"a":{"nested":1}}',
      '{"__proto__":"yes"}',
      '{"a":1e999}',
    ]) {
      expect(equalityFilters(value)).toBeNull();
    }
  });
});

const request = {
  connection,
  tool,
  token: 'example-only',
  subject: 'owner',
  signal: new AbortController().signal,
  args: { n: 2 },
};
const principal = { subject: 'owner', scopes: ['mcp:discover', 'mcp:invoke'] };
const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
const identity = () => rpc({ structuredContent: { principal } });
describe('one-shot MCP reads', () => {
  it('sends no request for a held, changed, disabled, foreign or non-read tool', async () => {
    const send = vi.fn();
    for (const item of [
      { ...tool, hold: 'connection' as const },
      { ...tool, fingerprint: 'v2' },
      { ...tool, enabled: false },
      { ...tool, risk: 'write' },
    ]) {
      expect(canRun(item)).toBe(false);
      expect((await runDatabaseRead({ ...request, tool: item }, send)).kind).toBe('error');
    }
    await runDatabaseRead({ ...request, tool: { ...tool, connectionId: 'other' } }, send);
    await runDatabaseRead({ ...request, connection: { ...connection, enabled: false } }, send);
    await runDatabaseRead({ ...request, connection: { ...connection, kind: 'rest' } }, send);
    expect(send).not.toHaveBeenCalled();
  });
  it('stops at server_info for other owners and grants missing either scope', async () => {
    for (const value of [
      { ...principal, subject: 'other' },
      { ...principal, scopes: ['mcp:discover'] },
      { ...principal, scopes: ['mcp:invoke'] },
    ]) {
      const send = vi.fn(async () => rpc({ structuredContent: { principal: value } }));
      expect((await runDatabaseRead(request, send)).kind).toBe('error');
      expect(send).toHaveBeenCalledOnce();
    }
  });
  it('uses same-origin MCP without cookies or retries and binds the reviewed fingerprint', async () => {
    const rows = [{ status: 'shipped' }];
    const trace = '1234567890abcdef1234567890abcdef';
    const send = vi.fn(async (path: string, options: RequestInit) => {
      expect(path).toBe('/mcp');
      expect(options).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        mode: 'same-origin',
      });
      const headers = new Headers(options.headers);
      expect(headers.get('authorization')).toBe('Bearer example-only');
      expect(headers.get('mcp-protocol-version')).toBe('2026-07-28');
      expect(headers.get('mcp-method')).toBe('tools/call');
      expect(options.body).not.toContain('example-only');
      const body = JSON.parse(String(options.body));
      expect(body.params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28');
      expect(body.params.name).toBe(headers.get('mcp-name'));
      if (body.params.name === 'server_info') return identity();
      expect(body.params.name).toBe('mcp_call_tool');
      expect(body.params.arguments).toEqual({
        server: 'orders',
        tool: 'order_status',
        fingerprint: 'v1',
        arguments: { n: 2 },
        approvalId: 'ok-1',
      });
      const stream = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { structuredContent: { rows }, _meta: { traceId: trace, invocationId: 'call-1' } },
      });
      return new Response(`event: message\ndata: ${stream}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    expect(await runDatabaseRead({ ...request, approvalId: 'ok-1' }, send)).toEqual({
      kind: 'read',
      data: { rows },
      invocation: 'call-1',
      trace,
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('only returns the approval id, never an arbitrary upstream URL', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(identity())
      .mockResolvedValueOnce(
        rpc({
          structuredContent: {
            status: 'approval_required',
            approvalId: 'request-1',
            approvalUrl: 'https://untrusted.example',
          },
        }),
      );
    expect(await runDatabaseRead(request, send)).toEqual({ kind: 'approval', id: 'request-1' });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('hides upstream error content and redirects from results', async () => {
    for (const response of [
      rpc({ isError: true, content: [{ type: 'text', text: 'private value' }] }),
      new Response('private value', { status: 403 }),
      new Response('private value'),
    ]) {
      const send = vi.fn().mockResolvedValueOnce(identity()).mockResolvedValueOnce(response);
      const result = await runDatabaseRead(request, send);
      expect(result.kind).toBe('error');
      expect(JSON.stringify(result)).not.toContain('private value');
    }
  });

  it('starts setup on the connector a link asks for, falling back to the runner', () => {
    expect(startingPreset(['postgres', 'supabase'], 'supabase').preset.label).toBe('Supabase');
    expect(startingPreset(['postgres'], null).preset.label).toBe('PostgreSQL');
    expect(startingPreset(['postgres'], 'oracle').preset.label).toBe('PostgreSQL');
    expect(startingPreset(['postgres'], 'runner')).toMatchObject({ preset: { engine: 'runner' }, unavailable: null });
    expect(startingPreset(['postgres'], 'mysql')).toMatchObject({
      preset: { engine: 'runner' },
      unavailable: 'MySQL',
    });
  });

  it('keeps a filled link through sign-in for its own page only, once', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
    const none = new URLSearchParams();
    keepPrefill(DATABASE_ADD_PATH, '?engine=mysql&name=reporting', 1000);
    expect(takePrefill(none, DATABASE_ADD_PATH, 2000).get('name')).toBe('reporting');
    expect(takePrefill(none, DATABASE_ADD_PATH, 2000).get('name')).toBeNull();
    keepPrefill(DATABASE_ADD_PATH, '?engine=mysql', 1000);
    expect(takePrefill(none, ADD_PATH, 2000).get('engine')).toBeNull();
    keepPrefill(ADD_PATH, '?url=mcp.example.test', 1000);
    expect(takePrefill(none, ADD_PATH, 1000 + 16 * 60_000).get('url')).toBeNull();
    keepPrefill('/console/settings', '?name=x', 1000);
    expect(stored.size).toBe(0);
    vi.unstubAllGlobals();
  });
});
