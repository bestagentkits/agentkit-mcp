import { describe, expect, it } from 'vitest';
import { decodeHeaderValue, HEADER_MISMATCH, inspectMcpRequest, MCP_MAX_REQUEST_BYTES } from '../src/mcp-request.js';

const URL_ = 'https://gw.test/mcp';
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('decodeHeaderValue', () => {
  it('returns a plain value unchanged and decodes the Base64 sentinel as UTF-8', () => {
    expect(decodeHeaderValue('get_weather')).toBe('get_weather');
    const utf8 = btoa(String.fromCharCode(...new TextEncoder().encode('Hello, 世界')));
    expect(decodeHeaderValue(`=?base64?${utf8}?=`)).toBe('Hello, 世界');
  });

  it('refuses a malformed sentinel or bytes that are not UTF-8', () => {
    expect(decodeHeaderValue('=?base64?not base64?=')).toBeUndefined();
    expect(decodeHeaderValue('=?base64?abc')).toBeUndefined();
    expect(decodeHeaderValue(`=?base64?${btoa('\xff\xfe')}?=`)).toBeUndefined();
  });
});

describe('inspectMcpRequest', () => {
  it('takes the method, tool name and revision from the body, not from the headers', async () => {
    const request = post(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {}, _meta: MODERN_META } },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'echo' },
    );
    const inspected = await inspectMcpRequest(request);
    expect('facts' in inspected && inspected.facts).toMatchObject({
      route: 'modern',
      method: 'tools/call',
      toolName: 'echo',
      protocolVersion: '2026-07-28',
    });
    // The original request stays readable for the SDK.
    expect(request.bodyUsed).toBe(false);
  });

  it('leaves 2026-era header validation to the SDK and refuses a disagreeing legacy header itself', async () => {
    const modern = await inspectMcpRequest(
      post(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_META } },
        { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' },
      ),
    );
    // The SDK classifier rejects this one; the gateway does not answer it twice.
    expect('facts' in modern && modern.facts.route).toBe('reject');

    const legacy = await inspectMcpRequest(
      post({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }, { 'mcp-method': 'tools/call' }),
    );
    expect('refusal' in legacy).toBe(true);
    if (!('refusal' in legacy)) return;
    expect(legacy.refusal.status).toBe(400);
    expect(await legacy.refusal.json()).toMatchObject({ id: 7, error: { code: HEADER_MISMATCH } });
  });

  it('ignores Mcp-Name on a legacy method that carries no name', async () => {
    const inspected = await inspectMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { 'mcp-name': 'anything' }),
    );
    expect('facts' in inspected).toBe(true);
  });

  it('leaves an oversized, empty or invalid body to the SDK without parsing it', async () => {
    for (const body of ['{not json', '', 'x'.repeat(MCP_MAX_REQUEST_BYTES + 1)]) {
      const inspected = await inspectMcpRequest(post(body));
      expect('facts' in inspected && inspected.facts.parsedBody).toBeUndefined();
    }
  });

  it('reads trace context from a single request _meta first, else from the HTTP headers', async () => {
    const parent = '00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01';
    const header = '00-11111111111111111111111111111111-2222222222222222-01';
    const fromMeta = await inspectMcpRequest(
      post(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { traceparent: parent, tracestate: 'a=1' } } },
        { traceparent: header, tracestate: 'b=2' },
      ),
    );
    expect('facts' in fromMeta && fromMeta.facts.trace).toEqual({ traceparent: parent, tracestate: 'a=1' });
    const fromHeaders = await inspectMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { traceparent: header, tracestate: 'b=2' }),
    );
    expect('facts' in fromHeaders && fromHeaders.facts.trace).toEqual({ traceparent: header, tracestate: 'b=2' });
  });
});
