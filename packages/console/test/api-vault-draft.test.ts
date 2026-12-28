import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { importReview, requestFor } from '../src/app/api-vault-draft.js';

function recorder() {
  const calls: { url: string; method?: string | undefined; body: unknown }[] = [];
  const client = createClient({
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json({});
    },
  });
  return { client, calls };
}
function fields(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.append(key, value);
  return data;
}

describe('API Vault draft editor', () => {
  it('tests a REST template and sends exactly that template on confirmation, never the live endpoint', async () => {
    const { client, calls } = recorder();
    const data = fields({
      name: 'send_order',
      method: 'POST',
      risk: 'write',
      path: '/orders/{id}',
      param: 'id',
      location: 'path',
      required: 'yes',
      schema: '{"type":"integer"}',
      body: '{"type":"object"}',
      bodyRequired: 'on',
      headerKey: 'X-Region',
      headerValue: '{{region}}',
      queryKey: 'format',
      queryValue: 'json',
    });
    const send = requestFor(client, { kind: 'operation', id: 'c1' }, data);
    await send(true);
    data.set('path', '/unexpected');
    await send(false);
    const path = '/console/api/v1/connections/c1/operations';
    expect(calls[0]).toMatchObject({
      url: `${path}?dryRun=true`,
      method: 'POST',
      body: {
        operations: [
          {
            name: 'send_order',
            path: '/orders/{id}',
            method: 'POST',
            risk: 'write',
            headers: { 'X-Region': '{{region}}' },
            query: { format: 'json' },
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
            body: { required: true, schema: { type: 'object' } },
          },
        ],
      },
    });
    expect(calls[1]).toEqual({ ...calls[0], url: path });
  });
  it('keeps advanced metadata and refuses incompatible GraphQL or malformed body edits', async () => {
    const { client, calls } = recorder();
    const original = { name: 'list', pagination: { style: 'page' }, tags: ['recent'], timeoutMs: 3000, body: null };
    const data = fields({ name: 'list', path: '/recent', method: 'GET', risk: 'read' });
    const draft = { kind: 'operation', id: 'c1', original } as const;
    await requestFor(client, draft, data)(true);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      body: { pagination: original.pagination, tags: original.tags, timeoutMs: 3000 },
    });
    expect(() => requestFor(client, { ...draft, original: { ...original, protocol: 'graphql' } }, data)).toThrow(
      'GraphQL',
    );
    data.set('body', 'invalid');
    expect(() => requestFor(client, draft, data)).toThrow('JSON object');
    expect(calls).toHaveLength(1);
  });
  it('does not copy credential metadata or active flags into a patch', async () => {
    const { client, calls } = recorder();
    const draft = { kind: 'environment', id: 'c1', original: { id: 'e1', secretRef: 'slot', active: true } } as const;
    await requestFor(
      client,
      draft,
      fields({ baseUrl: 'https://api.example.com', invoke: 'deny', variableKey: 'region', variableValue: 'us' }),
    )(true);
    expect(calls[0]).toEqual({
      url: '/console/api/v1/connections/c1/environments/e1?dryRun=true',
      method: 'PATCH',
      body: { baseUrl: 'https://api.example.com', invoke: 'deny', variables: { region: 'us' } },
    });
  });
  it('requires an import digest and summarizes only review fields', async () => {
    const { client, calls } = recorder();
    const data = fields({ document: 'curl https://api.example.com', name: 'orders' });
    const digest = 'a'.repeat(64);
    const review = importReview({
      digest,
      environments: [],
      operations: [{ name: 'orders', headers: { 'X-Test': 'private' } }],
    });
    expect(review?.summary).not.toContain('private');
    expect(importReview({ digest: 'bad', environments: [], operations: [] })).toBeNull();
    expect(() => requestFor(client, { kind: 'import' }, data)).toThrow('Preview');
    await requestFor(client, { kind: 'import' }, data, review?.digest)(false);
    expect(calls[0]).toMatchObject({
      url: '/console/api/v1/connections/rest-import/apply',
      body: { digest, name: 'orders', document: 'curl https://api.example.com' },
    });
  });
});
